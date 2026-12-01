// 主世界真实地形验收：S2（砍 8 个橡木）+ S3（3×3 平台）。
// 用独立 probe 账号，不干扰 deepseek；只测代码在真实地形的成功率。
// 选点：出生点不足 8 个时，按固定锚点顺序找；仍不足就显式停止。
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import { rcon } from './rcon.mjs';
import { collect } from '../src/agent/library/flow_collect.js';
import { planCollect, countReachableDigTargets } from '../src/agent/library/flow_collect_plan.js';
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

const S2_RADIUS = 32;
const ANCHORS = [
    [-150, 70, -230],
    [-220, 70, -120],
    [80, 70, -260],
];

async function tp(x, y, z, label = `tp@${x},${y},${z}`) {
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

    await waitForChunksOrThrow(label);
    await sleep(500);
}

async function waitForChunksOrThrow(label) {
    try {
        await withTimeout(bot.waitForChunksToLoad(), 15000);
    } catch (e) {
        throw new Error(`${label} 区块加载失败: ${errText(e)}`);
    }
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms)),
    ]);
}

async function runTest() {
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
    const flushTrace = () => {
        try {
            mkdirSync(dirname(traceFile), { recursive: true });
            const body = trace.length ? `${trace.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
            writeFileSync(traceFile, body);
            console.log(`[s2] trace=${traceFile} rows=${trace.length}`);
        } catch (e) {
            console.error(`[s2] trace-write-failed path=${traceFile} ${errText(e)}`);
        }
    };

    const sitePasses = (result) => !!result && result.rawCount >= 8 && result.reachableCount >= 8;
    let bestSite = null;
    const scanSite = (site) => {
        const p = bot.entity.position;
        const center = { x: p.x, y: p.y, z: p.z };
        onEvent({ type: 'site-start', site, radius: S2_RADIUS, center });
        let survey;
        try {
            survey = surveyArea(bot, S2_RADIUS);
        } catch (e) {
            const message = errText(e);
            onEvent({ type: 'scan-error', site, radius: S2_RADIUS, message });
            console.warn(`        [scan] ${site} 扫描异常: ${message}`);
            return null;
        }
        if (!survey || survey.scanError) {
            const message = survey?.scanError ?? 'surveyArea returned no result';
            onEvent({ type: 'scan-error', site, radius: S2_RADIUS, message });
            console.warn(`        [scan] ${site} 扫描失败: ${message}`);
            return null;
        }

        const rawCount = findBlocks(bot, 'oak_log', S2_RADIUS, 400).length;
        onEvent({ type: 'raw-count', site, radius: S2_RADIUS, count: rawCount });

        let plan;
        try {
            plan = planCollect(bot, {
                blockNames: ['oak_log'],
                want: 8,
                radius: S2_RADIUS,
                maxTargets: 8,
            });
        } catch (e) {
            plan = { ok: false, code: 'PLANNER_ERROR', message: errText(e), data: {} };
        }

        const reachableCount = plan.ok
            ? countReachableDigTargets(plan.data?.steps, center, S2_RADIUS)
            : 0;
        const plannerCode = plan.code ?? 'OK';
        const plannerMessage = plan.message ?? '';
        const result = { site, center, rawCount, reachableCount, plannerCode, plannerMessage };
        onEvent({
            type: 'reachable-count', site, center, radius: S2_RADIUS, count: reachableCount,
            planned: plan.data?.planned ?? null, code: plannerCode, message: plannerMessage || null,
        });
        onEvent({
            type: 'target-count', site, center, radius: S2_RADIUS, raw: rawCount,
            reachable: reachableCount, code: plannerCode, ok: sitePasses(result),
        });
        console.log(`        ${site} 中心 (${Math.floor(center.x)},${Math.floor(center.y)},${Math.floor(center.z)}) 半径 ${S2_RADIUS} 内 raw=${rawCount} reachable=${reachableCount} planner=${plannerCode}`);
        return result;
    };
    const considerSite = (result) => {
        if (!result) return null;
        if (!bestSite) {
            bestSite = result;
            return bestSite;
        }
        const resultPasses = sitePasses(result);
        const bestPasses = sitePasses(bestSite);
        if ((resultPasses && !bestPasses)
            || (resultPasses === bestPasses && result.reachableCount > bestSite.reachableCount)
            || (resultPasses === bestPasses && result.reachableCount === bestSite.reachableCount
                && result.rawCount > bestSite.rawCount)) {
            bestSite = result;
        }
        return bestSite;
    };

    try {
        STAGE='s2-warmup';
        onEvent({ type: 's2-start', radius: S2_RADIUS, anchors: ANCHORS.length });
        await sleep(2500);
        if (shuttingDown) return;
        await waitForChunksOrThrow('initial-scan');
        if (shuttingDown) return;
        await RC('op probe');
        await RC('gamemode survival probe');
        if (shuttingDown) return;
        bot.interrupt_code = false;

        // ---- 选点：出生点优先；不足 8 个时按固定锚点顺序重试。
        STAGE = 'scan';
        const mapDir = mapDirOf(bot);
        considerSite(scanSite('spawn'));

        for (const [x, y, z] of ANCHORS) {
            if (shuttingDown) return;
            if (sitePasses(bestSite)) break;
            const site = `anchor@${x},${y},${z}`;
            onEvent({ type: 'anchor-attempt', site, x, y, z });
            console.log(`        S2 可达目标不足，尝试锚点 (${x},${y},${z})`);
            try {
                await tp(x, y, z, site);
                if (shuttingDown) return;
                considerSite(scanSite(site));
            } catch (e) {
                const message = errText(e);
                onEvent({ type: 'tp-error', site, message });
                console.log(`        [tp 警告] 锚点 (${x},${y},${z}) 失败: ${message}`);
            }
            if (shuttingDown) return;
        }

        const finalReachable = bestSite?.reachableCount ?? 0;
        const finalRaw = bestSite?.rawCount ?? 0;
        const finalSite = bestSite?.site ?? 'none';
        const finalCode = bestSite?.plannerCode ?? 'SCAN_FAILED';
        const finalMessage = bestSite?.plannerMessage ?? '没有成功的地形扫描';
        const finalCenter = bestSite?.center ?? null;
        const finalPass = sitePasses(bestSite);
        check(`S2 场地：${S2_RADIUS} 格内至少 8 个橡木输入且 8 个可达目标`, finalPass,
            `reachable=${finalReachable} raw=${finalRaw} site=${finalSite} radius=${S2_RADIUS} planner=${finalCode}`);
        if (!finalPass) {
            onEvent({
                type: 'target-count', site: finalSite, center: finalCenter, radius: S2_RADIUS, raw: finalRaw,
                reachable: finalReachable, code: finalCode, ok: false, message: finalMessage || null,
            });
            if (finalRaw < 8) {
                check('S2 场地：橡木存在数不足 8，停止', false,
                    `raw=${finalRaw} reachable=${finalReachable} site=${finalSite}`);
            } else if (finalCode === 'NO_TARGET') {
                check('S2 场地：规划器 NO_TARGET，无可达目标，停止', false,
                    `site=${finalSite} raw=${finalRaw} message=${finalMessage}`);
            } else {
                check('S2 场地：可达目标不足，停止', false,
                    `reachable=${finalReachable} raw=${finalRaw} site=${finalSite} code=${finalCode} ${finalMessage}`);
            }
            return;
        }
        onEvent({
            type: 'target-count', site: finalSite, center: finalCenter, radius: S2_RADIUS, raw: finalRaw,
            reachable: finalReachable, code: finalCode, ok: true,
        });

        // ---- S2：砍 8 个橡木（8 分钟判据）
        STAGE='s2-setup';
        await RC('clear probe');
        await RC('give probe iron_axe 1');
        await RC('give probe dirt 64');
        await sleep(800);
        const before = countItem(bot, 'oak_log');
        const t2 = Date.now();
        STAGE='s2-collect';
        let r2;
        r2 = await collect(bot, 'oak_log', 8, {
            deadlineMs: 8 * 60 * 1000,
            radius: S2_RADIUS,
            mapDir,
            onEvent,
        });
        const dt2 = Date.now() - t2;
        const gained = countItem(bot, 'oak_log') - before;
        const honest2 = r2.ok && r2.data?.count === gained;
        check(`S2 主世界砍 8 橡木（真实地形）`, honest2 && gained >= 8,
            `报数=${r2.data?.count} 实际=${gained} 用时=${(dt2 / 1000).toFixed(1)}s code=${r2.code} ${r2.message ?? ''}`);
    } finally {
        flushTrace();
    }

    // ---- S3：5×5 受控场地内验证 3×3 平台
    // 真实地形里通常没有现成的 3×3 空地；按方案用 RCON 在 bot 附近清出 5×5 并铺满草地，
    // **地面已核验为实心**后再验证放置链，而不是靠选点运气。
    if (shuttingDown) return;
    const p0 = bot.entity.position.floored();
    const spot = { x: p0.x + 2, y: p0.y, z: p0.z + 2 };
    await RC(`fill ${spot.x - 2} ${spot.y} ${spot.z - 2} ${spot.x + 2} ${spot.y + 2} ${spot.z + 2} air`);
    await RC(`fill ${spot.x - 2} ${spot.y - 1} ${spot.z - 2} ${spot.x + 2} ${spot.y - 1} ${spot.z + 2} grass_block`);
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
