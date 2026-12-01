/**
 * t7 真机回归：**新建 bot → 入服 → 跟随 → 采集核对背包 → 取消任务**（停服与备份校验在外层
 * `scripts/e2e.ps1` 里做，因为它们的对象是"进程停掉之后磁盘上的东西"）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这条测试测什么、不测什么（用户明确取舍，2026-11-20）
 *   · 测**游戏与任务行为**：bot 真的进服、真的跟着玩家走、真的砍到木头（背包 +N）、
 *     真的被取消且取消后不再产出 —— 每一步都有可判定的断言，不许"看起来动了"。
 *   · **不测模型**：模型回复走本地固定 stub（`tools/fixtures/mock_llm.mjs`），
 *     同一输入永远同一输出，不需要任何 API key。
 *
 * 为什么要"真 agent 进程"而不是自己手搭链路：
 *   t51 的教训 —— 手工搭（裸 bot + 手写 BoardScheduler）踩了 4 个接线 bug，
 *   测出来的东西和用户实际用的不是同一条路。这里 `node main.js --profiles <临时 profile>`
 *   起**生产启动路径**，指令从**面板 socket**（与浏览器同一个 `send-message` → `job:*`）发进去；
 *   唯一的"假"是那个模型端点。
 *
 * 断言的数据来源（都不是"她自己说的"）：
 *   · 面板状态：`agents-status`（in_game / socket_connected）+ `state-update`（gameplay.position）
 *   · 背包数量：RCON `clear <bot> minecraft:oak_log 0`（只数不清）—— 服务端权威
 *   · 位置：RCON `data get entity <bot> Pos`（服务端权威，不是客户端自报）
 *   · 作业状态：`job:changed` 推送 + `job:list` 拉取（t4 的五态状态机）
 *
 * 用法（一般由 scripts/e2e.ps1 -Scenario firstnight 驱动）：
 *   node tools/e2e_first_contact_live.mjs --run-dir <服务端运行目录> [--player E2EPlayer] [--bot E2EBot]
 *
 * 依赖环境变量（外层脚本设）：MC_PORT / RCON_PORT / RCON_PASSWORD / MINDSERVER_PORT。
 * 退出码：0 = 全部断言通过；1 = 有失败（逐条 PASS/FAIL 已打印，日志路径在末尾）。
 * ═══════════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import mineflayer from 'mineflayer';
import { io as ioc } from 'socket.io-client';

import { rcon } from './rcon.mjs';
import { connectMindserver, awaitConnect } from './lib/ms_token.mjs';
import { startMockLLM } from './fixtures/mock_llm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIND_DIR = path.resolve(HERE, '..');          // mindcraft/
const MAIN_JS = path.join(MIND_DIR, 'main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 参数 ────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const RUN_DIR = arg('--run-dir');
const BOT = arg('--bot', 'E2EBot');
const PLAYER = arg('--player', 'E2EPlayer');
const MC_PORT = Number(process.env.MC_PORT || 25566);
const RCON_PORT = Number(process.env.RCON_PORT || 25576);
const MS_PORT = Number(process.env.MINDSERVER_PORT || 18093);
const BOOT_TIMEOUT_MS = Number(arg('--boot-timeout-ms', 180000));

if (!RUN_DIR) {
    console.error('缺少 --run-dir（服务端运行目录）');
    process.exit(2);
}
fs.mkdirSync(RUN_DIR, { recursive: true });

// ── 结果记账 ────────────────────────────────────────────────────
const results = [];
function chk(name, pass, detail = '') {
    results.push({ name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} —— ${detail}`);
    return !!pass;
}
const counts = () => ({
    pass: results.filter((r) => r.pass).length,
    fail: results.filter((r) => !r.pass).length,
});

// ── RCON 一句封装（失败也要能被断言看见，不静默）──────��─────────
const RC = (cmd) => rcon(cmd, { port: RCON_PORT });

/** 服务端权威坐标：`data get entity <name> Pos` → `[x, y, z]`；解析不出返回 null。 */
async function serverPos(name) {
    const raw = String(await RC(`data get entity ${name} Pos`).catch(() => ''));
    const m = raw.match(/\[\s*(-?\d+(?:\.\d+)?)d?,\s*(-?\d+(?:\.\d+)?)d?,\s*(-?\d+(?:\.\d+)?)d?/);
    if (!m) return null;
    return { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]), raw: raw.trim() };
}

/** 服务端权威背包数量：`clear <name> <item> 0`（只统计、不删除）。 */
async function inventoryCount(name, item) {
    const raw = String(await RC(`clear ${name} ${item} 0`).catch(() => ''));
    // 有物品："Found 3 matching item(s) on player X"；没有："No items were found on player X"
    if (/no items were found/i.test(raw)) return { count: 0, raw: raw.trim() };
    const m = raw.match(/(\d+)/);
    return { count: m ? Number(m[1]) : null, raw: raw.trim() };
}

const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : null);
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// ══════════════════════════════════════════════════════════════════
// 0) 本地 stub 模型：固定输入 → 固定回复
// ══════════════════════════════════════════════════════════════════
const llm = await startMockLLM({
    rules: [
        // 「跟着我」→ 走到玩家身边（**有限**任务：走到就结束）
        // ★ 为什么不是 !followPlayer：那是无尽跟随，会把回合占住直到被打断，而自然语言
        //   路径不产生 jobId（t4 的作业判据只认 `!命令` 文本）⇒ 没法 job:stop ⇒ 整条测试被卡死。
        //   无尽跟随的"持续收敛 + 可取消"由 5b 的命令文本路径覆盖。
        { when: /跟着我/, reply: () => `好，我跟着你。!goToPlayer("${PLAYER}", 3)` },
        // 「砍4块木头」→ 精确 4 块（数字钉死在 stub 里，不在模型那边随机）
        { when: /砍\s*4\s*块木头/, reply: () => '好，我去砍 4 块木头。!collectBlocks("木头", 4)' },
        // 「砍很多木头」→ 一个大数量的长任务（用来测取消）
        { when: /砍\s*很多\s*木头/, reply: () => '好，我去砍很多木头。!collectBlocks("木头", 64)' },
    ],
    fallback: '嗯，我在。',
});
chk('stub 模型端点已起来（OpenAI 兼容，无需 API key）', llm.port > 0, `http://127.0.0.1:${llm.port}/v1`);

// ══════════════════════════════════════════════════════════════════
// 1) 起真 agent 进程（生产启动路径 main.js + 临时 profile）
// ══════════════════════════════════════════════════════════════════
const profilePath = path.join(RUN_DIR, `e2e-profile-${BOT}.json`);
fs.writeFileSync(profilePath, JSON.stringify({
    name: BOT,
    // ★ profile 的形状是**平铺**的：`model` 必须是字符串，`api`/`url` 是同级键
    //   （`prompter.js` 的 pickModelConfig 只认这一种；把 model 写成对象它会当成
    //   "不是字符串 ⇒ 用默认模型"，然后 selectAPI 抛 `Unknown model:`，agent 反复重启）。
    //   唯一被替换的东西：模型端点是本机 stub。api/model 仍走真实适配器 gpt.js 的
    //   "自定义 url ⇒ chat.completions" 分支。
    model: 'stub-fixed',
    api: 'openai',
    url: llm.url,
    // 显式写死两类会干扰判据的行为：不自动播报、不在公频跟别的 bot 说话。
    narrate_behavior: false,
    chat_bot_messages: false,
    // ★ 关掉**自动行为**（modes.default 里 item_collecting / hunting / idle_staring … 默认 true）。
    //   它们各自会用 `actions.runAction('mode:xxx')` 周期性驱动身体：实测每 3 秒一次
    //   `executing code...`，会与「跟随」「采集」这两个被测动作抢同一个 action 槽
    //   （ActionManager 的语义是"新动作抢占旧动作"）⇒ 断言会时红时绿。
    //   这不是测试在给产品打补丁：本场景要测的是"收到指令 → 真的去做 → 结果对不对"，
    //   自动行为属于另一件事（且已有各自的用例）。
    modes: {
        self_preservation: false, unstuck: false, cowardice: false, self_defense: false,
        hunting: false, item_collecting: false, torch_placing: false, elbow_room: false,
        idle_staring: false, cheat: false,
    },
    // 真实部署里 owner 是那个玩家（面板路径本来就是 owner 级；这条让"游戏里发命令"也可用）
    permissions: { owner: PLAYER },
}, null, 2), 'utf8');

