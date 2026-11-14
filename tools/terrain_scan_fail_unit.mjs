/**
 * R7 第 3 项回归：**地形扫描失败必须传播成明确错误，并停止本轮规划。**
 *
 * 修的是什么（旧行为）：
 *   `terrain3d.scanSphere` 事务失败时会 ROLLBACK 后返回 `{cells:0, …, error}`，
 *   但 `executor.walkTo` 只看 `if (s.cells)`（失败时恰好为假 ⇒ 连日志都不打），
 *   然后**接着拿库里那张没更新的旧地图去 plan3D**；规划失败后的"重扫一次"更是
 *   `catch { /* ignore *\/ }` 且完全不看返回值。结果是"规划得挺好、走起来全错"，
 *   而失败这件事只待在一个没人读的字段里 —— 静默失效。
 *
 * 现在：`scanOutcome(res)`（纯判据）+ `walkTo` 两处扫描都判，失败即
 *   `fail('TERRAIN_SCAN_FAILED', …)`，本轮不规划、不重扫。
 *
 * ── 故障是怎么注入的（**真数据库错误**，不是 stub 掉 scanSphere）──
 *   用真 SQLite（node:sqlite）在临时目录建库，然后装一个**真的**触发器：
 *
 *     CREATE TRIGGER t_fail BEFORE INSERT ON surf
 *     BEGIN SELECT RAISE(ABORT, 'injected-disk-failure'); END;
 *
 *   于是 scanSphere 里的 `s.ins.run(...)` 真的被 SQLite 拒绝 —— 走的是和
 *   "磁盘满 / 库只读 / 约束冲突"完全同一条路径（同一个 catch、同一次 ROLLBACK）。
 *   为什么不用"只读库文件"或"关掉连接"：① Windows 上把 db 文件设只读后
 *   node:sqlite 的 WAL/SHM 也可能跟着失败，错误信息不稳定；② 关连接只能造出
 *   "打开就失败"，命中不了**事务中途**失败这条真实路径（那才是要测的那条）。
 *   RAISE(ABORT) 精确、可重复、错误消息可控，且确实是 SQLite 抛的。
 *
 *   第二处扫描（规划失败后的重扫）用同一个触发器，但加了开关：
 *     CREATE TRIGGER … WHEN (SELECT n FROM ctl) > 0 …
 *   第一轮扫描时 n=0（不触发），等 walkTo 发出 `plan-fail` 事件后把 n 置 1 ——
 *   于是**只有第二次扫描**会失败。用事件当开关而不是数 blockAt 次数，是因为
 *   次数依赖半径/世界形状，属于"测试自己再实现一遍逻辑"，迟早会和实现错位。
 *
 * ── 哪条断言会在"失败被吞掉"时变红 ──
 *   · `walkTo：首扫失败即停` 断言返回码是 TERRAIN_SCAN_FAILED 且**事件列表为空**
 *     （0 个 plan-fail / plan3d）。旧代码会先黑掉扫描、再真的去 plan3D ⇒ 至少冒出
 *     一个 plan-fail ⇒ 这条立刻红。
 *   · `walkTo：重扫失败也停` 断言返回码是 TERRAIN_SCAN_FAILED。旧代码忽略重扫失败后
 *     会再规划一次并返回 NO_DATA（规划失败码）⇒ 码不同 ⇒ 这条立刻红。
 *
 * 输出格式：PASS <用例> <证据> / FAIL <用例> <实际>，全过退出码 0。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Vec3 from 'vec3';
import { CODES, fail as contractFail } from '../src/agent/library/contract.js';
import {
    dbFor, closeDb3d, saveSurfaces, stats3d, scanSphere, scanOutcome, TERRAIN_SCAN_FAILED, T,
} from '../src/agent/library/terrain3d.js';
import { walkTo } from '../src/agent/library/executor.js';

let pass = 0, fail = 0;
const okCase = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const badCase = (name, actual) => { fail++; console.log(`FAIL ${name} ${actual}`); };
const check = (name, cond, actual, evidence = '') => (cond ? okCase(name, evidence) : badCase(name, actual));

/** 会让 INSERT 直接 ABORT 的真触发器（"真数据库错误"注入，见文件头）。 */
const TRIGGER_ALWAYS = `CREATE TRIGGER t_fail BEFORE INSERT ON surf
    BEGIN SELECT RAISE(ABORT, 'injected-disk-failure'); END;`;
