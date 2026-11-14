/**
 * R8 P2-4 回归：**扫描"看不清"的时候，不许把已有的地形记忆删掉。**
 *
 * 修的是什么（旧行为，`terrain3d.scanSphere`）：
 *   逐列扫描前先 `DELETE FROM surf WHERE x = ? AND z = ?`（**整列全删**），
 *   然后从上往下 `INSERT` 本次看到的面。两个后果都是静默的：
 *     ① 区块没加载时 `blockAt` 一律返回 null → `missing++; break;`
 *        ⇒ 这一列**一个面都没读到，但旧数据已经被删光了**
 *        ⇒ "她走过的地方，只要有一刻区块没加载，地图就被抹掉"；
 *     ② 整列删除会连带清掉**扫描球高度范围之外**的楼层（球只看得到 cy±r，
 *        而库里可能有她以前下矿记的 y=20）。球外 = 这次没看，不是"这次看了没有"。
 *
 * 现在的语义：**扫描 = 用这次观测覆盖这次能观测到的部分**。
 *   · 整列一行都没读到（区块没加载）⇒ 保留原数据，一个面都不删、也不登记区块；
 *   · 读到一部分 ⇒ 只替换 [实际读到的最低 y, 实际读到的最高 y] 这一段；
 *   · 这一段里"看到空气"仍然会清掉旧面（该段整段重写）——
 *     所以"看不见"和"看见了空气"是**两件事**，本文件两种都锁。
 *
 * ── 哪条断言会在"改回旧行为"时变红 ────────────────────────────────
 *   旧行为是**两行**一起才成立：`s.delCol.run(wx, wz)`（整列删）+ 没有"整列没读到就跳过"的守卫。
 *   实测（本机，两条都改回去）：
 *     FAIL 区块没加载：原数据仍在                 ← 先删整列 ⇒ 3 个面全没了
 *     FAIL 区块没加载：cells=0 且不新增区块登记   ← before.cells=3 / after.cells=0
 *     FAIL 只替换已观测区间：区间外保留            ← y=59 / y=20 被删
 *     FAIL 观测到的新面被写入、被清除的旧面消失     ← y=20 被删
 *     FAIL 完整观测：窗口内旧面被清除、窗口外保留   ← y=20 被删
 *   只改回"整列删"（保留守卫）⇒ 3 条红；只删守卫 ⇒ 1 条红（第一条）。
 *   反向验证命令（在仓库根执行，跑完记得还原）：
 *     cp mindcraft/src/agent/library/terrain3d.js /tmp/t.js
 *     sed -i 's/s.delColRange.run(wx, wz, obsBot, obsTop);/s.delCol.run(wx, wz);/;
 *             s/if (loaded === 0) continue;/if (false) continue;/' \
 *         mindcraft/src/agent/library/terrain3d.js
 *     node mindcraft/tools/terrain_scan_preserve_unit.mjs   # 必须 exit 1（5 条 FAIL）
 *     cp /tmp/t.js mindcraft/src/agent/library/terrain3d.js
 *
 * 全部离线：真 SQLite（node:sqlite，临时目录）+ 假 bot，不需要服务器。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    closeDb3d, columnSurfaces, saveSurfaces, scanSphere, stats3d, T,
} from '../src/agent/library/terrain3d.js';

let pass = 0, fail = 0;
const okCase = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const badCase = (name, actual) => { fail++; console.log(`FAIL ${name} ${actual}`); };
const check = (name, cond, actual, evidence = '') => (cond ? okCase(name, evidence) : badCase(name, actual));

const STONE = { name: 'stone' };
const AIR = { name: 'air' };
const ys = (rows) => rows.map((r) => r.y).sort((a, b) => b - a);

/**
 * 跑一个场景：预置旧数据 → 扫一次球 → 读回该列。
 *
 * @param {Array<{x:number,z:number,y:number,t:number}>} seed 预置的"已有地形记忆"
 * @param {(pos:{x:number,y:number,z:number})=>object|null} blockAtOf 假 bot 的世界
 */
