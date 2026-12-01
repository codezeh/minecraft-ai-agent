// 主世界真实地形验收：S2（砍 8 个橡木）+ S3（3×3 平台）。
// 用独立 probe 账号，不干扰 deepseek；只测代码在真实地形的成功率。
// 选点：出生点不足 8 个时，按固定锚点顺序找；仍不足就显式停止。
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import { rcon } from './rcon.mjs';
import { collect } from '../src/agent/library/flow_collect.js';
import { placePlatform } from '../src/agent/library/flow_platform.js';
import { countItem, blockAt, findBlocks } from '../src/agent/library/query_perceive.js';
import { mapDirOf } from '../src/agent/library/bot_paths.js';
import { surveyArea } from '../src/agent/library/skills.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const RC = (c) => rcon(c, { port: 25575 });

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`  PASS  ${name}  ${detail}`); }
    else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25565, username: 'probe', auth: 'offline', version: '1.21.8' });
bot.loadPlugin(pf.pathfinder);

const errText = (e) => String(e?.message ?? e).slice(0, 160);
let STAGE = 'init';
let shuttingDown = false;
let finalizing = null;

function finalize(code, reason) {
    if (finalizing) return finalizing;
    shuttingDown = true;
    bot.interrupt_code = true;
    try { bot.pathfinder?.stop(); } catch { /* best-effort stop */ }
    finalizing = (async () => {
        try {
            await RC('deop probe');
            console.log(`[cleanup] deop probe reason=${reason}`);
        } catch (e) {
            console.warn(`[cleanup] deop probe failed reason=${reason}: ${errText(e)}`);
        }
        try { bot.quit(); } catch { /* best-effort quit */ }
        console.log(`[cleanup] exit=${code} reason=${reason}`);
        process.exitCode = code;
        setTimeout(() => process.exit(code), 100).unref();
    })();
    return finalizing;
}