/** 带开关的版本：只有 ctl.n > 0 时才失败（用来只废掉**第二次**扫描）。 */
const CTL_SQL = 'CREATE TABLE ctl (n INTEGER); INSERT INTO ctl VALUES (0);';
const TRIGGER_ARMED = `CREATE TRIGGER t_fail BEFORE INSERT ON surf
    WHEN (SELECT n FROM ctl) > 0
    BEGIN SELECT RAISE(ABORT, 'injected-disk-failure-rescan'); END;`;

/** 临时库目录（用完 closeDb3d + rm）。 */
const tempDir = (tag) => mkdtempSync(join(tmpdir(), `r7_scanfail_${tag}_`));
function cleanup(dir) {
    try { closeDb3d(dir); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 上偶尔占用 */ }
}

/**
 * 假 bot：只需 `blockAt(Vec3, false)`（scanSphere 实际只用这一个方法；
 * 它不读 bot.entity —— 球心是参数传的）。`world(x,y,z)` 决定返回什么方块。
 * 返回 `null` = 区块没加载（scanSphere 会中断该列，不算故障）。
 */
function fakeBot(world) {
    return {
        entity: { position: new Vec3(0, 64, 0) },
        blockAt: (v) => world(v.x, v.y, v.z),
    };
}

/** 混合地形：y>=70 空气，y<70 实心（石头/泥土交替），偶尔一滴水。 */
const MIXED_WORLD = (x, y) => {
    if (y >= 70) return { name: 'air' };
    if ((x & 7) === 0 && y === 66) return { name: 'water' };
    return { name: (y & 1) ? 'stone' : 'dirt' };
};

console.log('故障注入方式：真 SQLite 触发器 RAISE(ABORT)（不是 stub scanSphere）');

// ════════════════════════════════════════════════════════════════════
// 1) 错误码契约：注册进 CODES，fail() 拿它不 throw
// ════════════════════════════════════════════════════════════════════
{
    const registered = CODES.includes(TERRAIN_SCAN_FAILED);
    check('TERRAIN_SCAN_FAILED 已注册进 contract.CODES', registered,
        `未注册（fail() 会直接 throw，walker 变成异常而不是失败结果）`,
        `code=${TERRAIN_SCAN_FAILED}`);
    let r = null, threw = null;
    try { r = contractFail(TERRAIN_SCAN_FAILED, 'x', { a: 1 }); } catch (e) { threw = String(e?.message ?? e); }
    check('fail(TERRAIN_SCAN_FAILED) 返回失败结果而不是抛异常',
        !threw && r && r.ok === false && r.code === TERRAIN_SCAN_FAILED,
        threw ? `抛了：${threw}` : JSON.stringify(r), 'ok=false');
}

// ════════════════════════════════════════════════════════════════════
// 2) scanOutcome 纯判据（不碰 DB / bot）
// ════════════════════════════════════════════════════════════════════
{
    const s = scanOutcome({ cells: 12, columns: 9, ms: 3, chunks: 2 });
    check('scanOutcome 成功形状 ⇒ ok:true 且 code/reason 为 null',
        s.ok === true && s.code === null && s.reason === null, JSON.stringify(s));

    const f = scanOutcome({ cells: 0, columns: 0, ms: 1, chunks: 0, error: 'disk I/O error' });
    check('scanOutcome 失败形状 ⇒ ok:false / code / reason 原样带出',
        f.ok === false && f.code === TERRAIN_SCAN_FAILED && f.reason === 'disk I/O error',
        JSON.stringify(f), `code=${f.code}`);

    // 空串/空白不算失败：否则"成功结果里带个 error:''"会被误判，等于到处误报。
    const empty = scanOutcome({ cells: 3, error: '' });
    const blank = scanOutcome({ cells: 3, error: '   ' });
    const nul = scanOutcome(null);
    check('scanOutcome 空/空白 error 与 null 入参都不算失败',
        empty.ok && blank.ok && nul.ok, JSON.stringify([empty, blank, nul]));
}

