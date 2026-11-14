/**
 * 第八轮 P1-2 回归：`History.save()` 必须**原子**替换 memory.json —— 离线单测。
 *
 * ── 缺陷原貌 ─────────────────────────────────────────────────────────────
 * `history.js` 里是 `writeFileSync(this.memory_fp, JSON.stringify(...))`：
 * **直接覆盖正式文件**。覆盖式写入不是原子的，只要写到一半失败（磁盘满 / 被面板或杀软锁住 /
 * 进程被 SIGKILL），正式文件就变成**半截 JSON**。而 memory.json 是这只 bot 的**人物记忆**
 * （长期经验结论 + `!rememberHere` 记下的地点/箱子）：一次失败的写入把**上一份有效记忆**也毁了，
 * 而面板上只多一行 error —— 比「起不来」更难发现。
 *
 * ── 修法 ─────────────────────────────────────────────────────────────────
 * 照 `src/agent/library/memory_store.js:writeStore()` 的同一模式：
 *   同目录临时文件（`<fp>.tmp-<pid>-<ts>`，**同分区** rename 才原子）→ writeFileSync →
 *   renameSync 覆盖正式文件。任何一步失败 ⇒ 正式文件**保持原样**，旧记忆仍在；
 *   失败仍然只记 `saveError`、返回 false、**不抛**（R6 #13 的既有约束不得退）；
 *   失败路径清理临时文件，不留一地半截 tmp。
 *
 * ── 怎么注入失败 ─────────────────────────────────────────────────────────
 * 真把磁盘写满 / 把文件锁住在这里做不到（Windows 上给目录去写权限不生效、且不该依赖管理员）。
 * 所以用 `module.syncBuiltinESMExports()` 把 `fs` 的**具名导出**换成受控实现 ——
 * 这是官方给「改内置模块导出」准备的入口，改的仍是 `history.js` 真正调用的那个函数
 * （不是替换掉 History.save 本身，被测代码照旧走完整路径）。
 *
 * 输出：PASS / FAIL，全过退出码 0。
 * 隔离：`MC_BOTS_ROOT` 指到临时目录（本仓唯一覆盖点），跑完整体删除，不碰真实记忆。
 */
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join, resolve } from 'node:path';

let pass = 0, fail = 0;
const ok = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const bad = (name, actual) => { fail++; console.log(`FAIL ${name} ${JSON.stringify(actual)}`); };

// 必须在 import history 之前设置：History 构造里就会用 botsRootOf()
process.env.MC_BOTS_ROOT = mkdtempSync(join(os.tmpdir(), 'hist-atomic-'));
const BOTS_ROOT = process.env.MC_BOTS_ROOT;
const { History } = await import('../src/agent/history.js');

const BOT = 'atomic_probe';
const DIR = resolve(BOTS_ROOT, BOT);
const FP = join(DIR, 'memory.json');

/** 上一份「有效记忆」—— 任何一次失败的 save 都不许动它的字节。 */
const PREV = {
    memory: '上一份有效记忆：家在（12,64,-3），箱子里有 3 个铁锭。',
    memory_bank: { home: { x: 12, y: 64, z: -3 }, chests: [{ x: 5, y: 63, z: 8 }] },
    turns: [{ role: 'user', content: 'hi' }],
    codeVersion: 5,
};
const PREV_TEXT = JSON.stringify(PREV, null, 2);

/** 造一个只满足 save() 需要的假 agent（不连服务器、不读设置）。 */
function makeAgent() {
    return {
        name: BOT,
        last_sender: 'tester',
        memory_bank: { getJson: () => ({ home: { x: 1, y: 2, z: 3 } }) },
        task: { taskStartTime: Date.now() },
        self_prompter: { state: 0, prompt: null, author: null, isStopped: () => true },
    };
}

/** 换掉 fs 的**具名导出**（history.js 里是 `import { writeFileSync } from 'fs'`），返回还原函数。 */
function patchFs(name, makeImpl) {
    const orig = fs[name];
    fs[name] = makeImpl(orig);
    syncBuiltinESMExports();
    return () => { fs[name] = orig; syncBuiltinESMExports(); };
}

/** 目录里残留的临时文件（修法要求失败后必须有 0 个）。 */
function leftovers() {
    if (!existsSync(DIR)) return [];
    return readdirSync(DIR).filter((f) => f.startsWith('memory.json.tmp-'));
}

/** 每次用例前把 memory.json 恢复成「上一份有效记忆」，并清掉所有残留。 */
function reset() {
    mkdirSync(DIR, { recursive: true });
    for (const f of readdirSync(DIR)) {
        if (f === 'memory.json' || f.startsWith('memory.json.tmp-') || f.startsWith('memory.json.corrupt-')) {
            rmSync(join(DIR, f), { force: true });
        }
    }
    writeFileSync(FP, PREV_TEXT, 'utf8');
}