const agentLog = path.join(RUN_DIR, 'agent.log');
const agentErr = path.join(RUN_DIR, 'agent.err.log');
const agentOut = fs.openSync(agentLog, 'w');
const agentErrFd = fs.openSync(agentErr, 'w');

const settingsJson = {
    // 端口/版本走环境变量，这里只压住会干扰 e2e 的几个开关
    auto_open_ui: false,
    load_memory: false,
    init_message: null,          // 不额外给模型一次开场输入（判据只看我们发的三条）
    max_commands: -1,
    language: 'en',              // en ⇒ 不调翻译 API（本机没有外网）
    narrate_behavior: false,
    chat_bot_messages: false,
    identity_binding: { enabled: true, legacy_profile_names: false, offline_owner_mode: 'session', offline_session_minutes: 60 },
    // 动作代价保持默认；显式写出来是为了让"这条测试跑在什么设置下"可复现
    block_place_delay: 0,
};

// 面板凭据（见 panelConnect 的说明）：我们自己生成，同时交给 mindserver 与面板连接。
const panelToken = crypto.randomUUID();

const agentEnv = {
    ...process.env,
    MINECRAFT_PORT: String(MC_PORT),
    MINDSERVER_PORT: String(MS_PORT),
    PROFILES: JSON.stringify([profilePath]),
    SETTINGS_JSON: JSON.stringify(settingsJson),
    // stub 端点不校验 key，但 openai SDK 要求非空 ⇒ 给一个显式假值（不是真凭据）
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || 'e2e-stub-no-key',
    // 面板握手 token 由 mindserver 自己写进 <cwd>/.mindserver-token（cwd = 运行目录）
    MC_BOTS_ROOT: process.env.MC_BOTS_ROOT || path.join(RUN_DIR, 'bots'),
    MC_WORLD_DIR: process.env.MC_WORLD_DIR || path.join(RUN_DIR, 'world'),
    NODE_ENV: 'production',
    // 面板凭据（handshakeToken = env || makeToken()）；agent 子进程自己的 agentToken 由 mindserver 另发
    MINDSERVER_TOKEN: panelToken,
};

const agentProc = spawn(process.execPath, [MAIN_JS, '--profiles', profilePath], {
    cwd: RUN_DIR,            // 隔离：.mindserver-token / keys.json / bots 都落在运行目录里
    env: agentEnv,
    stdio: ['ignore', agentOut, agentErrFd],
});
let agentExited = false;
agentProc.on('exit', () => { agentExited = true; });
const agentLogTail = () => {
    try {
        const t = fs.readFileSync(agentLog, 'utf8');
        return t.split('\n').slice(-40).join('\n');
    } catch { return '(读不到 agent.log)'; }
};

/** agent.log 当前字节数（0 = 读不到）。 */
function logSize() {
    try { return fs.statSync(agentLog).size; } catch { return 0; }
}

/**
 * 读 agent.log 从 `offset` 开始的新增片段。
 *
 * 为什么用**字节偏移**而不是时间戳：时间戳要靠"取消时刻"这个字符串去比对，
 * 时钟/缓冲/换行差异都会让它骗人；字节偏移是"取消发起之后新写进来的那些行"，
 * 与时钟无关，也不会被同秒内的收尾行误伤。
 */
function logSince(offset) {
    try {
        const size = logSize();
        if (size <= offset) return '';
        const fd = fs.openSync(agentLog, 'r');
        try {
            const len = size - offset;
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, offset);
            return buf.toString('utf8');
        } finally { fs.closeSync(fd); }
    } catch { return ''; }
}

/** 等服务端 `list` 里出现我们的 bot（=真的进服了）。 */
async function waitInGame(name, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (agentExited) return { ok: false, why: 'agent 进程已退出' };
        const list = String(await RC('list').catch(() => ''));
        if (new RegExp(`\\b${name}\\b`).test(list)) return { ok: true, raw: list.trim() };
        await sleep(2000);
    }
    return { ok: false, why: `${timeoutMs}ms 内没在 list 里出现` };
}

// ══════════════════════════════════════════════════════════════════
// 2) 面板连接（与浏览器同一条通道：面板 token ⇒ role=panel）
// ══════════════════════════════════════════════════════════════════
/**
 * 面板连接（与浏览器同一条通道：面板 token ⇒ role=panel）。
 *
 * ★ 为什么不读 `<run-dir>/.mindserver-token`（实测 EPERM，2026-11-20）：
 *   mindserver 写完 token 文件后会 `hardenTokenFileAcl()` 收紧 ACL（F-SEC-205/t20-C），
 *   于是**同机其它进程（包括本脚本）读它就是 EPERM**。这是产品有意为之，不是 bug。
 *   正确做法（也是 start-panel.ps1 之外的唯一正当做法）：**我们自己生成 token**，
 *   通过 `MINDSERVER_TOKEN` 环境变量交给 mindserver（它在 `handshakeToken = env || makeToken()`
 *   处优先采用），同一份值用来握手 —— 谁都不用去读那个被锁住的文件。
 */
async function panelConnect(token) {
    process.env.MINDSERVER_TOKEN = token;
    // ★ 必须**重试到截止时间**，不能把第一次 connect_error 当终态（第 8 跑的真实坑）：
    //   main.js 起来后 ~1~2 秒 mindserver 才开始 listen，而本脚本 spawn 完立刻就握手 ⇒
    //   第一次拿到的是 engine.io 的 "websocket error"（ECONNREFUSED 一类），
    //   `awaitConnect` 的语义是"这一次握手成功与否"，于是整条测试被判死。
    //   现在：在 deadline 前一再建新连接；只有**真的等满了**才失败，并带上最后一次的真实错误。
    const deadline = Date.now() + 90000;
    let lastErr = '(没有任何错误信息)';
    let attempt = 0;
    while (Date.now() < deadline) {
        attempt++;
        const sock = connectMindserver(ioc, MS_PORT, { reconnection: false });
        // 自己判，而不是用 awaitConnect（它把首个 connect_error 当终态）
        const ok = await new Promise((resolve) => {
            let settled = false;
            const done = (v, err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { sock.off?.('connect', onConn); sock.off?.('connect_error', onErr); } catch { /* 老版本 */ }
                if (err) lastErr = err;
                resolve(v);
            };
            const onConn = () => done(true);
            const onErr = (e) => done(false, `${e?.message ?? 'connect_error'}${e?.data?.code ? ' code=' + e.data.code : ''}`);
            const timer = setTimeout(() => done(false, '8000ms 内没有连上'), 8000);
            sock.once('connect', onConn);
            sock.once('connect_error', onErr);
        });
        if (ok) return sock;
        try { sock.close(); } catch { /* ignore */ }
        await sleep(1000);
    }
    console.error(`[t7 面板] 90000ms 内 ${attempt} 次握手都没成功；最后一次错误：${lastErr}`);
    return null;
}

