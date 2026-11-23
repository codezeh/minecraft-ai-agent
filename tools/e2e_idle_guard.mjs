/**
 * 空闲回归探针：**起真 agent、不派任何指令**，观察 N 秒，数「空闲自造板单」与
 * `executing code...` 的次数。
 *
 * 为什么需要它（而不是复用 firstnight）：
 *   firstnight 起 agent 后马上就会下发「跟着我 / 砍4块木头」，agent 一直不空闲 ⇒
 *   根本观察不到「挂机」这个场景。而用户反馈的体验缺陷（队友挂机时自己跑去挖矿、
 *   占住 action 槽、玩家指令排队）**只在空闲时发生**。
 *
 * ★ 断言必须是**双向**的（这是本文件的立身之本）：
 *   · 默认（开关未开）：60 秒内板上 0 张、自造 0 张、`executing code` 0 次；
 *   · 对照（`MC_IDLE_SELF_JOBS=1`）：同样 60 秒，自造 ≥1 张、`executing code` > 0。
 *   只验前者的话，「调度器被改死、什么都不发生」也会通过 —— 那种"绿"毫无价值。
 *
 * 判据来源（都可判定，不靠"看起来没动"）：
 *   ① 板库 SQLite `jobs` 表快照 —— 行数、`source='self'` 或 `why LIKE 'idle-need%'` 的行数；
 *   ② agent.log 里 `executing code` 的出现次数 —— 修前是每 3 秒一次（60 秒≈20 次）。
 *
 * 用法（由 `scripts/e2e.ps1 -Scenario idle` 驱动，一般不手工跑）：
 *   node tools/e2e_idle_probe.mjs --run-dir <服务端运行目录> [--observe-ms 60000] [--modes off,on]
 *
 * 环境（外层给）：MC_PORT / RCON_PORT / RCON_PASSWORD / MINDSERVER_PORT / MC_BOTS_ROOT / MC_WORLD_DIR
 * 退出码：0 = 全部断言通过；1 = 有失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { rcon } from './rcon.mjs';
import { startMockLLM } from './fixtures/mock_llm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIND_DIR = path.resolve(HERE, '..');      // mindcraft/
const MAIN_JS = path.join(MIND_DIR, 'main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const RUN_DIR = arg('--run-dir');
const OBSERVE_MS = Number(arg('--observe-ms', 60000));
const MODES = String(arg('--modes', 'off,on')).split(',').map((s) => s.trim()).filter(Boolean);
const MC_PORT = Number(process.env.MC_PORT || 25566);
const RCON_PORT = Number(process.env.RCON_PORT || 25576);
const MS_PORT = Number(process.env.MINDSERVER_PORT || 18093);
if (!RUN_DIR) { console.error('缺少 --run-dir（服务端运行目录）'); process.exit(2); }
fs.mkdirSync(RUN_DIR, { recursive: true });

const results = [];
const chk = (name, pass, detail = '') => {
    results.push({ name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} —— ${detail}`);
    return !!pass;
};
const RC = (c) => rcon(c, { port: RCON_PORT });

// ── 板库定位与快照 ────────────────────────────────────────────────
function findBoardDb(root) {
    const worlds = path.join(root, 'bots', '_worlds');
    if (!fs.existsSync(worlds)) return null;
    for (const name of fs.readdirSync(worlds)) {
        const p = path.join(worlds, name, '_board', 'board.sqlite');
        if (fs.existsSync(p)) return p;
    }
    return null;
}

/** 板快照：总行数 + 「空闲自造」行数（source=self 或 why 带 idle-need）。 */
function snapshot(boardDb) {
    if (!boardDb) return { total: -1, selfCreated: -1, rows: [] };
    try {
        const db = new DatabaseSync(boardDb);
        const rows = db.prepare('select id, skill, source, why, createdAt from jobs').all();
        db.close();
        const selfCreated = rows.filter((r) => String(r.source) === 'self' || /idle-need/i.test(String(r.why ?? ''))).length;
        return { total: rows.length, selfCreated, rows };
    } catch (e) {
        return { total: -1, selfCreated: -1, rows: [], err: String(e?.message ?? e) };
    }
}

/**
 * 清空板单（只用于 off 模式的**干净基线**）。
 * 为什么可以清：探针自己起的 agent 刚被杀，板上不会有正在被认领的单；
 * 这里清的是上一轮（可能是 on 对照）留下的历史行，不清的话"板上 0 张"就不是硬断言。
 */
