/**
 * W4g live gate: 低岸水边过渡（bank -> water surface / water surface -> bank）。
 *
 * 只跑隔离测试服（25566 / RCON 25576），用 arena.mjs 租远处场地，不碰主世界。
 *
 * 用途（Task 1）：先固定真实 S2 水岸失败样本。当前 act_swim.swimStep 只处理
 * 「相邻水面格」这一步；从低岸进入水面（drop）与从水面回到岸边的过渡会在真机
 * 上失败 —— 本脚本把这两种方向各自固化成 PASS/FAIL 断言，任一方向失败即非 0 退出。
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

const bankY = -60;
const waterY = -61;
const arena = await rentArena(RC, 'actions', {
    halfSize: 16, y0: -64, y1: 64, groundY: -65,
});
const bx = arena.x, bz = arena.z;

try {
    // ── bank -> water surface：低岸进入水面 ──
    // 1 高的岸：脚下站 -60，岸边方块在 -61；水面在 -61，水底在 -64
    await fillSafe(RC, bx - 2, -64, bz - 3, bx + 6, -58, bz + 3, 'air');
    await fillSafe(RC, bx - 2, -65, bz - 3, bx + 6, -65, bz + 3, 'stone');
    await fillSafe(RC, bx, -61, bz - 1, bx, -61, bz + 1, 'stone');
    await fillSafe(RC, bx + 1, -64, bz - 1, bx + 4, -61, bz + 1, 'water');

    const placed = await tpSafe(RC, bot, NAME, bx, bankY, bz);
    chk('bank 场景：bot 到位', placed, `target=${bx},${bankY},${bz}`);
    await sleep(500);

    const entered = await swimStep(bot, { x: bx + 1, y: waterY, z: bz });
    chk('swimStep 从岸边进入低水面', entered.ok === true,
        `code=${entered.code ?? 'OK'} message=${entered.message ?? ''}`);
    chk('入水后水平进格', Math.abs(bot.entity.position.x - (bx + 1.5)) <= 0.75,
        `x=${bot.entity.position.x.toFixed(2)}`);

    // ── water surface -> bank：从水面游向岸边 ──
    // 把 bot 放到离岸两格的水面（bx+2），再游一步回到岸边的水面格（bx+1）。
    const inWater = await tpSafe(RC, bot, NAME, bx + 2, bankY, bz);
    chk('water 场景：bot 入水到位', inWater, `target=${bx + 2},${bankY},${bz}`);
    await sleep(500);

    const back = await swimStep(bot, { x: bx + 1, y: waterY, z: bz });
    chk('swimStep 从水面回到岸边', back.ok === true,
        `code=${back.code ?? 'OK'} message=${back.message ?? ''}`);
    chk('回岸水平进格', Math.abs(bot.entity.position.x - (bx + 1.5)) <= 0.75,
        `x=${bot.entity.position.x.toFixed(2)}`);
} finally {
    try { await arena.release(); } catch { /* cleanup best effort */ }
    try { bot.quit(); } catch { /* ignore */ }
    await sleep(500);
    console.log(`W4g swim bank: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
}
