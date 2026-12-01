/**
 * W4g live gate: 深水连续 swim 跨河（6 宽 × 4 深，bench_deepwater 同几何）。
 *
 * 只跑隔离测试服（25566 / RCON 25576），用 arena.mjs 租远处场地，不碰主世界。
 *
 * 2026-12-01 裁决：齐平单步岸->水在当前实现上会过（深水横渡 10/10 同源），不能当失败样本。
 * 真正缺陷是「跨水中的连续 swim 步」中途 TIMEOUT（deepwater 每轮先出现 swim(...) TIMEOUT 再重规划绕开）。
 * 因此本脚本：
 *   A. 保留齐平单步岸->水为诊断 PASS（原 brief key code）。
 *   B. 用 bench_deepwater 同几何（6 宽 × 4 深河），从西岸直接连续调用 swimStep 跨 6 个水格，
 *      逐步记录 from/to/computedInCell/atSurface/cost/result。**GREEN 合同**：六步都必须 OK，
 *      最终位于各自格内且在水面；任一步越格、未出水或失败都会让脚本退出 1。
 */
import mineflayer from 'mineflayer';
import Vec3 from 'vec3';
import { rcon } from './rcon.mjs';
import { rentArena, fillSafe, tpSafe } from './arena.mjs';
import { swimStep, SWIM_ARRIVE_XZ } from '../src/agent/library/act_swim.js';
import { installPositionGuard } from '../src/sim/position_guard.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RC = (command) => rcon(command, { port: 25576 });
const NAME = 'w4g' + (Date.now() % 100000);
let pass = 0, fail = 0;
let fatal = null;
let botError = null;
const chk = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`PASS ${name}  ${detail}`); }
    else { fail++; console.log(`FAIL ${name}  ${detail}`); }
};

const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25566, username: NAME,
    auth: 'offline', version: '1.21.8',
});
installPositionGuard(bot);
bot.on('error', (e) => { botError = String(e?.message ?? e); console.log('BOT_ERROR', botError); });
bot.on('kicked', (r) => { botError = String(r).slice(0, 160); console.log('KICKED', botError); });

const arenas = [];
const fmt = (v) => v == null ? 'null' : (Number.isFinite(v) ? Number(v).toFixed(2) : String(v));
const posOf = (b) => {
    const p = b?.entity?.position;
    return p && Number.isFinite(p.x) ? { x: p.x, y: p.y, z: p.z } : null;
};
const waterSurfaceState = (b) => {
    const p = posOf(b);
    if (!p) return { atSurface: false, feet: null, head: null, below: null };
    const feetY = Math.floor(p.y);
    const at = (dy) => b.blockAt?.(new Vec3(Math.floor(p.x), feetY + dy, Math.floor(p.z)), false)?.name ?? null;
    const feet = at(0), below = at(-1), head = at(1);
    const isWater = (n) => typeof n === 'string' && /water/.test(n);
    const isAir = (n) => n == null || n === 'air' || n === 'cave_air' || n === 'void_air';
    const atSurface = (isWater(feet) || isWater(below) || isWater(head)) && isAir(head);
    return { atSurface, feet, head, below };
};

try {
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('bot spawn timeout')), 45000);
        bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    });

    await sleep(1500);
    await RC('difficulty peaceful');
    await RC('gamerule doMobSpawning false').catch(() => '');
    await RC('time set day').catch(() => '');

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
        const ap = posOf(bot);
        chk('A swimStep 从岸边进入低水面', entered.ok === true,
            `code=${entered.code ?? 'OK'} cost=${entered.data?.costMs ?? '-'}ms`);
        chk('A 入水后水平进格', !!ap && Math.abs(ap.x - (bx + 1.5)) <= 0.75,
            `x=${ap ? ap.x.toFixed(2) : 'null'}`);
    }

    // ── B. 深水同几何：连续 swimStep 跨 6 宽河（GREEN 回归合同）──────────
    {
        const G = -61, S = -60;
        const river = await rentArena(RC, 'default', { halfSize: 26, y0: -64, y1: 64, groundY: G });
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

        if (placed) {
            await sleep(400);

            // 直接连续 swimStep 跨 6 个水格（不经过 walkTo / pathfinder）
            let bFailed = false;
            for (let i = 0; i < RIVER_W && !bFailed; i++) {
                const tx = x0 + i;
                const targetCx = tx + 0.5, targetCz = RZ + 0.5;
                const before = posOf(bot);

                // 目标格必须是水（否则 swimStep 必然 NO_TARGET，样本无效）
                const tblock = bot.blockAt?.(new Vec3(tx, G, RZ), false);
                const targetIsWater = !!tblock && /water/.test(tblock.name);
                if (!targetIsWater) {
                    chk(`B 目标格非水 #${i + 1} (${tx},${G})`, false, `block=${tblock?.name ?? 'null'}`);
                    bFailed = true;
                    break;
                }

                // 连续性：每一步起点应贴近上一步目标格心（防被弹射 25 格后仍当作有效推进）
                if (i > 0) {
                    const prevCx = (x0 + (i - 1)) + 0.5;
                    const contDist = before ? Math.hypot(before.x - prevCx, before.z - targetCz) : Infinity;
                    const contOk = contDist <= 1.0;
                    chk(`B 连续性 #${i + 1} 起点距前格心`, contOk,
                        `dist=${Number.isFinite(contDist) ? contDist.toFixed(2) : 'null'} from=(${fmt(before?.x)},${fmt(before?.y)},${fmt(before?.z)})`);
                    if (!contOk) { bFailed = true; break; }
                }

                const step = await swimStep(bot, { x: tx, y: G, z: RZ }, { timeoutMs: 8000 });
                const after = posOf(bot);
                const computedDist = after ? Math.hypot(after.x - targetCx, after.z - targetCz) : Infinity;
                const computedInCell = computedDist <= SWIM_ARRIVE_XZ;
                const surf = waterSurfaceState(bot);
                const ok = step.ok === true && computedInCell === true && surf.atSurface === true;
                chk(`B swimStep 跨河 #${i + 1} 目标(${tx},${G})`, ok,
                    `code=${step.code ?? 'OK'} ok=${step.ok} computedInCell=${computedInCell} atSurface=${surf.atSurface} `
                    + `cost=${step.data?.costMs ?? '-'}ms `
                    + `from=(${fmt(before?.x)},${fmt(before?.y)},${fmt(before?.z)}) to=(${fmt(after?.x)},${fmt(after?.y)},${fmt(after?.z)}) `
                    + `feet=${surf.feet} head=${surf.head} msg=${step.message ?? ''}`);
                if (!ok) { bFailed = true; break; }
            }
        } else {
            chk('B 跨河 swimStep', false, 'bot 未到位，跳过 B 循环');
        }
    }
} catch (e) {
    fatal = String(e?.message ?? e);
    console.error('FATAL', fatal);
} finally {
    for (const a of arenas.reverse()) { try { await a.release(); } catch { /* cleanup best effort */ } }
    try { bot.quit(); } catch { /* ignore */ }
    await sleep(500);
    console.log(`W4g swim bank: ${pass} PASS / ${fail} FAIL${fatal ? ' / FATAL' : ''}${botError ? ' / BOT_ERROR' : ''}`);
    process.exitCode = (fail > 0 || fatal || botError) ? 1 : 0;
}