function clearBoardJobs(boardDb) {
    if (!boardDb) return false;
    try {
        const db = new DatabaseSync(boardDb);
        db.exec('delete from jobs');
        db.close();
        return true;
    } catch { return false; }
}

/** 等端口不再被监听（上一个 agent 的 mindserver 退出后释放）。 */
async function waitPortFree(port, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const free = await new Promise((resolve) => {
            const s = net.createServer();
            s.once('error', () => resolve(false));
            s.once('listening', () => s.close(() => resolve(true)));
            s.listen(port, '127.0.0.1');
        });
        if (free) return true;
        await sleep(1000);
    }
    return false;
}

/** 跑一个模式：起 agent → 空闲观察 → 断言 → 收掉。 */
async function runMode(mode) {
    const isOn = mode === 'on';
    const label = isOn ? '对照·开关 ON' : '默认·开关 OFF';
    const BOT = isOn ? 'E2EIdleOn' : 'E2EIdleOff';

    await waitPortFree(MS_PORT);
    await sleep(1000);

    // stub 模型（本场景不需要任何规则命中；agent 空闲时不会收到玩家消息）
    const llm = await startMockLLM({ rules: [], fallback: '嗯，我在。' });

    const profilePath = path.join(RUN_DIR, `idle-profile-${mode}.json`);
    fs.writeFileSync(profilePath, JSON.stringify({
        name: BOT,
        model: 'stub-fixed',
        api: 'openai',
        url: llm.url,
        narrate_behavior: false,
        chat_bot_messages: false,
        // 关掉自动行为：它们自己会用 actions.runAction 抢动作槽，干扰"空闲"这件事的观察
        modes: {
            self_preservation: false, unstuck: false, cowardice: false, self_defense: false,
            hunting: false, item_collecting: false, torch_placing: false, elbow_room: false,
            idle_staring: false, cheat: false,
        },
    }, null, 2), 'utf8');

    const agentLog = path.join(RUN_DIR, `agent-idle-${mode}.log`);
    const outFd = fs.openSync(agentLog, 'w');
    const errFd = fs.openSync(agentLog + '.err', 'w');

    const env = {
        ...process.env,
        MINECRAFT_PORT: String(MC_PORT),
        MINDSERVER_PORT: String(MS_PORT),
        PROFILES: JSON.stringify([profilePath]),
        SETTINGS_JSON: JSON.stringify({
            auto_open_ui: false, load_memory: false, init_message: null, max_commands: -1,
            language: 'en', narrate_behavior: false, chat_bot_messages: false,
        }),
        OPENAI_API_KEY: process.env.OPENAI_API_KEY || 'e2e-stub-no-key',
        MINDSERVER_TOKEN: crypto.randomUUID(),
        MC_BOTS_ROOT: process.env.MC_BOTS_ROOT || path.join(RUN_DIR, 'bots'),
        MC_WORLD_DIR: process.env.MC_WORLD_DIR || path.join(RUN_DIR, 'world'),
        NODE_ENV: 'production',
    };
    // ★ 被测开关：OFF 时**删掉**这个变量（模拟"用户没设过"，而不是传 '0'）；
    //   ON 时显式设 1。这样两个模式测的是真实的两条路径。
    if (isOn) env.MC_IDLE_SELF_JOBS = '1';
    else delete env.MC_IDLE_SELF_JOBS;

    const agentProc = spawn(process.execPath, [MAIN_JS, '--profiles', profilePath], {
        cwd: RUN_DIR, env, stdio: ['ignore', outFd, errFd],
    });
    let exited = false;
    agentProc.on('exit', () => { exited = true; });

    const cleanup = async () => {
        try { agentProc.kill(); } catch { /* ignore */ }
        await sleep(1500);
        try { await llm.close(); } catch { /* ignore */ }
        try { fs.closeSync(outFd); fs.closeSync(errFd); } catch { /* ignore */ }
    };

    // 等入服
    let joined = false;
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
        if (exited) break;
        const list = String(await RC('list').catch(() => ''));
        if (new RegExp(`\\b${BOT}\\b`).test(list)) { joined = true; break; }
        await sleep(2000);
    }
    if (!chk(`[${label}] agent 入服`, joined, joined ? BOT : `180s 内未入服（日志 ${agentLog}）`)) {
        await cleanup();
        return;
    }

    // 板库
    let boardDb = null;
    for (let i = 0; i < 60 && !boardDb; i++) { boardDb = findBoardDb(RUN_DIR); if (!boardDb) await sleep(1000); }
    if (!chk(`[${label}] 找到任务板库（能对板单做可判定计数）`, !!boardDb, boardDb || '找不到 board.sqlite')) {
        await cleanup();
        return;
    }

    // OFF 模式：先清空历史行，让"板上 0 张"是硬断言
    if (!isOn) {
        const cleared = clearBoardJobs(boardDb);
        chk(`[${label}] 观察前已清空板上历史单（干净基线）`, cleared, cleared ? 'delete from jobs' : '清空失败');
    }

    // 观察窗口：完全空闲，不派任何指令
    await sleep(3000);
    const base = snapshot(boardDb);
    const t0 = Date.now();
    const samples = [];
    while (Date.now() - t0 < OBSERVE_MS) {
        await sleep(3000);
        const s = snapshot(boardDb);
        samples.push(s.total);
    }
    const after = snapshot(boardDb);

    let log = '';
    try { log = fs.readFileSync(agentLog, 'utf8'); } catch { /* ignore */ }
    const execCode = (log.match(/executing code/g) ?? []).length;
    const newSelf = after.selfCreated - base.selfCreated;
    const newTotal = after.total - base.total;
    const skills = [...new Set(after.rows.map((r) => r.skill))];

    console.log(`[${label}] 板单 ${base.total} → ${after.total}（新增 ${newTotal}；自造 ${base.selfCreated} → ${after.selfCreated}，新增 ${newSelf}）`);
    console.log(`[${label}] 观察窗口采样 ${JSON.stringify(samples)}`);
    console.log(`[${label}] agent.log: executing code = ${execCode} 次；板上技能 = ${JSON.stringify(skills)}`);
    for (const r of after.rows.slice(0, 8)) console.log(`  [${label}] 板单 ${r.id} skill=${r.skill} source=${r.source} why=${r.why}`);

    if (isOn) {
        // 对照：开关打开时必须看得到「自造」发生
        chk(`[${label}] 空闲 60 秒内出现空闲自造板单（≥1 张）`, newSelf >= 1,
            `新增自造 ${newSelf} 张（板上 ${base.total} → ${after.total}）`);
        chk(`[${label}] agent.log 出现 executing code（> 0 次）`, execCode > 0,
            `executing code = ${execCode} 次`);
        chk(`[${label}] 自造单的指纹正确（source=self 且 why=idle-need:*）`,
            after.rows.some((r) => String(r.source) === 'self' && /idle-need/i.test(String(r.why ?? ''))),
            `示例=${JSON.stringify(after.rows.filter((r) => /idle-need/i.test(String(r.why ?? ''))).slice(0, 2).map((r) => ({ skill: r.skill, why: r.why })))}`);
    } else {
        // 默认：一条都不许自造
        chk(`[${label}] 空闲 60 秒后板上仍是 0 张`, after.total === 0,
            `板上 ${after.total} 张（采样 ${JSON.stringify(samples)}）`);
        chk(`[${label}] 空闲 60 秒内没有新增空闲自造板单`, newSelf === 0,
            `新增自造 ${newSelf} 张`);
        chk(`[${label}] 空闲 60 秒内没有新增 obtain/craft 单`,
            !after.rows.some((r) => ['obtain', 'craft', 'store', 'shelter', 'eat', 'mine'].includes(String(r.skill))),
            `板上技能集合=${JSON.stringify(skills)}`);
        chk(`[${label}] agent.log 里没有 executing code（修前是每 3 秒一次）`, execCode === 0,
            `executing code = ${execCode} 次`);
    }

    await cleanup();
}

// ── 主流程：先 off（干净基线）再 on（对照）──────────────────────────
console.log(`空闲回归探针：模式=${JSON.stringify(MODES)}，每个模式观察 ${Math.round(OBSERVE_MS / 1000)} 秒`);
for (const mode of MODES) {
    if (mode !== 'off' && mode !== 'on') { console.error(`未知模式：${mode}`); process.exit(2); }
    await runMode(mode);
}

const pass = results.filter((r) => r.pass).length;
const fail = results.length - pass;
console.log(`\n本探针：${pass}/${results.length} 条通过`);
console.log(`日志：${RUN_DIR}/agent-idle-off.log、${RUN_DIR}/agent-idle-on.log`);
process.exit(fail === 0 ? 0 : 1);