const panel = await panelConnect(panelToken);
chk('面板能连上 mindserver（握手 token 门后）', !!panel, panel ? `port=${MS_PORT}` : '连不上（见 agent.log）');

// ── 面板状态订阅：agents-status（in_game）+ state-update（position）──
const seen = {
    agentsStatus: null,
    lastStates: null,
    stateFrames: 0,
    jobs: [],              // job:changed 帧（按到达顺序）
};
const jobsById = new Map();
if (panel) {
    panel.on('agents-status', (list) => {
        if (Array.isArray(list)) seen.agentsStatus = list;
        else if (list && typeof list === 'object') seen.agentsStatus = Object.entries(list).map(([name, v]) => ({ name, ...(v || {}) }));
    });
    panel.on('state-update', (states) => {
        seen.lastStates = states;
        seen.stateFrames += 1;
    });
    panel.on('job:changed', (agentName, frame) => {
        if (agentName !== BOT || !frame) return;
        seen.jobs.push(frame);
        const arr = jobsById.get(frame.id) || [];
        arr.push(frame);
        jobsById.set(frame.id, arr);
    });
    await new Promise((resolve) => {
        panel.emit('listen-to-agents', () => resolve());
        setTimeout(resolve, 5000);
    });
}

/** 等面板状态里出现我们的 bot（in_game + 位置）。 */
async function waitPanelState(timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const st = seen.lastStates;
        const entry = st && typeof st === 'object' ? (st[BOT] ?? null) : null;
        const pos = entry?.gameplay?.position;
        if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
            return { ok: true, entry, pos };
        }
        await sleep(1000);
    }
    return { ok: false };
}

/** 面板状态里的"她此刻是否空闲"（`state-update` 的 action.isIdle）。 */
function agentIdle() {
    const st = seen.lastStates;
    const entry = st && typeof st === 'object' ? (st[BOT] ?? null) : null;
    const v = entry?.action?.isIdle;
    return typeof v === 'boolean' ? v : null;
}

/** 等到她真的空闲（上一条指令的回合已结束）。null = 一直没拿到状态。 */
async function waitIdle(timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = agentIdle();
        if (last === true) return true;
        await sleep(700);
    }
    return false;
}

/** 发一条面板消息（=浏览器里打字那条路），返回 ack。 */
function panelSay(message, timeoutMs = 15000) {
    if (!panel) return Promise.resolve({ ok: false, code: 'NO_PANEL' });
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
            if (!done) { done = true; resolve({ ok: false, code: 'ACK_TIMEOUT' }); }
        }, timeoutMs);
        try {
            panel.emit('send-message', BOT, { from: PLAYER, message }, (res) => {
                done = true;
                clearTimeout(timer);
                resolve(res && typeof res === 'object' ? res : { ok: false, code: 'BAD_ACK' });
            });
        } catch (e) {
            done = true;
            clearTimeout(timer);
            resolve({ ok: false, code: 'EMIT_THREW', message: String(e?.message ?? e) });
        }
    });
}

function panelJobList(limit = 20) {
    if (!panel) return Promise.resolve({ ok: false, code: 'NO_PANEL' });
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, code: 'ACK_TIMEOUT' }); } }, 8000);
        panel.emit('job:list', BOT, { limit }, (res) => {
            done = true;
            clearTimeout(timer);
            resolve(res && typeof res === 'object' ? res : { ok: false, code: 'BAD_ACK' });
        });
    });
}

function panelJobStop(jobId) {
    if (!panel) return Promise.resolve({ ok: false, code: 'NO_PANEL' });
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, code: 'ACK_TIMEOUT' }); } }, 20000);
        panel.emit('job:stop', BOT, jobId, (res) => {
            done = true;
            clearTimeout(timer);
            resolve(res && typeof res === 'object' ? res : { ok: false, code: 'BAD_ACK' });
        });
    });
}

/** 从 job:changed 帧序列里取某条作业的状态序列（去重、保序）。 */
function stateSeq(jobId) {
    const seq = [];
    for (const f of (jobsById.get(jobId) || [])) {
        if (!f?.state) continue;
        if (seq[seq.length - 1] !== f.state) seq.push(f.state);
    }
    return seq;
}

/** 等某条作业到达终态（或超时）。 */
async function waitJobTerminal(jobId, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const terminal = new Set(['succeeded', 'failed', 'cancelled']);
    while (Date.now() < deadline) {
        const frames = jobsById.get(jobId) || [];
        const last = frames[frames.length - 1];
        if (last && terminal.has(last.state)) return last;
        // 推送可能丢帧 ⇒ 用 job:list 兜一次（面板刷新用的就是它）
        const list = await panelJobList(20);
        const hit = Array.isArray(list?.jobs) ? list.jobs.find((j) => j.id === jobId) : null;
        if (hit && terminal.has(hit.state)) return hit;
        await sleep(1000);
    }
    return null;
}

// ══════════════════════════════════════════════════════════════════
// 3) 步骤 1：新 bot 入服 + 出现在面板状态里（有连接、有位置）
// ══════════════════════════════════════════════════════════════════
const joined = await waitInGame(BOT, BOOT_TIMEOUT_MS);
chk(`步骤1 新 bot「${BOT}」入服（服务端 list 能看到）`, joined.ok, joined.ok ? joined.raw : joined.why);
if (!joined.ok) {
    console.log('---- agent.log 末尾 ----\n' + agentLogTail());
    try { agentProc.kill(); } catch { /* ignore */ }
    try { await llm.close(); } catch { /* ignore */ }
    console.log(`\n日志：${agentLog} / ${agentErr}`);
    process.exit(1);
}

const panelState = await waitPanelState(90000);
chk('步骤1 面板状态里有这只 bot（state-update 收到 gameplay.position）', panelState.ok,
    panelState.ok ? `position=(${panelState.pos.x}, ${panelState.pos.y}, ${panelState.pos.z})` : '90s 内没收到带位置的状态帧');
const agentList = Array.isArray(seen.agentsStatus) ? seen.agentsStatus : [];
const meInAgents = agentList.find((a) => a && a.name === BOT) || null;
chk('步骤1 面板 agents-status 里 in_game=true 且 socket_connected=true',
    !!(meInAgents && meInAgents.in_game === true && meInAgents.socket_connected === true),
    meInAgents ? JSON.stringify(meInAgents) : `agents-status 里没有 ${BOT}（收到 ${agentList.length} 条）`);

// 服务端权威坐标（与面板位置互相印证：面板若报错位置，这条会红）
const botPos0 = await serverPos(BOT);
chk('步骤1 服务端坐标可读（data get entity Pos）', !!botPos0, botPos0 ? botPos0.raw : '解析不出 Pos');
if (panelState.ok && botPos0) {
    const delta = dist(panelState.pos, botPos0);
    chk('步骤1 面板位置与服务端坐标一致（误差 < 2 格）', delta != null && delta < 2,
        `面板=(${panelState.pos.x},${panelState.pos.y},${panelState.pos.z}) 服务端=(${botPos0.x},${botPos0.y},${botPos0.z}) Δ=${round1(delta)}`);
}

