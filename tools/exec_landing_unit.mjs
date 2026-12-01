/**
 * executor 落点检查回归（D14）—— 不需要服务器。
 *
 * 缺陷原貌：execStep 的"落点安全检查"调 `columnSurfaces(mapDir, …)`，但 execStep 里没有 mapDir
 * （opts 只解构了 onEvent，调用处也只传 { onEvent }）→ 每次都抛 ReferenceError，
 * 被空 catch 吞掉。这段 10-28 加的检查从加上那天起一次都没执行过。
 *
 * 修复：walkTo 把 mapDir 传进来；不传（单测、直接调用）就跳过检查，和原来一样；
 *       查询出错发 landing-check-error 事件，不再静默；判据收窄为"落点那一格是危险面（T.LAVA）"。
 *       为什么不照原判据（"附近没有非水实地就拒"）启用：10-29 起规划器有意让她从水面过河
 *       （test_tunnel 用例 13），原判据会把这些步全拦掉。
 *
 * 判定方法：假 bot 的 pathfinder.goto 被调到 = 真的去走了（__moved）。
 *
 * 输出：PASS <用例> / FAIL <用例> <实际>，全过退出码 0。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import Vec3 from 'vec3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execStep } from '../src/agent/library/executor.js';
import { saveSurfaces, closeDb3d, T } from '../src/agent/library/terrain3d.js';
import { makeFakeBot, worldOf, realRegistry } from './fixtures/fake_bot.mjs';

const REG = realRegistry();

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name} ${detail}`); }
    else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

/** 假 bot：脚在 (0,64,0)，脚下是石头；goto 直接把她挪到目标列（公共夹具，同 exec_step_y_unit）。 */
function makeBot() {
    return makeFakeBot({
        world: worldOf([['0,63,0', 'stone'], ['1,63,0', 'stone']]),
        feet: { x: 0, y: 64, z: 0 },
        posOffset: 0.5,        // 格中心
        gotoOffset: 0.5,
        unloaded: 'air',
        registry: REG,
        diggable: (name) => name !== 'bedrock',
    });
}