// ════════════════════════════════════════════════════════════════════
// 3) 真故障：触发器 ABORT ⇒ scanSphere 返回 error、cells=0、库没被写脏
// ════════════════════════════════════════════════════════════════════
{
    const dir = tempDir('inject');
    try {
        const db = dbFor(dir);
        db.exec(TRIGGER_ALWAYS);
        const before = stats3d(dir).cells;
        const res = scanSphere(fakeBot(MIXED_WORLD), dir,
            { x: 0, y: 64, z: 0 }, 6);

        check('scanSphere 触发真数据库错误 ⇒ 返回带 error、cells===0',
            typeof res.error === 'string' && res.error.includes('injected-disk-failure')
            && res.cells === 0 && res.columns === 0 && res.chunks === 0,
            JSON.stringify(res), `error="${res.error}"`);

        const oc = scanOutcome(res);
        check('scanSphere 的失败结果 ⇒ scanOutcome 判 ok:false / TERRAIN_SCAN_FAILED',
            oc.ok === false && oc.code === TERRAIN_SCAN_FAILED && oc.reason === res.error,
            JSON.stringify(oc));

        // ROLLBACK 的证据：失败那一轮一个面都没留下（这样"旧地图"才真的是旧的）
        const after = stats3d(dir).cells;
        check('失败的事务已 ROLLBACK（库里一行都没写）',
            after === before, `before=${before} after=${after}`, `cells=${after}`);
    } finally { cleanup(dir); }
}

// ════════════════════════════════════════════════════════════════════
// 4) 正常路径不能退化：混合地形 ⇒ 无 error 且 cells>0
// ════════════════════════════════════════════════════════════════════
{
    const dir = tempDir('normal');
    try {
        dbFor(dir);
        const res = scanSphere(fakeBot(MIXED_WORLD), dir, { x: 0, y: 64, z: 0 }, 6);
        const oc = scanOutcome(res);
        check('正常扫描（stone/air/water 混合）⇒ 无 error、cells>0、scanOutcome ok:true',
            res.error === undefined && res.cells > 0 && oc.ok === true && oc.code === null,
            JSON.stringify({ res, oc }), `cells=${res.cells} columns=${res.columns}`);
        check('正常扫描确实写进了库（cells 与库内行数一致）',
            stats3d(dir).cells === res.cells && res.cells > 0,
            `库 ${stats3d(dir).cells} vs 返回 ${res.cells}`);
    } finally { cleanup(dir); }
}

// ════════════════════════════════════════════════════════════════════
// 5) walkTo：**首扫失败 ⇒ 立刻返回 TERRAIN_SCAN_FAILED，一次规划都不发起**
//
//    库先塞进一条"旧地图"（起点脚下 3 个可站立面，够 plan3D 起步、但够不到前方）。
//    旧代码会拿着它去 plan3D ⇒ 至少一个 plan-fail 事件，且返回码变成 NO_PATH/NO_DATA。
//    所以"code 是 TERRAIN_SCAN_FAILED" + "事件列表为空"就是"没有拿旧地图规划"的证据。
//
//    为什么旧地图只放 3 格而不是一条 40 格的"人行道"：实测反向验证时，40 格那种
//    **旧代码真能规划出一条路**，于是 walkTo 继续往下走、撞进 execStep（假 bot 没有
//    pathfinder）→ 整个脚本崩掉。崩掉虽然也是红，但它会盖掉后面用例的输出、
//    也看不出"哪个断言红的"。3 格的样子让 plan3D 自己失败，红得干净、可读。
// ════════════════════════════════════════════════════════════════════
{
    const dir = tempDir('first');
    try {
        const db = dbFor(dir);
        const old = [];
        for (let x = 0; x < 3; x++) old.push({ x, z: 0, y: 63, t: T.SOLID });
        saveSurfaces(dir, old);
        const before = stats3d(dir).cells;
        db.exec(TRIGGER_ALWAYS);

        const events = [];
        const r = await walkTo(fakeBot(MIXED_WORLD), { x: 100, z: 0 },
            { mapDir: dir, onEvent: (e) => events.push(e?.type) });

        check('walkTo 首扫失败 ⇒ code=TERRAIN_SCAN_FAILED（不是 NO_PATH/NO_DATA）',
            r.ok === false && r.code === TERRAIN_SCAN_FAILED,
            JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
            `message="${String(r.message).slice(0, 40)}…"`);

        check('walkTo 首扫失败 ⇒ 诊断数据带 rounds/scans/reason',
            r.data && typeof r.data.rounds === 'number' && typeof r.data.scans === 'number'
            && typeof r.data.reason === 'string'
            && r.data.reason.includes('injected-disk-failure')
            && r.data.reason.length <= 60,
            JSON.stringify(r.data), `reason="${r.data?.reason}"`);

        // ★ 这条就是"旧地图没被用"的证明：只要规划被发起过，就必然冒出 plan-fail/plan3d
        check('walkTo 首扫失败 ⇒ 一次规划都没发起（事件列表为空，旧地图没被使用）',
            events.length === 0, `events=${JSON.stringify(events)}`, 'events=[]');

        check('walkTo 首扫失败 ⇒ 库里那条旧地图原样不动',
            stats3d(dir).cells === before, `before=${before} after=${stats3d(dir).cells}`);
    } finally { cleanup(dir); }
}