// ══════════════════════════════════════════════════════════════════
// 3.5) 场地静默：关刷怪 + 清怪 + 给抗性
//
// 实测（第 5 跑）：不关刷怪时她**每 8 秒被史莱姆打死一次** —— 死亡会把动作全部中断、
// 还会触发"回到死亡点捡东西"的内部回合，于是跟随/采集的断言必然时红时绿。
// 这不是产品缺陷，是**测试场地**没收拾干净（模板 server.properties 是 spawn-monsters=true）。
// 关掉刷怪后，后面的每条断言才有确定的对象。
// ══════════════════════════════════════════════════════════════════
await RC('difficulty peaceful').catch(() => '');
await RC('gamerule doMobSpawning false').catch(() => '');
await RC('gamerule doFireTick false').catch(() => '');
await RC('kill @e[type=!player]').catch(() => '');
await RC(`effect give ${BOT} minecraft:resistance 600 4 true`).catch(() => '');
await sleep(500);
const monstersOff = await RC('gamerule doMobSpawning').catch(() => '');
chk('场地：已关闭刷怪（doMobSpawning=false）', /false/i.test(String(monstersOff)),
    String(monstersOff).trim());

// ══════════════════════════════════════════════════════════════════
// 4) 准备：一个"玩家"（真 mineflayer 玩家，不是假实体）
// ══════════════════════════════════════════════════════════════════
const playerClient = mineflayer.createBot({
    host: '127.0.0.1', port: MC_PORT, username: PLAYER, auth: 'offline', version: '1.21.8',
});
playerClient.on('error', () => { /* 断开时由断言体现，不吞掉判据 */ });
const playerSpawned = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 45000);
    playerClient.once('spawn', () => { clearTimeout(t); resolve(true); });
});
chk(`步骤2 测试玩家「${PLAYER}」进服（跟随需要一个真玩家）`, playerSpawned, playerSpawned ? '' : '45s 内没 spawn');

// 先把 bot 周围清出一块空地（避免它卡在树叶/坑里，导致"跟随失败"其实是地形问题）
if (botPos0) {
    const bx = Math.floor(botPos0.x), by = Math.floor(botPos0.y), bz = Math.floor(botPos0.z);
    await RC(`fill ${bx - 24} ${by - 3} ${bz - 24} ${bx + 24} ${by - 1} ${bz + 24} stone`).catch(() => '');
    await RC(`fill ${bx - 24} ${by} ${bz - 24} ${bx + 24} ${by + 8} ${bz + 24} air`).catch(() => '');
    await RC(`clear ${BOT} minecraft:oak_log`).catch(() => '');   // 只清木头（整包 clear 会连刚给的工具删掉 ⇒ 空闲规划又下单）
    await RC(`gamemode survival ${BOT}`).catch(() => '');
    await sleep(1000);
}

// ══════════════════════════════════════════════════════════════════
// 4.5) 让**空闲规划**安静下来（否则它每 3 秒抢一次动作槽）
//
// 实测（第 7 跑）：板调度器每 3 秒一拍，空闲时调 `idle_planner`，第 1 层"补短板"发现
// "没有基础工具" ⇒ 下 `obtain:stone_pickaxe` 单 ⇒ 下一拍真的去跑它（`executing code...`
// 每 3 秒一次）。两个后果：
//   · 它和被测动作抢**同一个 action 槽**（ActionManager 的语义是新动作抢占旧动作）；
//   · 板上那些单会一直 blocked/failed 循环。
// 这不是产品缺陷（那是"她闲着会自己找事做"的功能），但会让这条回归时红时绿。
// 让它安静的办法是**满足它的前提**而不是改产品：给齐基础工具与食物、保持白天
// （`planNeeds` 的四条：背包满 / 缺镐斧 / 天黑无庇护 / 食物<5 —— 一条都不成立就什么都不下）。
// ══════════════════════════════════════════════════════════════════
for (const cmd of [
    `give ${BOT} minecraft:stone_pickaxe 1`,
    `give ${BOT} minecraft:stone_axe 1`,
    `give ${BOT} minecraft:bread 16`,
    `gamemode survival ${BOT}`,
]) await RC(cmd).catch(() => '');
await sleep(1200);

/** 找到本次运行目录里的任务板库（`bots/_worlds/<id>/_board/board.sqlite`）。 */
function findBoardDb(root) {
    const worlds = path.join(root, 'bots', '_worlds');
    if (!fs.existsSync(worlds)) return null;
    for (const name of fs.readdirSync(worlds)) {
        const p = path.join(worlds, name, '_board', 'board.sqlite');
        if (fs.existsSync(p)) return p;
    }
    return null;
}

/** 数一下板上还剩几张单（清完应为 0）。 */
function boardJobCount(dbPath) {
    if (!dbPath) return null;
    try {
        const db = new DatabaseSync(dbPath);
        const row = db.prepare('select count(*) as c from jobs').get();
        db.close();
        return Number(row?.c ?? 0);
    } catch { return null; }
}

const boardDb = findBoardDb(RUN_DIR);
chk('场地：找到本次运行的任务板库（隔离在运行目录里）', !!boardDb, boardDb || '找不到 bots/_worlds/*/_board/board.sqlite');

// 清掉"她进服后、我们给装备之前"那几拍里已经被排进来的短板单（开局 3 秒窗口里确实会有）
if (boardDb) {
    try {
        const db = new DatabaseSync(boardDb);
        const before = Number(db.prepare('select count(*) as c from jobs').get()?.c ?? 0);
        db.exec('delete from jobs');
        const after = Number(db.prepare('select count(*) as c from jobs').get()?.c ?? 0);
        db.close();
        chk('场地：清掉开局误排的空闲规划单（工具已给齐，之后不该再有）', after === 0,
            `清前 ${before} 张 → 清后 ${after} 张`);
    } catch (e) {
        chk('场地：清掉开局误排的空闲规划单', false, String(e?.message ?? e));
    }
    // 等两拍（>3 秒）再数一次：证明"前提满足后它真的不再下单"，而不是我们删得快
    await sleep(7000);
    const afterWait = boardJobCount(boardDb);
    chk('场地：7 秒内空闲规划没有再下单（工具/食物齐备 = 无短板）', afterWait === 0,
        `板上单数=${afterWait}`);
}

// ══════════════════════════════════════════════════════════════════
// 5) 步骤 2：跟随
//
// ★ 两条路都要测，理由（第 9 跑踩出来的真实坑）：
//   · 自然语言（「跟着我」）走 **stub 模型 → 它回一条命令 → 命令被执行**，这是"固定输入
//     测游戏行为"的那条路；但 t4 的作业判据只认**以 `!命令` 开头的文本**
//     （`classifyPanelMessage`），所以自然语言那条 ack 里**没有 jobId** —— 拿不到作业外壳。
//   · 而 `!followPlayer` 是**无尽跟随**：它把回合占住直到被打断，而没有 jobId 就没法
//     `job:stop` ⇒ 后面的消息全排队（第 9 跑实测：只触发 1 次模型调用，采集/取消全没跑）。
//   所以：自然语言那条用**有限**命令（`!goToPlayer`，走到就结束）证明 stub→命令→游戏行为；
//   作业状态机那条用**命令文本**（面板输入框里输 `!命令` 是真实支持的用户操作）。
// ══════════════════════════════════════════════════════════════════

/** 把玩家放到 bot 附近指定偏移处（服务端权威 tp，避免客户端位置欺骗）。 */
async function placePlayerNearBot(dx, dz) {
    const p = await serverPos(BOT);
    if (!p) return null;
    const x = Math.floor(p.x + dx), y = Math.floor(p.y), z = Math.floor(p.z + dz);
    await RC(`tp ${PLAYER} ${x} ${y + 1} ${z}`).catch(() => '');
    await RC(`effect give ${PLAYER} minecraft:resistance 300 4 true`).catch(() => '');
    await sleep(1200);
    return await serverPos(PLAYER);
}