/** 按 cells 建一个临时 3D 库（cells 为 null 就不建），走一步 walk→(1,63,0)。 */
async function walkOnto(cells, { mapDir, action = 'walk' } = {}) {
    let dir = mapDir;
    let tmp = null;
    if (cells) {
        tmp = mkdtempSync(join(tmpdir(), 'landing-'));
        saveSurfaces(tmp, cells);
        dir = tmp;
    }
    const bot = makeBot();
    const events = [];
    const opts = { onEvent: (e) => events.push(e) };
    if (dir !== undefined) opts.mapDir = dir;
    try {
        const r = await execStep(bot, { action, x: 1, y: 63, z: 0 }, opts);
        return { r, events, moved: bot.__moved };
    } finally {
        if (tmp) {
            closeDb3d(tmp);
            try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    }
}

const types = (ev) => ev.map((e) => e.type).join(',');

// 1. 落点是岩浆面 → UNSAFE，不走（修之前：检查没跑，照走）
{
    const { r, events, moved } = await walkOnto([{ x: 1, z: 0, y: 63, t: T.LAVA }]);
    check('落点是岩浆 → UNSAFE 且不走', r.code === 'UNSAFE' && !moved && events.some((e) => e.type === 'unsafe-landing'),
        `code=${r.code} moved=${moved} events=${types(events)}`);
}

// 2. 正常实地 → 照走
{
    const { r, moved } = await walkOnto([{ x: 1, z: 0, y: 63, t: T.SOLID }]);
    check('落点是实地 → 照走', moved && r.code !== 'UNSAFE', `code=${r.code} moved=${moved}`);
}

// 3. ★ 2026-11-03（05 §662）：**陆地步（walk）落水面 → UNSAFE**
//    （恢复 10-28 的本意。之前不拦，是因为游泳能力是死的、拦了就彻底过不了河；
//      现在 path_3d 会为水面产 swim 边，所以"walk 落水面"就是规划器信号错，必须拦。）
{
    const { r, moved } = await walkOnto([{ x: 1, z: 0, y: 63, t: T.WATER }, { x: 1, z: 0, y: 50, t: T.SUBMERGED }]);
    check('★ walk 落点水面 → UNSAFE（陆地步不该落水面）', !moved && r.code === 'UNSAFE', `code=${r.code} moved=${moved}`);
}

// 3b. ★ `swim` 落水面 → 放行（千万别把 swim 自己拦掉，那等于把唯一过河的路堵死）
{
    const { r, moved } = await walkOnto(
        [{ x: 1, z: 0, y: 63, t: T.WATER }, { x: 1, z: 0, y: 50, t: T.SUBMERGED }],
        { action: 'swim' },
    );
    check('★ swim 落点水面 → 照走（放行，不做 UNSAFE）', r.code !== 'UNSAFE', `code=${r.code}`);
}

// 3c. ★ swim 落岩浆 → 仍然 UNSAFE（swim 也不能豁免岩浆）
{
    const { r } = await walkOnto([{ x: 1, z: 0, y: 63, t: T.LAVA }], { action: 'swim' });
    check('★ swim 落点岩浆 → 一律 UNSAFE', r.code === 'UNSAFE', `code=${r.code}`);
}

// 4. 这一列库里没数据 → 不拦
{
    const { r, moved } = await walkOnto([{ x: 9, z: 9, y: 63, t: T.SOLID }]);
    check('这列没数据 → 不拦', moved && r.code !== 'UNSAFE', `code=${r.code} moved=${moved}`);
}

// 5. 不传 mapDir（单测 / 直接调用）→ 跳过检查，和原来一样，也不报错
{
    const { r, events, moved } = await walkOnto(null);
    check('不传 mapDir → 跳过检查', moved && !events.some((e) => e.type === 'landing-check-error'),
        `code=${r.code} moved=${moved} events=${types(events)}`);
}

// 6. mapDir 打不开 → 发 landing-check-error，不再静默；仍然照走（查不到就不拦）
//
// ★ R8 P2-5：夹具从"不存在的嵌套目录"改成"父路径是个**文件**"。
//   原因：`terrain3d.openDb3d` 现在会 `mkdirSync(baseDir, {recursive:true})` ——
//   地图目录变成 `<bots>/<name>/worlds/<worldId>/<dimension>/map` 后，第一次扫描时
//   目录本来就不存在，不建就等于"地图永远打不开"。所以"目录不存在"不再是错误，
//   旧夹具会变成**能正常打开**（于是不再发 landing-check-error）⇒ 假红。
//   这里要锁的是"库**真的**打不开时不许静默"，所以用一个必然打不开的路径：
//   父级是一个普通文件 ⇒ mkdir 必然失败 ⇒ 开库必然抛。
{
    // ★ R10-t6：原来只有 `Date.now()`，同一毫秒启动的两路进程会撞同一个路径，
    //   后结束的那路 rmSync 会把另一路正在用的文件删掉（并行互删）。加 pid + 随机后缀。
    const blocker = join(tmpdir(), `landing-blocker-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    writeFileSync(blocker, 'not a directory', 'utf8');
    const bad = join(blocker, 'map');
    const { r, events, moved } = await walkOnto(null, { mapDir: bad });
    check('库打不开 → 发 landing-check-error 且照走', moved && events.some((e) => e.type === 'landing-check-error'),
        `code=${r.code} moved=${moved} events=${types(events)}`);
    try { rmSync(blocker, { force: true }); } catch { /* ignore */ }
}

// 7. dig 目标实际是水 → 明确 NO_PATH，不报 NO_TOOL，也不移动
{
    const bot = makeFakeBot({
        world: worldOf([[0, 63, 0, 'stone'], [1, 63, 0, 'water']]),
        feet: { x: 0, y: 64, z: 0 }, posOffset: 0.5, gotoOffset: 0.5,
        unloaded: 'air', registry: REG, diggable: (name) => name !== 'bedrock',
    });
    const r = await execStep(bot, { action: 'dig', x: 1, y: 63, z: 0 }, {});
    check('dig 目标实际是水 → NO_PATH（不是 NO_TOOL/UNSAFE）', r.code === 'NO_PATH' && r.data?.reason === 'liquid-dig' && !bot.__moved,
        `code=${r.code} reason=${r.data?.reason} moved=${bot.__moved}`);
}

// 8. 水->岸 clamber：成功、超时、中断、lookAt 失败都必须直达、松键、不垫柱/清水。
function makeWaterExitBot({ lookAt } = {}) {
    const stubs = {
        lookAt: lookAt ?? (() => Promise.resolve()),
        pathfinder: {
            setMovements: () => {}, setGoal: () => {}, stop: () => {}, isMoving: () => false,
            goto(goal) {
                // 故意只 resolve、不挪位置：模拟 pathfinder 在贴岸水里提前成功。
                bot.__goals.push(goal);
                return Promise.resolve(true);
            },
        },
    };
    const bot = makeFakeBot({
        world: worldOf([[0, 60, 0, 'stone'], [1, 61, 0, 'stone']]),
        feet: { x: 0, y: 61, z: 0 }, posOffset: 0.5, gotoOffset: 0.5,
        unloaded: 'air', registry: REG, diggable: (name) => name !== 'bedrock',
        stubs,
    });
    bot.entity.position = new Vec3(0.5, 61.1, 0.5);
    bot.entity.isInWater = true;
    return bot;
}

async function runWaterExit(kind) {
    const bot = makeWaterExitBot(kind === 'look-fail' ? { lookAt: () => { throw new Error('look failed'); } } : {});
    const events = [];
    const before = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
    let timer = null;
    if (kind === 'success') {
        timer = setInterval(() => {
            if (bot.__controls.get('forward') && bot.__controls.get('jump')) {
                bot.entity.position = new Vec3(1.5, 62, 0.5);
                bot.entity.isInWater = false;
            }
        }, 10);
    } else if (kind === 'interrupt') {
        timer = setTimeout(() => { bot.interrupt_code = true; }, 30);
    }
    let r;
    try {
        r = await execStep(bot, { action: 'jump', x: 1, y: 61, z: 0 }, { onEvent: (e) => events.push(e) });
    } finally {
        if (kind === 'success') clearInterval(timer);
        else if (kind === 'interrupt') clearTimeout(timer);
    }
    const badPath = events.filter((e) => e.type === 'pillar-attempt' || e.type === 'clear-feet');
    return { r, bot, events, badPath, before };
}

{
    const { r, bot, badPath } = await runWaterExit('success');
    check('水->岸 clamber 成功且键全松、无 pillar/clear-feet',
        r.ok && bot.entity.isInWater === false && bot.__controls.size === 0 && badPath.length === 0,
        `code=${r.code} inWater=${bot.entity.isInWater} controls=${bot.__controls.size} bad=${types(badPath)}`);
}

{
    const { r, bot, badPath } = await runWaterExit('timeout');
    check('水->岸 clamber 超时 → TIMEOUT，键全松，无 pillar/clear-feet',
        r.code === 'TIMEOUT' && bot.__controls.size === 0 && badPath.length === 0,
        `code=${r.code} controls=${bot.__controls.size} bad=${types(badPath)}`);
}

{
    const { r, bot, badPath } = await runWaterExit('interrupt');
    check('水->岸 clamber 中断 → INTERRUPTED，键全松，无 pillar/clear-feet',
        r.code === 'INTERRUPTED' && bot.__controls.size === 0 && badPath.length === 0,
        `code=${r.code} controls=${bot.__controls.size} bad=${types(badPath)}`);
}

{
    const { r, bot, badPath, before } = await runWaterExit('look-fail');
    const unchanged = bot.entity.position.x === before.x && bot.entity.position.y === before.y && bot.entity.position.z === before.z;
    check('水->岸 lookAt 失败 → 原样失败，零移动键/零位移、无 pillar/clear-feet',
        r.code === 'INTERNAL' && bot.__controls.size === 0 && unchanged && badPath.length === 0,
        `code=${r.code} controls=${bot.__controls.size} unchanged=${unchanged} bad=${types(badPath)}`);
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
process.exit(fail === 0 ? 0 : 1);