// ════════════════════════════════════════════════════════════════════
// 6) walkTo：**规划失败后的"重扫一次"失败 ⇒ 也立刻返回，不再拿旧地图重规划**
//
//    开关式触发器：第一轮扫描（全空气 ⇒ 0 个面）不失败，walkTo 因此发出 plan-fail
//    并进入重扫；我们在 plan-fail 事件里把 ctl.n 置 1 ⇒ **第二次扫描**才 ABORT。
//    旧代码 `catch { /* ignore */ }` + 不看返回值 ⇒ 会再规划一次并返回 NO_DATA。
// ════════════════════════════════════════════════════════════════════
{
    const dir = tempDir('rescan');
    try {
        const db = dbFor(dir);
        db.exec(CTL_SQL);
        db.exec(TRIGGER_ARMED);

        let armed = false;
        const events = [];
        const bot = fakeBot((x, y, z) => (armed ? MIXED_WORLD(x, y, z) : { name: 'air' }));

        const r = await walkTo(bot, { x: 100, z: 0 }, {
            mapDir: dir,
            onEvent: (e) => {
                events.push(e?.type);
                // 第一次规划失败 = 第一轮扫描已结束、重扫即将开始 ⇒ 武装触发器
                if (e?.type === 'plan-fail' && !armed) {
                    armed = true;
                    db.exec('UPDATE ctl SET n = 1');
                }
            },
        });

        check('重扫失败 ⇒ code=TERRAIN_SCAN_FAILED（旧代码这里是 NO_DATA）',
            r.ok === false && r.code === TERRAIN_SCAN_FAILED,
            JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
            `message="${String(r.message).slice(0, 40)}…"`);

        check('重扫失败的消息说明"重扫也失败"，不是笼统的规划失败',
            /重扫/.test(String(r.message)) && String(r.message).includes('injected-disk-failure-rescan'),
            String(r.message));

        // 走到过 plan-fail ⇒ 证明这条用例确实命中了"重扫"那段代码（不是首扫提前返回）
        check('这条用例确实走到了"规划失败 → 重扫"那段（事件里有 plan-fail）',
            events.filter((t) => t === 'plan-fail').length === 1,
            `events=${JSON.stringify(events)}`);

        // 关键：重扫失败后**不再规划** —— 事件里不该有第二个 plan-fail / 任何 plan3d
        check('重扫失败 ⇒ 不再发起第二次规划（没有第二个 plan-fail、没有 plan3d）',
            events.filter((t) => t === 'plan-fail').length === 1 && !events.includes('plan3d'),
            `events=${JSON.stringify(events)}`, 'plan-fail×1，无 plan3d');
    } finally { cleanup(dir); }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