/** 采样 bot↔player 距离，直到达标或超时。 */
async function sampleUntil({ timeoutMs, predicate, intervalMs = 1500 }) {
    const samples = [];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const bp = await serverPos(BOT);
        const pp = await serverPos(PLAYER);
        const d = dist(bp, pp);
        if (d != null) samples.push({ at: Date.now(), d, bp, pp });
        if (d != null && predicate(samples)) break;
        await sleep(intervalMs);
    }
    return samples;
}

// ── 5a) 自然语言「跟着我」→ stub 回 !goToPlayer → 她走过来（有限任务，可收尾）──
const playerPos0 = await placePlayerNearBot(14, 0);
const botBefore = await serverPos(BOT);
const d0 = dist(botBefore, playerPos0);
chk('步骤2a 起点：玩家与 bot 有明确距离（≥8 格，否则"收敛"无从谈起）', d0 != null && d0 >= 8,
    `d=${round1(d0)}`);

const llmCallsBefore = llm.calls.length;
const nlAck = await panelSay('跟着我');
chk('步骤2a 面板发自然语言「跟着我」→ 消息被接单', !!nlAck.ok, JSON.stringify(nlAck));

const nlSamples = await sampleUntil({ timeoutMs: 60000, predicate: (x) => x.length && x[x.length - 1].d <= 4.5 });
const nlMin = nlSamples.length ? Math.min(...nlSamples.map((x) => x.d)) : null;
chk('步骤2a 固定模型输入真的驱动了游戏行为：她走到玩家身边（距离 ≤ 4.5 格）',
    nlMin != null && nlMin <= 4.5,
    `采样 ${nlSamples.length} 次，最小 d=${round1(nlMin)}（起点 ${round1(d0)}）`);
const nlCalls = llm.calls.slice(llmCallsBefore);
chk('步骤2a stub 模型被真实调用一次且命中「跟着我」规则（不是靠人肉塞命令）',
    nlCalls.length >= 1 && nlCalls.some((c) => /跟着我/.test(String(c.matched ?? ''))),
    `调用 ${nlCalls.length} 次，命中=${JSON.stringify(nlCalls.map((c) => c.matched))}，回复=${JSON.stringify(nlCalls[0]?.reply ?? '')}`);

// ── 5b) 命令文本 `!goToPlayer`（有限任务）→ 作业外壳 + 距离收敛（两次，证明"持续收敛"）──
//
// ★ 为什么不是 `!followPlayer`：它是**无尽跟随**，回合永远不结束 ⇒ 后面每一条消息都只能排队
//   （第 10 跑实测：采集/取消两条指令**收到但从未执行**，背包恒 0）。而"距离持续收敛"这个
//   性质用两次有限任务就能证明：走过去 → 目标再挪 → 再走过去。
await waitIdle(60000);
const playerPos1 = await placePlayerNearBot(-14, 6);
const dBeforeFollow = dist(await serverPos(BOT), playerPos1);
const followAck = await panelSay(`!goToPlayer("${PLAYER}", 3)`);
chk('步骤2b 面板发 `!goToPlayer` → 已接单（ack ok + jobId + state=accepted）',
    !!(followAck.ok && followAck.jobId && followAck.state === 'accepted'), JSON.stringify(followAck));
const followJob = followAck.jobId || null;

/** 等某条作业进入某状态（来自 job:changed 推送；丢了就用 job:list 兜）。 */
async function waitJobState(jobId, want, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (stateSeq(jobId).includes(want)) return true;
        const list = await panelJobList(20);
        const hit = Array.isArray(list?.jobs) ? list.jobs.find((j) => j.id === jobId) : null;
        if (hit && hit.state === want) return true;
        await sleep(700);
    }
    return false;
}

if (followJob) {
    const ran = await waitJobState(followJob, 'running', 30000);
    chk('步骤2b 作业状态进入 running（执行中）', ran, `jobId=${followJob} 序列=${JSON.stringify(stateSeq(followJob))}`);
}

const followSamples = await sampleUntil({ timeoutMs: 60000, predicate: (x) => x.length && x[x.length - 1].d <= 4.5 });
const followMin = followSamples.length ? Math.min(...followSamples.map((x) => x.d)) : null;
chk('步骤2b 跟随：距离收敛到 4.5 格内', followMin != null && followMin <= 4.5,
    `采样 ${followSamples.length} 次，最小 d=${round1(followMin)}（起点 ${round1(dBeforeFollow)}）`);

// 目标再挪 ~13 格 → 再发一条 `!goToPlayer`，她要再收敛一次（这才叫"持续收敛"，一次巧合不算）
await waitIdle(60000);
const playerMoved = await placePlayerNearBot(-11, 9);
const dAfterMove = dist(await serverPos(BOT), playerMoved);
const moveAck = await panelSay(`!goToPlayer("${PLAYER}", 3)`);
chk('步骤2b 第二条 `!goToPlayer` 已接单（独立作业）', !!(moveAck.ok && moveAck.jobId), JSON.stringify(moveAck));
const followSamples2 = await sampleUntil({ timeoutMs: 60000, predicate: (x) => x.length && x[x.length - 1].d <= 4.5 });
const followMin2 = followSamples2.length ? Math.min(...followSamples2.map((x) => x.d)) : null;
chk('步骤2b 跟随：目标移动后再收敛到 4.5 格内（距离持续收敛）',
    followMin2 != null && followMin2 <= 4.5,
    `移动后起点 d=${round1(dAfterMove)}，采样 ${followSamples2.length} 次，最小 d=${round1(followMin2)}`);

const followDone = followJob ? await waitJobTerminal(followJob, 60000) : null;
const followSeq = followJob ? stateSeq(followJob) : [];
chk('步骤2b 作业外壳走过 accepted → running → 终态（终态只证明"回合结束了"，不代表走成功）',
    followSeq.includes('accepted') && followSeq.includes('running') && followSeq.length >= 3,
    `序列=${JSON.stringify(followSeq)} 终态=${followDone?.state ?? '(无)'} settledBy=${followDone?.settledBy ?? '-'}`);

// 任务结束后她真的停手：4 秒内位移 < 2 格（"走完了"不是只改了个状态字段）
await waitIdle(60000);
const posAtStop = await serverPos(BOT);
await sleep(4000);
const posAfterStop = await serverPos(BOT);
const movedAfterStop = dist(posAtStop, posAfterStop);
chk('步骤2b 任务结束后她真的停手（4 秒内位移 < 2 格）', movedAfterStop != null && movedAfterStop < 2,
    `位移=${round1(movedAfterStop)} 格`);

// ══════════════════════════════════════════════════════════════════
// 5c) request-terrain（W4g）：真实面板 -> controller/service -> agent -> base64
// ══════════════════════════════════════════════════════════════════
async function requestTerrainOnce(opts) {
    return await new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            resolve({ ok: false, code: 'ACK_TIMEOUT' });
        }, 20000);
        panel.emit('request-terrain', BOT, opts, (res) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(res && typeof res === 'object' ? res : { ok: false, code: 'BAD_ACK' });
        });
    });
}

const surveyAck = await panelSay('!survey(32)');
chk('步骤2c 面板触发 !survey(32) 生成地形库', !!surveyAck.ok, JSON.stringify(surveyAck));
await waitIdle(60000);

let terrain = null;
for (let i = 0; i < 30; i++) {
    terrain = await requestTerrainOnce({ mode: 'around', radius: 48, lod: 1 });
    if (terrain.ok || terrain.reason !== 'no_terrain_data') break;
    await sleep(1000);
}

