/**
 * W4g live gate: 低岸水边过渡（bank -> water surface / water surface -> bank）。
 *
 * 只跑隔离测试服（25566 / RCON 25576），用 arena.mjs 租远处场地，不碰主世界。
 *
 * 2026-12-01 裁决：齐平单步岸->水在当前实现上会过（深水横渡 10/10 同源），不能当失败样本。
 * 真正缺陷是「跨水中的连续 swim 步」中途 TIMEOUT（deepwater 每轮先出现 swim(...) TIMEOUT 再重规划绕开）。
 * 因此本脚本：
 *   A. 保留齐平单步岸->水为诊断 PASS（原 brief key code）。
 *   B. 用 bench_deepwater 同几何（6 宽 × 4 深河），从西岸直接连续调用 swimStep 跨 6 个水格，
 *      逐步记录 from/to/inCell/cost/result；当前实现应至少出现一条 swim TIMEOUT => 退出 1。
 */
import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { rcon } from './rcon.mjs';
import { rentArena, fillSafe, tpSafe } from './arena.mjs';
import { swimStep } from '../src/agent/library/act_swim.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RC = (command) => rcon(command, { port: 25576 });
const NAME = 'w4g' + (Date.now() % 100000);
let pass = 0, fail = 0;
const chk = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`PASS ${name}  ${detail}`); }
    else { fail++; console.log(`FAIL ${name}  ${detail}`); }
};

const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25566, username: NAME,
    auth: 'offline', version: '1.21.8',
});
bot.loadPlugin(pf.pathfinder);
bot.on('error', (e) => console.log('BOT_ERROR', e?.message ?? e));
bot.on('kicked', (r) => console.log('KICKED', String(r).slice(0, 160)));

await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bot spawn timeout')), 45000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
});

await sleep(1500);
await RC('difficulty peaceful');
await RC('gamerule doMobSpawning false').catch(() => '');
await RC('time set day').catch(() => '');

const arenas = [];
const fmt = (v) => v == null ? 'null' : (Number.isFinite(v) ? Number(v).toFixed(2) : String(v));

try {
    // ── A. 齐平单步岸 -> 水（诊断 PASS，原 brief key code）────────────────
    {
        const bankY = -60;
        const waterY = -61;
        const arena = await rentArena(RC, 'actions', {
            halfSize: 16, y0: -64, y1: 64, groundY: -65,
        });
        arenas.push(arena);
        const bx = arena.x, bz = arena.z;

        await fillSafe(RC, bx - 2, -64, bz - 3, bx + 6, -58, bz + 3, 'air');
        await fillSafe(RC, bx - 2, -65, bz - 3, bx + 6, -65, bz + 3, 'stone');
        await fillSafe(RC, bx, -61, bz - 1, bx, -61, bz + 1, 'stone');
        await fillSafe(RC, bx + 1, -64, bz - 1, bx + 4, -61, bz + 1, 'water');

        const placed = await tpSafe(RC, bot, NAME, bx, bankY, bz);
        chk('A bank 场景：bot 到位', placed, `target=${bx},${bankY},${bz}`);
        await sleep(400);

        const entered = await swimStep(bot, { x: bx + 1, y: waterY, z: bz });
        chk('A swimStep 从岸边进入低水面', entered.ok === true,
            `code=${entered.code ?? 'OK'} cost=${entered.data?.costMs ?? '-'}ms`);
        chk('A 入水后水平进格', Math.abs(bot.entity.position.x - (bx + 1.5)) <= 0.75,
            `x=${bot.entity.position.x.toFixed(2)}`);
    }

    // ── B. 深水同几何：连续 swimStep 跨 6 宽河（期望 RED）────────────────
    {
        const G = -61, S = -60;
        const river = await rentArena(RC, 'default', { halfSize: 16, y0: -64, y1: 64, groundY: G });
        arenas.push(river);
        const RX = river.x, RZ = river.z;

        // 与 bench_deepwater 相同：6 宽 × 4 深
        const RIVER_W = 6, RIVER_D = 4;
        const x0 = RX - Math.floor(RIVER_W / 2);   // RX-3
        const x1 = x0 + RIVER_W - 1;               // RX+2
        await fillSafe(RC, RX - 26, S, RZ - 26, RX + 26, S + 24, RZ + 26, 'air');
        await fillSafe(RC, RX - 26, G, RZ - 26, RX + 26, G, RZ + 26, 'stone');
        await fillSafe(RC, RX - 26, G - 6, RZ - 26, RX + 26, G - 6, RZ + 26, 'bedrock');
        await fillSafe(RC, x0, G - (RIVER_D - 1), RZ - 26, x1, G, RZ + 26, 'air');
        await fillSafe(RC, x0, G - RIVER_D, RZ - 26, x1, G - RIVER_D, RZ + 26, 'stone');
        await fillSafe(RC, x0, G - (RIVER_D - 1), RZ - 26, x1, G, RZ + 26, 'water');

        const westX = x0 - 1;   // RX-4（西岸，石头地面）
        const placed = await tpSafe(RC, bot, NAME, westX, S, RZ);
        chk('B 河岸：bot 到位', placed, `target=${westX},${S},${RZ}`);
        await sleep(400);

        // 直接连续 swimStep 跨 6 个水格（不经过 walkTo / pathfinder）
        for (let i = 0; i < RIVER_W; i++) {
            const tx = x0 + i;
            const before = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
            const step = await swimStep(bot, { x: tx, y: G, z: RZ }, { timeoutMs: 8000 });
            const after = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
            const from = step.data?.from ?? before;
            const to = step.data?.to ?? after;
            const inCell = step.data?.inCell;
            const cost = step.data?.costMs;
            chk(`B swimStep 跨河 #${i + 1} 目标(${tx},${G})`, step.ok === true,
                `code=${step.code ?? 'OK'} cost=${cost ?? '-'}ms inCell=${inCell == null ? '-' : inCell} `
                + `from=(${fmt(from.x)},${fmt(from.y)},${fmt(from.z)}) to=(${fmt(to.x)},${fmt(to.y)},${fmt(to.z)}) `
                + `msg=${step.message ?? ''}`);
        }
    }
} finally {
    for (const a of arenas.reverse()) { try { await a.release(); } catch { /* cleanup best effort */ } }
    try { bot.quit(); } catch { /* ignore */ }
    await sleep(500);
    console.log(`W4g swim bank: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
}
