/**
 * W4g live gate: real tunnel step + ladder climb on the isolated test server.
 *
 * Requires test server 25566 / RCON 25576. Uses arena.mjs so it does not touch
 * the main world or the spawn area.
 */
import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { rcon } from './rcon.mjs';
import { rentArena, fillSafe, tpSafe } from './arena.mjs';
import { computeSafeZone, tunnelStep } from '../src/agent/library/atom_tunnel.js';
import { climbUp } from '../src/agent/library/act_climb.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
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
const arena = await rentArena(RC, 'actions', { halfSize: 16, y0: -64, y1: 64, groundY: -61 });
const bx = arena.x, bz = arena.z, feetY = arena.groundY + 1;

try {
    // ── tunnel: solid wall immediately ahead; tunnelStep must dig + move ──
    await fillSafe(RC, bx - 3, feetY, bz - 3, bx + 4, feetY + 3, bz + 3, 'air');
    await fillSafe(RC, bx - 3, arena.groundY, bz - 3, bx + 4, arena.groundY, bz + 3, 'stone');
    await RC(`setblock ${bx + 1} ${feetY} ${bz} stone`);
    await RC(`setblock ${bx + 1} ${feetY + 1} ${bz} stone`);
    await RC(`give ${NAME} diamond_pickaxe 1`);
    await RC(`give ${NAME} diamond_shovel 1`);
    const placed = await tpSafe(RC, bot, NAME, bx, feetY, bz);
    chk('tunnel 场地：bot 到位', placed, `target=${bx},${feetY},${bz}`);
    await sleep(500);
    const before = { x: bot.entity.position.x, z: bot.entity.position.z };
    const zone = computeSafeZone(bot, { radius: 4, up: 3, down: 3 });
    const tunnel = await tunnelStep(bot, { dx: 1, dz: 0 }, { zone });
    const after = { x: bot.entity.position.x, z: bot.entity.position.z };
    const moved = Math.hypot(after.x - before.x, after.z - before.z);
    const body = bot.blockAt(new Vec3(bx + 1, feetY, bz));
    const head = bot.blockAt(new Vec3(bx + 1, feetY + 1, bz));
    chk('tunnelStep 真机挖通并前进', tunnel.ok && moved >= 0.7,
        `code=${tunnel.code ?? 'OK'} moved=${moved.toFixed(2)} body=${body?.name} head=${head?.name}`);
    chk('tunnelStep 清掉身体/头部两格', ['air', 'cave_air'].includes(body?.name) && ['air', 'cave_air'].includes(head?.name),
        `body=${body?.name} head=${head?.name}`);

    // ── climb: ladder against a stone wall, then real jump-controlled ascent ──
    const cx = bx + 6, cz = bz + 4;
    await fillSafe(RC, cx - 1, feetY, cz - 1, cx + 2, feetY + 4, cz + 1, 'air');
    await fillSafe(RC, cx - 1, arena.groundY, cz - 1, cx + 2, arena.groundY, cz + 1, 'stone');
    await fillSafe(RC, cx + 1, feetY, cz, cx + 1, feetY + 5, cz, 'stone');
    for (let y = feetY; y <= feetY + 5; y++) {
        await RC(`setblock ${cx} ${y} ${cz} ladder[facing=west]`);
    }
    const climbedIntoPlace = await tpSafe(RC, bot, NAME, cx, feetY, cz);
    chk('climb 场地：bot 到位', climbedIntoPlace, `target=${cx},${feetY},${cz}`);
    await sleep(500);
    const beforeY = bot.entity.position.y;
    const climb = await climbUp(bot, { steps: 4, timeout: 7000 });
    const afterY = bot.entity.position.y;
    chk('climbUp 真机沿梯子上行', climb.ok && afterY - beforeY >= 3.5,
        `code=${climb.code ?? 'OK'} y=${beforeY.toFixed(2)}→${afterY.toFixed(2)} Δ=${(afterY - beforeY).toFixed(2)}`);
} finally {
    try { await arena.release(); } catch { /* cleanup best effort */ }
    try { bot.quit(); } catch { /* ignore */ }
    await sleep(500);
    console.log(`W4g tunnel/climb: ${pass} PASS / ${fail} FAIL`);
    process.exit(fail ? 1 : 0);
}