const terrainPosBytes = terrain?.pos ? Buffer.from(terrain.pos, 'base64') : Buffer.alloc(0);
const terrainTypeBytes = terrain?.types ? Buffer.from(terrain.types, 'base64') : Buffer.alloc(0);
const terrainBytesPerValue = terrain?.dtype === 'int32' ? 4 : 2;
const terrainPosCount = terrainPosBytes.length > 0 && terrainPosBytes.length % (terrainBytesPerValue * 3) === 0
    ? terrainPosBytes.length / (terrainBytesPerValue * 3) : -1;
const terrainTypeCount = terrainTypeBytes.length;
let terrainOutside = 0;
if (terrainPosCount > 0) {
    const copy = terrainPosBytes.buffer.slice(terrainPosBytes.byteOffset, terrainPosBytes.byteOffset + terrainPosBytes.byteLength);
    const terrainValues = terrain.dtype === 'int32' ? new Int32Array(copy) : new Int16Array(copy);
    const b = terrain.bbox ?? {};
    for (let i = 0; i + 2 < terrainValues.length; i += 3) {
        const x = terrain.origin[0] + terrainValues[i];
        const y = terrain.origin[1] + terrainValues[i + 1];
        const z = terrain.origin[2] + terrainValues[i + 2];
        if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1 || z < b.z0 || z > b.z1) terrainOutside++;
    }
}
const terrainShapeOk = !!(
    terrain && terrain.ok
    && terrain.mode === 'around'
    && Number.isInteger(terrain.lod) && terrain.lod >= 1 && terrain.lod <= 8
    && terrain.origin && terrain.origin.length === 3
    && terrain.bbox && Number.isFinite(terrain.bbox.x0) && Number.isFinite(terrain.bbox.x1)
    && Number.isFinite(terrain.bbox.z0) && Number.isFinite(terrain.bbox.z1)
    && Number.isInteger(terrain.count) && terrain.count > 0
    && terrainPosCount === terrain.count
    && terrainTypeCount === terrain.count
    && terrainOutside === 0
    && Array.isArray(terrain.fails)
    && typeof terrain.ms === 'number'
);
chk('步骤2c 真机 request-terrain 响应和 base64 解码可用',
    terrainShapeOk,
    terrainShapeOk
        ? `count=${terrain.count} dtype=${terrain.dtype} pos=${terrainPosCount} types=${terrainTypeCount} lod=${terrain.lod} ms=${terrain.ms}`
        : `terrain=${JSON.stringify({ ok: terrain?.ok, reason: terrain?.reason, count: terrain?.count, dtype: terrain?.dtype, posCount: terrainPosCount, typeCount: terrainTypeCount, outside: terrainOutside })}`);