function requestShutdown(code, reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] code=${code} reason=${reason}`);
    void finalize(code, reason);
}

bot.on('error', (e) => {
    console.log('BOT_ERROR', e.message);
    requestShutdown(1, `bot-error: ${errText(e)}`);
});
bot.on('kicked', (r) => {
    console.log('KICKED during stage:', STAGE, JSON.stringify(r).slice(0, 160));
    requestShutdown(2, `kicked during ${STAGE}`);
});

const ANCHORS = [
    [-150, 70, -230],
    [-220, 70, -120],
    [80, 70, -260],
];

async function tp(x, y, z) {
    // RCON 传送是服务端权威位置；位置和区块稳定后再扫描，避免数到旧区块。
    await RC(`tp probe ${x} ${y} ${z}`);

    let lastPos = '';
    let stableSamples = 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const p = bot.entity?.position;
        const near = p && Math.hypot(p.x - x, p.z - z) <= 2;
        const posKey = near ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : '';
        if (posKey && posKey === lastPos) stableSamples++;
        else stableSamples = posKey ? 1 : 0;
        lastPos = posKey;
        if (stableSamples >= 3) break;
        await sleep(250);
    }
    if (stableSamples < 3) throw new Error(`tp 位置稳定超时 (${x},${y},${z})`);

    try {
        await withTimeout(bot.waitForChunksToLoad(), 15000);
    } catch (e) {
        console.warn(`        [tp] 区块稳定警告 (${x},${y},${z}): ${errText(e)}`);
    }
    await sleep(500);
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms)),
    ]);
}

async function runTest() {
    await sleep(2500);
    if (shuttingDown) return;
    await RC('op probe');
    await RC('gamemode survival probe');
    if (shuttingDown) return;
    bot.interrupt_code = false;

    // ---- 选点：出生点优先；不足 8 个时按固定锚点顺序重试。
    STAGE = 'scan';
    const mapDir = mapDirOf(bot);
    let survey = surveyArea(bot, 32);
    let targetCount = findBlocks(bot, 'oak_log', 32, 400).length;
    let site = `spawn@${bot.entity.position.floored()}`;
    console.log(`        出生点 ${bot.entity.position.floored()}，半径 32 内 oak_log: ${targetCount}；地形扫描=${survey?.summary ? 'ok' : 'unknown'}`);

    for (const [x, y, z] of ANCHORS) {
        if (targetCount >= 8) break;
        console.log(`        S2 场地不足，尝试锚点 (${x},${y},${z})`);
        try {
            await tp(x, y, z);
            if (shuttingDown) return;
            survey = surveyArea(bot, 32);
            targetCount = findBlocks(bot, 'oak_log', 32, 400).length;
            site = `anchor@${x},${y},${z}`;
            console.log(`        锚点 (${x},${y},${z}) 半径 32 内 oak_log: ${targetCount}；地形扫描=${survey?.summary ? 'ok' : 'unknown'}`);
        } catch (e) {
            console.log(`        [tp 警告] 锚点 (${x},${y},${z}) 失败: ${errText(e)}`);
        }
    }
    if (shuttingDown) return;

    check('S2 场地：32 格内至少 8 个橡木目标', targetCount >= 8,
        `count=${targetCount} site=${site} radius=32`);
    if (targetCount < 8) {
        check('S2 场地：可达目标不足，停止', false, `count=${targetCount} site=${site}`);
        return;
    }

    // ---- S2：砍 8 个橡木（8 分钟判据）
    STAGE='s2-setup';
    await RC('clear probe');
    await RC('give probe iron_axe 1');
    await RC('give probe dirt 64');
    await sleep(800);
    const traceFile = process.env.W4G_S2_TRACE
        || join(process.cwd(), 'data', 'tmp', `w4g-s2-trace-${Date.now()}.jsonl`);
    const trace = [];
    let traceAppendOk = false;
    try {
        mkdirSync(dirname(traceFile), { recursive: true });
        writeFileSync(traceFile, '');
        traceAppendOk = true;
    } catch (e) {
        console.error(`[s2] trace-init-failed path=${traceFile} ${errText(e)}`);
    }
    const onEvent = (event = {}) => {
        const row = { ...event, at: Date.now() };
        if (row.pos == null && Number.isFinite(row.x) && Number.isFinite(row.y) && Number.isFinite(row.z)) {
            row.pos = { x: row.x, y: row.y, z: row.z };
        }
        trace.push(row);
        const line = JSON.stringify(row);
        console.log(`[s2-trace] ${line}`);
        if (!traceAppendOk) return;
        try {
            appendFileSync(traceFile, `${line}\n`);
        } catch (e) {
            traceAppendOk = false;
            console.error(`[s2] trace-append-failed path=${traceFile} ${errText(e)}`);
        }
    };
    const before = countItem(bot, 'oak_log');
    const t2 = Date.now();
    STAGE='s2-collect';
    let r2;
    try {
        r2 = await collect(bot, 'oak_log', 8, {
            deadlineMs: 8 * 60 * 1000,
            radius: 32,
            mapDir,
            onEvent,
        });
    } finally {
        try {
            mkdirSync(dirname(traceFile), { recursive: true });
            const body = trace.length ? `${trace.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
            writeFileSync(traceFile, body);
            console.log(`[s2] trace=${traceFile} rows=${trace.length}`);
        } catch (e) {
            console.error(`[s2] trace-write-failed path=${traceFile} ${errText(e)}`);
        }
    }
    const dt2 = Date.now() - t2;
    const gained = countItem(bot, 'oak_log') - before;
    const honest2 = r2.ok && r2.data?.count === gained;
    check(`S2 主世界砍 8 橡木（真实地形）`, honest2 && gained >= 8,
        `报数=${r2.data?.count} 实际=${gained} 用时=${(dt2 / 1000).toFixed(1)}s code=${r2.code} ${r2.message ?? ''}`);

    // ---- S3：3×3 平台
    // 真实地形里通常没有现成的 3×3 空地；按方案用 RCON 在 bot 附近造一个
    // **地面已核验为实心**的受控场地，再验证放置链，而不是靠选点运气。
    if (shuttingDown) return;
    const p0 = bot.entity.position.floored();
    const spot = { x: p0.x + 2, y: p0.y, z: p0.z + 2 };
    await RC(`fill ${spot.x - 1} ${spot.y} ${spot.z - 1} ${spot.x + 1} ${spot.y + 2} ${spot.z + 1} air`);
    await RC(`fill ${spot.x - 1} ${spot.y - 1} ${spot.z - 1} ${spot.x + 1} ${spot.y - 1} ${spot.z + 1} grass_block`);
    await sleep(1000);
    let okCells = 0, floorCells = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        const air = blockAt(bot, { x: spot.x + dx, y: spot.y, z: spot.z + dz });
        const floor = blockAt(bot, { x: spot.x + dx, y: spot.y - 1, z: spot.z + dz });
        if (air && ['air', 'cave_air', 'short_grass', 'tall_grass'].includes(air.name)) okCells++;
        if (floor && floor.name === 'grass_block') floorCells++;
    }
    check('S3 场地：3×3 地面已核验（空中读数只作诊断）', floorCells === 9,
        `air=${okCells}/9 floor=${floorCells}/9 center=${spot.x},${spot.y},${spot.z}`);
    await RC('give probe oak_planks 64');
    await sleep(500);
    const t3 = Date.now();
    STAGE='s3-place';
    const r3 = await placePlatform(bot, 'oak_planks', spot);
    const dt3 = Date.now() - t3;
    let verified = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        if (blockAt(bot, { x: spot.x + dx, y: spot.y, z: spot.z + dz })?.name === 'oak_planks') verified++;
    }
    check('S3 主世界 3×3 平台（9 格核验）', r3.ok && verified === 9,
        `报数=${r3.data?.placed}/9 实测=${verified}/9 用时=${(dt3 / 1000).toFixed(1)}s 空地=${okCells}/9 code=${r3.code} ${r3.message ?? ''} failed=${JSON.stringify(r3.data?.failed ?? [])}`);
    await RC('clear probe');
    console.log(`\n合计 ${passed} PASS / ${failed} FAIL`);
}

bot.once('spawn', async () => {
    try {
        await runTest();
    } catch (e) {
        failed++;
        console.error('TEST_ERROR', errText(e));
    } finally {
        if (!shuttingDown) await finalize(failed ? 1 : 0, 'spawn-finally');
    }
});