function scenario(seed, blockAtOf, radius = 4, center = { x: 0, y: 64, z: 0 }) {
    const dir = mkdtempSync(join(tmpdir(), 't3d-preserve-'));
    if (seed.length) saveSurfaces(dir, seed);
    // 预置数据本身也会登记区块（saveSurfaces 干的），所以"扫描有没有新增区块"
    // 只能跟扫描前的快照比，不能跟 0 比。
    const before = stats3d(dir);
    const bot = {
        username: 'unit_scan_preserve',
        game: { dimension: 'overworld' },
        blockAt: (pos) => blockAtOf(pos),
    };
    const res = scanSphere(bot, dir, center, radius);
    const col = columnSurfaces(dir, center.x, center.z);
    const st = stats3d(dir);
    return {
        dir,
        res,
        col,
        st,
        before,
        done: () => { closeDb3d(dir); try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
    };
}

// 球心 (0,64,0)，r=4 ⇒ 中心列的观测窗口是 y ∈ [60, 68]。

// ── ① 区块完全没加载（blockAt 全 null）：原数据一个面都不能少 ─────────────
{
    const seed = [
        { x: 0, z: 0, y: 63, t: T.SOLID },
        { x: 0, z: 0, y: 20, t: T.SOLID },
        { x: 0, z: 0, y: -40, t: T.BUILT },
    ];
    const s = scenario(seed, () => null);
    try {
        check('区块没加载：原数据仍在',
            s.col.length === 3 && JSON.stringify(ys(s.col)) === JSON.stringify([63, 20, -40]),
            JSON.stringify(s.col), `${s.col.length} 个面`);
        check('区块没加载：cells=0 且不新增区块登记',
            s.res.cells === 0 && s.res.columns === 0 && s.res.chunks === 0
            && s.st.chunks === s.before.chunks && s.st.cells === s.before.cells,
            JSON.stringify({ res: s.res, before: s.before, after: s.st }));
        check('区块没加载：返回形状仍是"成功"（没有 error 键）',
            !('error' in s.res), JSON.stringify(s.res));
    } finally { s.done(); }
}

// ── ② 只观测到上段（y<=62 读不到）：区间外（y=59 / y=20）必须保留 ──────────
{
    const seed = [
        { x: 0, z: 0, y: 63, t: T.SOLID },   // 在观测窗口内，本次看到是空气 ⇒ 应被清除
        { x: 0, z: 0, y: 59, t: T.SOLID },   // 窗口下方、本次**没看到** ⇒ 必须保留
        { x: 0, z: 0, y: 20, t: T.SOLID },   // 球外 ⇒ 必须保留
    ];
    const s = scenario(seed, (p) => (p.y <= 62 ? null : AIR));
    try {
        check('只替换已观测区间：区间外保留',
            JSON.stringify(ys(s.col)) === JSON.stringify([59, 20]),
            JSON.stringify(s.col), `res=${JSON.stringify(s.res)}`);
        check('只替换已观测区间：cells 只算本次观测到的面',
            s.res.cells === 0 && s.res.columns === 0, JSON.stringify(s.res));
    } finally { s.done(); }
}

// ── ③ 观测到一个新面：写进去，同时区间外旧数据仍在 ────────────────────────
{
    const seed = [
        { x: 0, z: 0, y: 63, t: T.SOLID },
        { x: 0, z: 0, y: 20, t: T.SOLID },
    ];
    const s = scenario(seed, (p) => {
        if (p.y <= 62) return null;          // 下段没加载 → break
        // 只有中心列 (0,0) 的 y=64 是石头，别的列（同一球内）都是空气 ——
        // 这样 cells 计数才能精确断言"1 个面"，不会被同一球里的其它列干扰。
        return (p.x === 0 && p.z === 0 && p.y === 64) ? STONE : AIR;
    });
    try {
        check('观测到的新面被写入、被清除的旧面消失',
            JSON.stringify(ys(s.col)) === JSON.stringify([64, 20]),
            JSON.stringify(s.col), `res=${JSON.stringify(s.res)}`);
        const top = s.col.find((r) => r.y === 64);
        check('写入的面类型正确（SOLID）',
            top?.t === T.SOLID, JSON.stringify(top ?? null));
        check('cells 计数 = 本次观测到的面数',
            s.res.cells === 1 && s.res.columns === 1, JSON.stringify(s.res));
    } finally { s.done(); }
}

// ── ④ 完整观测（窗口内全空气，没有 break）：窗口内的旧面必须被清除 ─────────
//     这条防的是"把修复做成永远不删"——看得见的空气仍然要覆盖旧认识。
{
    const seed = [
        { x: 0, z: 0, y: 63, t: T.SOLID },   // 窗口内，现在是空气 ⇒ 必须清除
        { x: 0, z: 0, y: 20, t: T.SOLID },   // 窗口外 ⇒ 必须保留
    ];
    const s = scenario(seed, () => AIR);
    try {
        check('完整观测：窗口内旧面被清除、窗口外保留',
            JSON.stringify(ys(s.col)) === JSON.stringify([20]),
            JSON.stringify(s.col), `res=${JSON.stringify(s.res)}`);
    } finally { s.done(); }
}

// ── ⑤ 未观测列的**其它列**不受影响（整列删除是逐列的，这里锁"逐列互不牵连"）──
{
    const dir = mkdtempSync(join(tmpdir(), 't3d-preserve-'));
    try {
        saveSurfaces(dir, [
            { x: 0, z: 0, y: 63, t: T.SOLID },
            { x: 5, z: 5, y: 30, t: T.SOLID },   // 球外的一列（半径 4 扫不到 x=5,z=5）
        ]);
        const bot = { username: 'u', game: { dimension: 'overworld' }, blockAt: () => null };
        scanSphere(bot, dir, { x: 0, y: 64, z: 0 }, 4);
        const other = columnSurfaces(dir, 5, 5);
        check('球外那一列同样不受牵连', other.length === 1 && other[0].y === 30, JSON.stringify(other));
    } finally { closeDb3d(dir); try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