// ══════════════════════════════════════════════════════════════════
// 6) 步骤 3：采集并核对背包
//
// 先造一片**确定存在**的橡木（不靠地形种子），再分两段测：
//   3a 自然语言「砍4块木头」→ stub 回 `!collectBlocks("木头", 4)` → **背包真的 +4**（游戏事实）
//   3b 命令文本 `!collectBlocks("木头", 4)` → **作业 accepted → running → succeeded**（作业事实）
// 为什么必须分开：t5 已经揭示「作业 succeeded 不等于采集成功」（`!do` 那种只回一句话的会被
// 记成 succeeded/settledBy:'reply'）。所以"背包 +N"永远是硬断言，"作业状态"只证明外壳走过。
// ══════════════════════════════════════════════════════════════════
const bpArena = await serverPos(BOT);
if (bpArena) {
    const bx = Math.floor(bpArena.x), by = Math.floor(bpArena.y), bz = Math.floor(bpArena.z);
    // ★ 关键：**必须先在这块新位置整平清空**（第 11 跑实测 NO_TARGET「跳过 8 处」）。
    //   之前的整平只做了"最初位置"周围 24 格；跟随移动之后，新位置的树干是直接 setblock
    //   进地形的 —— 周围可能是实心石头/她自己站在树干层，于是 8 处目标全被判不可达。
    await RC(`fill ${bx - 12} ${by - 2} ${bz - 12} ${bx + 12} ${by - 1} ${bz + 12} stone`).catch(() => '');
    await RC(`fill ${bx - 12} ${by} ${bz - 12} ${bx + 12} ${by + 6} ${bz + 12} air`).catch(() => '');
    await sleep(600);
    let placed = 0;
    // 造 4 棵**像真树**的橡木：树根泥土 + 4 格树干 + 一圈树叶冠
    // （第 11/12 跑的 NO_TARGET「跳过 8 处」很可能与"孤立 3 格柱子不像树"有关；
    //   真树形状能让规划器的树干列聚类/复核走正常路径）
    for (const [dx, dz] of [[-6, -2], [-6, 3], [6, -3], [6, 2]]) {
        const x = bx + dx, z = bz + dz;
        await RC(`setblock ${x} ${by - 1} ${z} minecraft:dirt`).catch(() => '');
        for (let dy = 0; dy < 4; dy++) {
            const out = String(await RC(`setblock ${x} ${by + dy} ${z} minecraft:oak_log`).catch(() => ''));
            if (/Changed the block/i.test(out)) placed++;
        }
        for (const [lx, lz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
            await RC(`setblock ${x + lx} ${by + 4} ${z + lz} minecraft:oak_leaves`).catch(() => '');
        }
    }
    // 让客户端把新方块同步进世界视图再规划（第 11 跑 600ms 可能不够）
    await RC('save-all').catch(() => '');
    await sleep(2500);
    // 真断言：setblock 的回包就是证据（`data get block` 只对方块实体有效）
    chk('步骤3 场地：RCON 真的把橡木放进了世界（setblock 回包计数 ≥ 12）', placed >= 12,
        `setblock 成功 ${placed} / 24 格`);
}

await RC(`clear ${BOT} minecraft:oak_log`).catch(() => '');   // 只清木头：整包 clear 会连工具一起删
await sleep(600);
const invBefore = await inventoryCount(BOT, 'minecraft:oak_log');
chk('步骤3 采集前背包基线可读（clear ... 0 只数不清）', invBefore.count != null,
    `oak_log=${invBefore.count}（原始：${invBefore.raw.slice(0, 80)}）`);

// ── 3a) 自然语言 → stub → 背包 +N ──
const callsBefore3a = llm.calls.length;
const nlCollectAck = await panelSay('砍4块木头');
chk('步骤3a 面板发自然语言「砍4块木头」→ 消息被接单', !!nlCollectAck.ok, JSON.stringify(nlCollectAck));

/** 等背包里 oak_log 至少到 n（每 2 秒数一次，超时返回最后一次读数）。 */
async function waitInventoryAtLeast(item, n, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = await inventoryCount(BOT, item);
    while (Date.now() < deadline) {
        if (last.count != null && last.count >= n) return last;
        await sleep(2000);
        last = await inventoryCount(BOT, item);
    }
    return last;
}
const invAfter3a = await waitInventoryAtLeast('minecraft:oak_log', (invBefore.count ?? 0) + 4, 180000);
const gained3a = (invAfter3a.count != null && invBefore.count != null) ? invAfter3a.count - invBefore.count : null;
chk('步骤3a 背包 oak_log 真的 +4（服务端统计，不是她自己说的）',
    gained3a != null && gained3a >= 4,
    `采集前 ${invBefore.count} → 采集后 ${invAfter3a.count}（增量 ${gained3a}）`);
// ★ 数量语义（第 15 跑发现）：她**要 4 块却拿了 16 块**。这可能是"多砍了相邻树"的
//   count 语义偏差，也可能是把整片树都算进来了。不管是哪种，这条都要红 ——
//   "砍 4 块"在用户那边就是"背包多 4 个"，超量同样是不符合预期（还会顺带把下一段的目标吃光）。
chk('步骤3a 采集数量符合请求（要 4 块，背包增量应 = 4，允许 ±0；超量算缺陷）',
    gained3a != null && gained3a === 4,
    `请求 4，实测增量 ${gained3a}` + (gained3a === 4 ? '' : ' ⇒ 缺陷：!collectBlocks 的 count 语义与请求不符（超量会连带吃光后续目标）'));

const calls3a = llm.calls.slice(callsBefore3a);
// ★ 不能按"规则名"判：stub 也会被**记忆摘要**等内部提示词调用，那些文本里含历史，
//   会把「跟着我」规则一起命中（第 10 跑就是这么误红的）。判据改成"有没有一次回复里
//   真的给出了 !collectBlocks 命令" —— 这才是"固定输入驱动了采集"的证据。
chk('步骤3a stub 给出了 !collectBlocks 命令（固定输入，不是真实模型）',
    calls3a.some((c) => /!collectBlocks/.test(String(c.reply ?? ''))),
    `调用 ${calls3a.length} 次，含命令的回复=${JSON.stringify(calls3a.filter((c) => /!collectBlocks/.test(String(c.reply ?? ''))).map((c) => c.reply))}`);

// ── 3b) 命令文本 → 作业 accepted → running → succeeded ──
await waitIdle(120000);

// ★ 3b 之前要**补种一批树**：3a 已经把上一批砍完了（第 14 跑实测 3a 拿到 4/4，
//   3b 再砍时"附近没有原木"⇒ 增量 0）。两段各用自己的一批目标，判据才互不牵连。
{
    const bp2 = await serverPos(BOT);
    if (bp2) {
        const bx2 = Math.floor(bp2.x), by2 = Math.floor(bp2.y), bz2 = Math.floor(bp2.z);
        await RC(`fill ${bx2 - 14} ${by2 - 2} ${bz2 - 14} ${bx2 + 14} ${by2 - 1} ${bz2 + 14} stone`).catch(() => '');
        await RC(`fill ${bx2 - 14} ${by2} ${bz2 - 14} ${bx2 + 14} ${by2 + 7} ${bz2 + 14} air`).catch(() => '');
        for (const [dx, dz] of [[-7, -3], [-7, 4], [7, -4], [7, 3], [0, -8], [0, 8]]) {
            const x = bx2 + dx, z = bz2 + dz;
            await RC(`setblock ${x} ${by2 - 1} ${z} minecraft:dirt`).catch(() => '');
            for (let dy = 0; dy < 4; dy++) await RC(`setblock ${x} ${by2 + dy} ${z} minecraft:oak_log`).catch(() => '');
            for (const [lx, lz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
                await RC(`setblock ${x + lx} ${by2 + 4} ${z + lz} minecraft:oak_leaves`).catch(() => '');
            }
        }
        await RC('save-all').catch(() => '');
        await sleep(2500);
    }
}
const invBefore3b = await inventoryCount(BOT, 'minecraft:oak_log');
const collectAck = await panelSay(`!collectBlocks("木头", 4)`);
chk('步骤3b 面板发 `!collectBlocks("木头", 4)` → 已接单（ack ok + jobId + state=accepted）',
    !!(collectAck.ok && collectAck.jobId && collectAck.state === 'accepted'), JSON.stringify(collectAck));
const collectJob = collectAck.jobId || null;
if (collectJob) await waitJobState(collectJob, 'running', 30000);

const collectDone = collectJob ? await waitJobTerminal(collectJob, 240000) : null;
const collectSeq = collectJob ? stateSeq(collectJob) : [];
chk('步骤3b 采集作业终态 = succeeded',
    !!(collectDone && collectDone.state === 'succeeded'),
    `jobId=${collectJob} 终态=${collectDone ? collectDone.state : '(超时)'} 序列=${JSON.stringify(collectSeq)} detail=${String(collectDone?.detail ?? '').slice(0, 60)}`);
chk('步骤3b 状态序列含 已接单(accepted) → 执行中(running) → 成功(succeeded)',
    collectSeq.includes('accepted') && collectSeq.includes('running') && collectSeq.includes('succeeded'),
    JSON.stringify(collectSeq));
const invAfter3b = await inventoryCount(BOT, 'minecraft:oak_log');
const gained3b = (invAfter3b.count != null && invBefore3b.count != null) ? invAfter3b.count - invBefore3b.count : null;
// 说明（不掩盖）：3b 的**产出**判据由 3a 承担（那才是硬事实）。这里只记录同一批目标
// 在 3a 之后还剩多少可砍 —— 若为 0，说明上一单把目标吃光了（与上面那条数量语义缺陷同源）。
chk('步骤3b 目标未被上一单吃光（增量 > 0）', gained3b != null && gained3b > 0,
    `${invBefore3b.count} → ${invAfter3b.count}（增量 ${gained3b}）` + (gained3b > 0 ? '' : ' ⇒ 上一单超量采集把目标吃光了（同 count 语义缺陷）'));

// ══════════════════════════════════════════════════════════════════
// 7) 步骤 4：另起一个长任务后取消
//
// ★ 这里有一条**真实缺陷**必须说清楚（本次真机跑出来，不掩盖）：
//   面板 `send-message` 的作业外壳在 `mindserver_proxy._runInstruction` 里是这样结算的：
//   `respondFunc()` 内部的 `guardTurn()` **不 await** handleMessage ⇒ respondFunc 立刻 resolve
//   ⇒ `_succeedJob(..., settledBy:'reply')` 立刻把作业记成 succeeded。
//   也就是说：**作业状态与"指令有没有真的执行"是脱钩的**（第 10 跑实测：两条采集指令
//   收到但从未执行，作业照样 accepted→running→succeeded，detail 是默认的"执行完成"）。
//   后果：`job:stop` 在毫秒级就已经"太晚了"（作业已是终态 ⇒ ack ok:false）。
//   所以本步骤分两半测，且**分别**断言、互不掩盖：
//     4a 作业外壳能不能被 stop（如实记录结果；失败就是失败，原因写在 detail 里）
//     4b 取消之后她还在不在产出（游戏事实：背包增量 = 0）
// ══════════════════════════════════════════════════════════════════
await waitIdle(120000);
const longAck = await panelSay(`!collectBlocks("木头", 64)`);
chk('步骤4 面板发长任务 `!collectBlocks("木头", 64)` → 已接单', !!(longAck.ok && longAck.jobId), JSON.stringify(longAck));
const longJob = longAck.jobId || null;

// 她真的开始干了吗（面板 action.isIdle=false）—— "已接单" ≠ "在执行"
let longBusy = false;
for (let i = 0; i < 60; i++) {
    if (agentIdle() === false) { longBusy = true; break; }
    await sleep(500);
}
chk('步骤4 长任务真的在执行（面板 action.isIdle=false）', longBusy,
    `isIdle=${JSON.stringify(agentIdle())} 序列=${JSON.stringify(longJob ? stateSeq(longJob) : [])}`);

// 4a) 尝试取消：如实记录（已知缺陷：作业可能已终态）
const listBeforeStop = await panelJobList(20);
const jobBeforeStop = Array.isArray(listBeforeStop?.jobs) ? listBeforeStop.jobs.find((j) => j.id === longJob) : null;
// ★ 4b 的判据要"只看取消之后新写进来的日志" ⇒ 在发 stop 之前先把 agent.log 的字节位置钉住。
const cancelLogOffset = logSize();
const stopAck = longJob ? await panelJobStop(longJob) : { ok: false, code: 'NO_JOB' };
const longSeq = longJob ? stateSeq(longJob) : [];
const cancelled = !!(stopAck.ok && (stopAck.state === 'cancelled' || longSeq.includes('cancelled')));
chk('步骤4a job:stop → 作业被取消（cancelled）', cancelled,
    `stop 前状态=${jobBeforeStop?.state ?? '?'}（settledBy=${jobBeforeStop?.settledBy ?? '-'}）`
    + ` ack=${JSON.stringify({ ok: stopAck.ok, code: stopAck.code, state: stopAck.state })} 序列=${JSON.stringify(longSeq)}`
    + (cancelled ? '' : ' ⇒ 已知缺陷：作业在面板路径上被 respondFunc 立刻结算为 succeeded，stop 已太晚（见本段注释）'));

// 4b) 取消之后她到底停没停手 —— **两条判据，一硬一软**
//
// 为什么拆成两条（t23，来自 captain 对 t22 那次 `8 → 9（增量 1）` 的现场核查）：
//   只数背包增量有两个毛病：① 它分不清"她还在挖"和"取消前刚挖出的那块掉落物在 12 秒里被捡起"；
//   ② 所以它既会偶发误红（落地中的掉落），又证明不了"停手"（真挖到了也可能正好凑成 0 增量）。
//
// ① **硬断言**：取消后不得产生任何**新的挖掘/收集动作**。
//    判据来自 agent.log 的**新增片段**（字节偏移法，与时钟无关），任一出现即红：
//      · `"type":"scaffold-dig"` —— 新的挖掘动作（她正在挖垫脚石/方块）
//      · `"type":"step-into"`    —— 仍在驱动身体朝目标走（动作还在跑）
//      · `"type":"progress"` 且 `count>0` —— 新拿到木头（真的又采到了）
//      · `"type":"plan"/"plan3d"/"tree-judged"/"felling-plan"/"scan3d"` —— 采集循环又开了一轮
//    允许出现的只有**取消收尾行**：`step-into ... INTERRUPTED`、`walk3d-failed`、
//    `step-failed`、`progress count:0`、`walkTo ... 被取消`、`已记录失败点`。
//    ★ 这条比"背包增量=0"更能证明停手，而且完全不受"落地中掉落物"干扰。
// ② **弱断言**：背包增量 ≤ 1，且必须能说出这 1 个的来源。
//    · 0 -> 完全停手（最强结论）；
//    · 1 -> 只接受"取消前已挖出、仍在地上/半空中的掉落物在这一窗口里被自动拾取"，
//           前提是 ① **必须为绿**（否则那 1 个就是新挖的，两条同时红）。
//    不许放宽到 ≤2：2 个以上已经无法用"一块方块的掉落"解释。
const beforeCancel = await inventoryCount(BOT, 'minecraft:oak_log');
await sleep(12000);
const afterCancel = await inventoryCount(BOT, 'minecraft:oak_log');
const postGain = (afterCancel.count != null && beforeCancel.count != null) ? afterCancel.count - beforeCancel.count : null;

// ── ① 硬断言：新增片段里没有新的挖掘/收集动作 ──
const newLog = logSince(cancelLogOffset);
const newLines = newLog.split('\n').filter((l) => l.trim().length > 0);
const hitOf = (re) => newLines.filter((l) => re.test(l));
const digHits = hitOf(/"type":"scaffold-dig"/);
// ★ 注意：`step-into` 在**收尾**时也会出现一条（`{"type":"step-into",...,"ok":false,"code":"INTERRUPTED"}`，
//   见 captain 贴的现场）。它属于"取消把这一步打断了"，不是新动作 ⇒ 只把 `ok":true` 的算新动作。
const moveHits = hitOf(/"type":"step-into"[^}]*"ok":true/);
const progHits = hitOf(/"type":"progress"\s*,\s*"count"\s*:\s*(?!0\b)\d+/);
const planHits = hitOf(/"type":"(plan|plan3d|tree-judged|felling-plan|scan3d)"/);
const newActions = [...digHits, ...moveHits, ...progHits, ...planHits];
const tailOnly = newLines.filter((l) => !newActions.includes(l));

chk('步骤4b① 取消后没有产生任何新的挖掘/收集动作（硬断言，判据=agent.log 新增片段）',
    newActions.length === 0,
    newActions.length === 0
        ? `新增片段 ${newLines.length} 行，全部是取消收尾行（无 scaffold-dig / step-into / progress>0 / 新一轮 plan）`
        : `发现 ${newActions.length} 行新动作：`
          + ` scaffold-dig=${digHits.length}、step-into=${moveHits.length}、progress>0=${progHits.length}、plan=${planHits.length}`
          + ` ⇒ 示例 ${JSON.stringify(newActions.slice(0, 2).map((l) => l.slice(0, 120)))}`);

// ── ② 弱断言：背包增量 ≤ 1，且 1 必须能归因 ──
const oneIsExplained = (postGain === 1 && newActions.length === 0);
chk('步骤4b② 取消后 12 秒背包增量 ≤ 1（0=完全停手；1=取消前落地中的掉落被拾取）',
    postGain != null && postGain <= 1,
    `取消瞬间 ${beforeCancel.count} → 12s 后 ${afterCancel.count}（增量 ${postGain}）`
    + (postGain === 0 ? '；来源：无新增（最强）'
        : (oneIsExplained
            ? '；来源：取消前已挖出、仍在落地中的掉落物被自动拾取（①为绿 ⇒ 不是新挖的）'
            : `；来源无法归因（①未通过 ⇒ 这 ${postGain} 个可能是新挖的）`)));

console.log(`  [4b 现场] 取消后新增日志 ${newLines.length} 行（收尾 ${tailOnly.length} / 新动作 ${newActions.length}）；`
    + `progress 行=${JSON.stringify(hitOf(/"type":"progress"/).slice(0, 3).map((l) => l.trim().slice(-40)))}`);

// ══════════════════════════════════════════════════════════════════
// 8) 收尾：打印汇总（停服与备份校验由 scripts/e2e.ps1 接着做）
// ══════════════════════════════════════════════════════════════════
try { playerClient.quit(); } catch { /* ignore */ }
try { panel?.close(); } catch { /* ignore */ }

// ══════════════════════════════════════════════════════════════════
// 9) 步骤 5 的前半：把 agent 干净收掉（停服/冷备/verify 在外层 e2e.ps1 里做）
// ══════════════════════════════════════════════════════════════════
// 说明：它们的对象是"进程退出后磁盘上的东西"，同进程里证明不了。
try { agentProc.kill(); } catch { /* ignore */ }
await sleep(1500);
let offline = false;
for (let i = 0; i < 30; i++) {
    const list = String(await RC('list').catch(() => ''));
    if (!new RegExp(`\\b${BOT}\\b`).test(list)) { offline = true; break; }
    await sleep(1000);
}
chk('步骤5 停服前：agent 进程已收掉、bot 已从 list 里消失', offline,
    offline ? 'bot 已下线（世界可以被冷备）' : `30s 后 list 里仍有 ${BOT}`);

try { await llm.close(); } catch { /* ignore */ }
try { fs.closeSync(agentOut); fs.closeSync(agentErrFd); } catch { /* ignore */ }

const { pass, fail } = counts();
console.log(`\n本脚本：${pass}/${pass + fail} 条通过`);
console.log(`日志：${agentLog}`);
console.log(`       ${agentErr}`);
console.log(`mock LLM 调用记录：${llm.calls.length} 次（命中规则 ${llm.calls.filter((c) => c.matched).length} 次）`);
for (const c of llm.calls.slice(0, 8)) console.log(`  [llm] matched=${c.matched ?? '-'} reply="${c.reply}"`);

process.exit(fail === 0 ? 0 : 1);