/** 公共断言：原文件字节不变 + 返回 false + 不抛 + 无残留 tmp。 */
function assertUntouched(label, { threw, ret }) {
    const bytes = readFileSync(FP);
    const same = bytes.equals(Buffer.from(PREV_TEXT, 'utf8'));
    if (!threw) ok(`${label} 失败也不抛异常（R6 #13 的约束不变）`);
    else bad(`${label} 失败抛出了异常（会把 unhandled rejection 带到进程）`, String(threw));
    if (ret === false) ok(`${label} 返回 false（调用方/日志能看到这次没落盘）`, 'ret=false');
    else bad(`${label} 返回值不是 false`, ret);
    if (same) ok(`${label} ★ 原 memory.json **字节不变**，上一份有效记忆仍在`, `bytes=${bytes.length}`);
    else bad(`${label} 原 memory.json 被改写了（这正是 P1-2 破坏旧记忆的形态）`,
        { now: bytes.toString('utf8').slice(0, 60), prev: PREV_TEXT.slice(0, 60) });
    const left = leftovers();
    if (left.length === 0) ok(`${label} 失败路径已清理临时文件（无残留 tmp）`, 'tmp=0');
    else bad(`${label} 失败后留下了临时文件`, left);
}

try {
    // ── ① 写临时文件就失败（模拟磁盘满 / 没有写权限）────────────────────
    {
        reset();
        const h = new History(makeAgent());
        h.memory = '这次要写的新记忆（注定写不进去）';
        h.turns = [{ role: 'user', content: 'new' }];
        const restore = patchFs('writeFileSync', (orig) => (p, ...rest) => {
            if (String(p).includes('.tmp-')) {
                const e = new Error('ENOSPC: no space left on device, write');
                e.code = 'ENOSPC';
                throw e;
            }
            return orig(p, ...rest);
        });
        let threw = null, ret;
        try { ret = await h.save(); } catch (e) { threw = e; } finally { restore(); }
        assertUntouched('① 临时文件写入失败', { threw, ret });
        if (h.saveError && h.saveError.code === 'ENOSPC') ok('① saveError 记录了真实原因（面板/日志可查）', h.saveError.code);
        else bad('① 没有记下 saveError', String(h.saveError));
    }

    // ── ② 临时文件写成功、**rename 失败**（正式文件被别的进程锁住）────────
    //     这一条是核心：改之前根本没有 rename，直接覆盖正式文件 ⇒ 这里会红。
    {
        reset();
        const h = new History(makeAgent());
        h.memory = '这次要写的新记忆（rename 会失败）';
        h.turns = [{ role: 'user', content: 'new' }];
        const restore = patchFs('renameSync', () => () => {
            const e = new Error('EBUSY: resource busy or locked, rename');
            e.code = 'EBUSY';
            throw e;
        });
        let threw = null, ret;
        try { ret = await h.save(); } catch (e) { threw = e; } finally { restore(); }
        assertUntouched('② rename 失败', { threw, ret });
        if (h.saveError && h.saveError.code === 'EBUSY') ok('② saveError 记录了真实原因', h.saveError.code);
        else bad('② 没有记下 saveError', String(h.saveError));
        // 还原后正式文件必须仍然可被**正常** save 覆盖（失败不是永久损伤）
        const before = readFileSync(FP);
        if (before.equals(Buffer.from(PREV_TEXT, 'utf8'))) ok('② 之后仍可重试（正式文件完好，不是半死状态）');
        else bad('② 正式文件在失败后变得不可用', before.toString('utf8').slice(0, 60));
    }

    // ── ③ 成功路径：落盘内容与期望一致，且没有残留 tmp ────────────────────
    {
        reset();
        const h = new History(makeAgent());
        const text = '成功落盘的记忆：先造木镐再挖石头。';
        h.memory = text;
        h.turns = [{ role: 'user', content: 'go' }];
        const ret = await h.save();
        if (ret === true) ok('③ 成功路径返回 true', 'ret=true');
        else bad('③ 成功路径返回值不对', ret);
        const written = JSON.parse(readFileSync(FP, 'utf8'));
        if (written.memory === text && Array.isArray(written.turns) && written.turns.length === 1) {
            ok('③ 落盘内容与期望一致（memory / turns 都对）', `turns=${written.turns.length}`);
        } else {
            bad('③ 落盘内容不对', written);
        }
        if (written.memory_bank && written.memory_bank.home) ok('③ memory_bank（地点）也照旧写进去', JSON.stringify(written.memory_bank.home));
        else bad('③ memory_bank 丢了', written.memory_bank);
        const left = leftovers();
        if (left.length === 0) ok('③ 成功后没有残留临时文件', 'tmp=0');
        else bad('③ 成功后残留临时文件', left);
        if (h.saveError === null) ok('③ 成功后 saveError 被清空');
        else bad('③ 成功后 saveError 没清', String(h.saveError));
    }

    // ── ④ 临时文件名必须带 pid + 时间戳（多进程/并发存记忆不互相踩）──────
    {
        reset();
        const h = new History(makeAgent());
        h.memory = '并发安全';
        const seen = [];
        const restore = patchFs('writeFileSync', (orig) => (p, ...rest) => {
            if (String(p).includes('.tmp-')) seen.push(String(p));
            return orig(p, ...rest);
        });
        let ret;
        try { ret = await h.save(); } finally { restore(); }
        const tmpName = seen[0] ?? '';
        const hasPid = tmpName.includes(`.tmp-${process.pid}-`);
        const hasTs = /\.tmp-\d+-\d{10,}/.test(tmpName);
        if (ret === true && hasPid && hasTs) {
            ok('④ 临时文件名 = <fp>.tmp-<pid>-<时间戳>（并发存记忆不会撞同一个文件）',
                tmpName.slice(tmpName.lastIndexOf('memory.json')));
        } else {
            bad('④ 临时文件名没有同时带 pid 与时间戳', { tmpName, hasPid, hasTs, ret });
        }
    }
} finally {
    try { rmSync(BOTS_ROOT, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
