import { io } from 'socket.io-client';
import convoManager from './conversation.js';
// ★ R10 环拆解：这个文件仍然 import conversation（收消息要 convoManager，是真实需求），
//   但 conversation 反过来**不再** import 本文件 —— 它只认识这层接线叶子。
//   方向因此是 conversation → wire ← proxy，单向无环。见 mindserver_wire.js 的注释。
import { bindSocket, sendBotChat } from './mindserver_wire.js';
import { botsRootOf, mapDirOf } from './library/bot_paths.js';
import { setSettings } from './settings.js';
import { getFullState } from './library/full_state.js';
// ★ 2026-11-17（用户决策 ②）：面板消息的发言人标识（非玩家名，玩家名只允许 [A-Za-z0-9_]）
import { PANEL_SOURCE } from '../model/identity_constants.js';
import { since as traceSince, stats as traceStats, clear as traceClear, onPush as traceOnPush } from './library/trace_bus.js';
// ★ t4（2026-11-20）：面板作业（有副作用的快捷指令的真实状态）。
//   本文件是**唯一**写作业状态的地方之一（另一处是命令层的 reportCommandOutcome）——
//   因为"面板下了一条指令"与"那条指令失败了"这两件事都只在这里/命令层看得见。
import {
    panelJobs, classifyPanelMessage, newJobId, reasonOfError, reportNotExecuted,
} from './library/panel_jobs.js';
import { startLoopLagWatch, describeLoopLag } from '../utils/loop_lag.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';

// agent's individual connection to the mindserver
// always connect to localhost

// ★ R11 CORE-05：重连后重新注册的恢复策略。
//   原来失败分支只有一行 console.error 就 return ⇒ `connected` 已置 true、
//   `_killTimer` 已清 ⇒ bot **假在线**：WS 连着、进程活着，但（a）服务端不认为她
//   在游戏里（chat-message 不路由给她）、（b）120s 看门狗也失效，永不恢复。
const REREGISTER_MAX_ATTEMPTS = 6;          // 重试次数上限（约 1+2+4+8+16+16s ≈ 47s）
const REREGISTER_BACKOFF_BASE_MS = 1000;    // 首次重试 1s
const REREGISTER_BACKOFF_MAX_MS = 16000;    // 单次退避上限

// ★ R11 PERF-05：`pruneFails` 的**生产接线**参数（原来生产代码零调用 ⇒ fail 表只增不清）
const FAIL_PRUNE_EVERY_MS = 5 * 60 * 1000;  // 每 5 分钟清一次
const FAIL_PRUNE_TTL_MS = 10 * 60 * 1000;   // 与寻路侧 readFails 的 TTL 同口径
// 面板失败点：诊断要看"历史"，但历史不该等于"永远"（原来是 ttlMs: Infinity + 全表读）
const FAIL_PANEL_TTL_MS = 30 * 60 * 1000;

/**
 * ★ t9：`job:stop` 等动作停稳的**回执预算**（毫秒）。
 *
 * 为什么必须有上限：`actions.stop()` 在"停不下来"时会走满 10 秒的僵尸窗口
 * （`action_manager.stopWaitMs`），而面板侧的转发超时是 5 秒、前端 ack 超时 8 秒 ——
 * 直接 await 它等于让面板先判超时（作业明明已取消，回执却是 TIMEOUT）。
 * 3 秒足够覆盖正常收尾（实测采集被打断后 < 1 秒退出），超出的部分留在后台继续走完僵尸判据。
 */
const STOP_ACK_BUDGET_MS = 3000;

/**
 * 把"可能被调多次"的 socket callback 包成**只回一次**的回执。
 *
 * 为什么需要：`job:stop` / `job:retry` 有多条出口（未知作业 / 已终结 / 成功 / 转发异常），
 * 而且失败分支由外层 `.catch` 兜底 —— 没有这一层，一次请求可能回两条 ack，
 * 面板的 ack 匹配就会串台（本仓在 `idempotentHandler.ackOnce` 上已经有同一套做法）。
 *
 * @param {any} callback
 * @returns {(payload:any)=>void}
 */
function ackOnce(callback) {
    let replied = false;
    return (payload) => {
        if (replied) return;
        replied = true;
        try { if (typeof callback === 'function') callback(payload); } catch { /* 客户端已断开 */ }
    };
}

class MindServerProxy {
    constructor() {
        if (MindServerProxy.instance) {
            return MindServerProxy.instance;
        }
        
        this.socket = null;
        this.connected = false;
        // 注册中（connect 已建立、但 get-settings/重注册还没成功）—— 这个窗口里
        // `connected` 必须保持 false，否则看门狗会把"假在线"当成已恢复。
        this.registering = false;
        this._reregisterTimer = null;
        this._reregisterAttempts = 0;
        // ★ R11 PERF-05：定期清理 fail 表的停止句柄（定时器本身 unref）
        this._stopFailPruner = null;
        this.agents = [];
        MindServerProxy.instance = this;
    }

    async connect(name, port) {
        if (this.connected) return;
        
        this.name = name;
        // socket.io 默认配置在本地连接上偏脆：
        //  - 默认 transports=['polling','websocket']，先长轮询再升级，多一层不必要的故障面
        //  - 默认 pingTimeout=20s、连接 timeout=20s，进程稍有停顿就判死
        // 实测踩过：等模型 API 期间 ping timeout -> 断连 -> 每次重连又各超时 20s
        // -> 30s 宽限期根本不够 -> cleanKill -> 进程 exit 1 -> 被当成崩溃重启。
        // 本地回环没必要走 polling，直接 websocket，并把超时放宽。
        this.socket = io(`http://localhost:${port}`, {
            transports: ['websocket'],
            pingInterval: 25000,
            pingTimeout: 60000,
            timeout: 30000,
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 500,
            reconnectionDelayMax: 3000,
            // 第一轮审查 第1条 ①：mindserver 现在要握手 token。
            // 用函数形式：每次（重）连都重新读 env，这样父进程换过 token 也能跟上。
            // token 由 mindserver spawn 子进程时写进 process.env.MINDSERVER_TOKEN 继承下来。
            auth: (cb) => cb({ token: process.env.MINDSERVER_TOKEN || '' }),
        });
        // ★ R10：把这条连接登记到接线叶子 —— 只此一处赋值，conversation.js 只通过叶子发消息。
        //   放在 await 之前：任何一方的首条消息都可能早于 connect 的 resolve。
        bindSocket(this.socket);

        let settled = false;
        await new Promise((resolve, reject) => {
            this.socket.on('connect', () => { if (!settled) { settled = true; resolve(); } });
            this.socket.on('connect_error', (err) => {
                // 第1条 ①：握手 token 不对时 socket.io 会把中间件的 err 送到这里，
                // 提示要能让人看懂该干什么（否则表现成"连不上，一直重连"）
                if (err?.data?.code === 'AUTH_REQUIRED') {
                    // F-REG-001（2026-11-06）：完整 token 已**不再打到启动日志**（F-SEC-205 起只打指纹），
                    // 所以这句话不能再说"启动日志里的 token"——用户会去一个空的地方找、卡死在这。
                    console.error('MindServer 拒绝握手：缺少/错误的 token（MINDSERVER_TOKEN）。' +
                        '这个 agent 进程不是由 mindserver 拉起的。当前 token 的两条取法：' +
                        '① 读 mindcraft/.mindserver-token（mindserver 写在它的工作目录）；' +
                        '② 若启动 mindserver 时设了 MINDSERVER_TOKEN 环境变量，则用它。' +
                        '（启动日志里只有 token 指纹，已不含完整值。）');
                }
                console.error('Connection failed:', err.message);
                // 首连失败才算致命；连上之后的偶发 connect_error 交给自动重连，
                // 不能在这里 reject（那个 Promise 早就 settle 了，reject 是无效操作且误导日志）
                if (!settled) { settled = true; reject(err); }
            });
        });

        // ★ R11 CORE-05：**不**在这里置 `this.connected = true`。
        //   置位推迟到下面"注册成功"之后（见文件末尾的 get-settings 块）：
        //   否则"WS 通了但服务端还没认她"这个窗口会被当成已恢复，看门狗直接失效。
        this.registering = true;
        console.log(name, 'connected to MindServer');
        // 开始量事件循环延迟：万一以后掉线，日志能说清是不是主线程被卡住
        startLoopLagWatch();

        this.socket.on('disconnect', (reason) => {
            console.log('Disconnected from MindServer:', reason);
            // 把当时的事件循环延迟一并打出来：下次再掉线就能区分
            // "主线程被卡住导致心跳发不出" 还是 "网络/上游 API 慢"。
            console.log(`[disconnect-diag] ${describeLoopLag()}`);
            this.connected = false;
            // ★ R11 CORE-05：断线期间别再对着死 socket 空转重注册
            this.registering = false;
            if (this._reregisterTimer) { clearTimeout(this._reregisterTimer); this._reregisterTimer = null; }
            if (!this.agent) return;
            // 原来是立刻 cleanKill 杀掉 agent 进程。
            // 但 socket.io 本身会自动重连，一次瞬断（ping timeout / 传输抖动）
            // 就把 bot 弄下线，玩家那边看到的就是"她说 Exiting. 然后不见了"。
            // 宽限期 30s -> 120s：默认每次重连尝试要等 20s 超时，30s 只够 1.5 次，
            // 实测就是卡在这个边界上被杀的。120s 给足 5-6 次尝试机会。
            if (this._killTimer) return;
            this._killTimer = setTimeout(() => {
                this._killTimer = null;
                if (!this.connected) {
                    this.agent.cleanKill('Disconnected from MindServer. Killing agent process.');
                }
            }, 120000);
        });

        // 重连成功时（首次 connect 已在上面的 Promise 里处理过，这里只会是重连）
        this.socket.on('connect', () => {
            if (this.connected || this.registering) return;
            if (this._reregisterTimer) { clearTimeout(this._reregisterTimer); this._reregisterTimer = null; }
            this._reregisterAttempts = 0;
            console.log('Reconnected to MindServer, re-registering agent...');
            this._reregister();
        });

        // ★ R11 CORE-02（同一杀伤链的相邻出口，本文件内）：`convoManager.receiveFromBot`
        //   也是 **async**（conversation.js:244），这里同样是裸调用 —— 一次拒绝就会变成
        //   unhandledRejection（旧行为直接打挂进程）。显式 `.catch` 接住并记栈。
        //   故意不 await：bot 间的消息回合是长任务，不该堵住这条 socket 回调。
        this.socket.on('chat-message', (agentName, json) => { this._onChatMessage(agentName, json); });

        this.socket.on('agents-status', (agents) => {
            this.agents = agents;
            convoManager.updateAgents(agents);
            if (this.agent?.task) {
                console.log(this.agent.name, 'updating available agents');
                this.agent.task.updateAvailableAgents(agents);
            }
        });

        this.socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            this.agent.cleanKill();
        });
		
        // ★ R11 CORE-02（第 7 处裸 async）：`respondFunc` 是 **async**（agent.js:529），
        //   外层 try/catch 抓不到 Promise 的 rejection —— 那是假保护：
        //   一次失败会变成 unhandledRejection，旧行为直接打挂进程。
        //   这里显式 `.catch` 接住并记栈（不静默吞掉），且**故意不 await**：
        //   socket 回调里 await 一次对话回合会把后续事件（chat-message / 心跳）堵在后面，
        //   对话本来就是长任务，不该由这条 socket 回调替它背时序。
        //   注意：这是**这一处**的本地兜底，不依赖 agent 子进程入口的 process 级网
        //   （那是网，不是修复）。
        this.socket.on('send-message', (data) => { this._onSendMessage(data); });

        // ── ★ t4：面板作业（`job:list` / `job:stop` / `job:retry`，服务端转发过来）──
        //   方向与服务端那侧反过来：`panel_job_server.js` 转发 → 这里执行 → 回执同一条 callback。
        //   故意**不**在主连接里做业务：每个事件都抽成方法，离线用例才能直接驱动它们。
        this.socket.on('job:list', (payload, callback) => { this._replyJobs(payload, callback); });
        this.socket.on('job:stop', (payload, callback) => {
            // ★ 回执在**这一层**就包成"只回一次"，并把这个包裹传下去：
            //   否则 `_stopJob` 内部回完一条、外层 catch 又回一条，面板会收到两条 ack。
            const reply = ackOnce(callback);
            this._stopJob(payload, reply).catch((error) => {
                console.error('[job:stop] 处理失败（已隔离）:', error?.stack ?? String(error));
                // ★ 用 `reason` 而不是 `code`：控制面的 `code` 词汇表（CONTROL_CODE）属于
                //   **mindserver**，agent 子进程没有它、也不该造第二份（见 panel_job_server.js 的说明）。
                //   本文件既有失败回执（`_memorySummary` / `_replyFullState`）用的就是 reason/error。
                reply({ ok: false, reason: 'internal_error', message: reasonOfError(error) });
            });
        });
        this.socket.on('job:retry', (payload, callback) => { this._retryJob(payload, callback); });

        // 作业状态变化 → 推给服务端（服务端广播成 `job:changed` 给所有面板）。
        // 抽成方法：离线用例要能直接驱动"状态变化真的推出去了"这条断言。
        this._wireJobPush();

        // 地图按需拉取（surveyArea 要 200~350ms，不能塞进每秒一次的状态里）。
        // 返回 renderAscii 的字符网格 + 色阶信息，前端把它渲染成彩色格子。
        this.socket.on('get-map', (opts, callback) => {
            // 允许两种调用方式：get-map(cb) 或 get-map(opts, cb)
            if (typeof opts === 'function') { callback = opts; opts = {}; }
            (async () => {
                try {
                    const skills = await import('./library/skills.js');
                    const radius = Math.min(Math.max(opts?.radius ?? 64, 16), 128);
                    const r = skills.surveyArea(this.agent.bot, radius);
                    // 注意：surveyArea 的 ascii 是**字符串**（整个网格），
                    // blockSize / extent / legend 都在顶层，不在 ascii 里面。
                    callback(r && r.ok
                        ? { ok: true, ascii: r.ascii, legend: r.legend, style: r.style,
                            blockSize: r.blockSize, extent: r.extent,
                            position: r.position, facing: r.facing, summary: r.summary }
                        : { ok: false, reason: r?.reason || 'survey_failed' });
                } catch (err) {
                    callback({ ok: false, reason: String(err && err.message || err) });
                }
            })().catch((e) => {
                // ★ T32：这个 async IIFE 是"socket 回调里不能 await"的产物，
                //   但它原来是**浮空**的 —— try 之外一抛（比如 callback 自己抛）
                //   就是 unhandled rejection。补一道显式边界。
                console.warn(`[map] 取图失败（已隔离）：${String(e?.message ?? e)}`);
            });
        });

        // 3D 地形按需拉取（terrain3d.db）。与 request-map 同思路：不进 1 Hz 状态流。
        // 返回：bbox + 相对 origin 的整型坐标 + 类型码 + 失败点。
        // mode='around' 以她为中心取半径；mode='full' 取全库（有硬上限，见下）。
        //
        // ★ R11 PERF-01：这条路径**整段重写**。原来 `mode=full` 用 ±30000 的 bbox
        //   走 `boxSurfaces()`（= 全表物化成 JS 行对象），再对同一个数组遍历 3 遍
        //   （①算 bbox ②LOD 过滤 ③填 typed array），最后 base64 再放大 1.33 倍 ——
        //   峰值约行数据 3~4 倍，实测 36 万行 = **+132MB**，而且整段跑在 agent 主线程，
        //   面板点一次「加载地形」就可能心跳超时 → 断线重连。
        //   现在：bbox/行数交给 SQL 聚合、LOD 在 SQL 侧过滤、按 x 切片**边读边写**
        //   定长整型数组（每片让出事件循环）、行数有硬上限（超了自动抬 LOD，抬到头还超就拒绝）。
        //   实测同样 36 万行：**+31MB / 340ms**（旧路径 +132MB / 414ms）。
        this.socket.on('get-terrain', async (opts, callback) => {
            if (typeof opts === 'function') { callback = opts; opts = {}; }
            const t0 = Date.now();
            try {
                const bot = this.agent?.bot;
                if (!bot?.entity) { callback({ ok: false, reason: 'bot_not_spawned' }); return; }

                const t3 = await import('./library/terrain3d.js');
                const mapDir = mapDirOf(bot);
                // ★ 真机验收发现：live 工具只设 MC_BOTS_ROOT、不建 <botsRoot>/<name>/map，
                //   而 node:sqlite 不会建父目录 ⇒ 地形库打不开、[walkTo] 3D 扫描刷屏失败。
                //   按本仓惯例（history 建 histories、memory_store 建自己的目录）由使用方建。
                try { mkdirSync(mapDir, { recursive: true }); } catch { /* 建不了就让下面按"读不到"处理 */ }
                const p = bot.entity.position;
                const mode = opts?.mode === 'full' ? 'full' : 'around';
                const lod = Math.min(Math.max(Number(opts?.lod) || 1, 1), 8);
                const radius = Math.min(Math.max(Number(opts?.radius) || 48, 8), 256);

                let box;
                if (mode === 'full') {
                    // 全库：范围给足即可 —— SQL 聚合会算回**真实** bbox，
                    // 行数另有硬上限（SURF_GRID_MAX_ROWS），不会再把全表塞进内存。
                    box = { x0: -30000, z0: -30000, x1: 30000, z1: 30000 };
                } else {
                    const cx = Math.floor(p.x), cz = Math.floor(p.z);
                    box = { x0: cx - radius, x1: cx + radius, z0: cz - radius, z1: cz + radius };
                }

                const grid = await t3.surfGrid(mapDir, { ...box, lod });
                if (!grid.ok) { callback({ ok: false, reason: grid.reason }); return; }

                // 失败点：只取落在本次 bbox 里的，最多 3000 个。
                // ★ R11 PERF-05：原来是 `readFails(dir, { ttlMs: Infinity })` —— 每次刷新地图
                //   都把**整张 fail 表**读进内存拼 Map 再扫到 3000 条为止（O(全表)）。
                //   现在 TTL/bbox/LIMIT 全交给 SQL，TTL 也是有限值（30 分钟）。
                let fails = [];
                try {
                    fails = t3.readFailsInBox(mapDir, {
                        x0: grid.bbox.x0, x1: grid.bbox.x1, z0: grid.bbox.z0, z1: grid.bbox.z1,
                        ttlMs: FAIL_PANEL_TTL_MS, limit: 3000,
                    }) || [];
                } catch (_) { /* 失败点拿不到不影响主功能 */ }

                const b = grid.bbox;
                callback({
                    ok: true,
                    mode,
                    lod: grid.lod,
                    // 行数超硬上限时自动抬了 LOD：如实告诉面板，别让它以为拿到的是原分辨率
                    lodEscalated: grid.lodEscalated,
                    bbox: b,
                    origin: grid.origin,
                    dtype: grid.dtype,
                    count: grid.count,
                    pos: Buffer.from(grid.pos.buffer, grid.pos.byteOffset, grid.pos.byteLength).toString('base64'),
                    types: Buffer.from(grid.types.buffer, grid.types.byteOffset, grid.types.byteLength).toString('base64'),
                    fails,
                    ms: Date.now() - t0,
                });
            } catch (error) {
                callback({ ok: false, reason: String(error && error.message || error) });
            }
        });

        // ★ R11 CORE-06：取状态失败**必须显式表达**。
        //   原来 catch 分支 `callback(null)` —— 上游（mindserver 1 Hz 轮询）把
        //   "ack 回来了"当成成功（`hit?.ok` 恒 true），于是 `last_state` 被 null 覆盖、
        //   缓存帧被清、还标 `sampleStale:false`（面板显示一片 `-` 却标"新鲜"），
        //   下一轮超时的降级路径也再没有上一帧可回放。
        //   现在失败回 `{ error }`（非 state 对象），控制面据此走"沿用上一帧 + sampleStale:true"。
        this.socket.on('get-full-state', (callback) => { this._replyFullState(callback); });

        // ---- 诊断面板：事件流 / 任务状态 / 记忆 ----

        // 事件流：增量拉取 + 实时推送
        this.socket.on('get-events', (sinceSeq, callback) => {
            if (typeof sinceSeq === 'function') { callback = sinceSeq; sinceSeq = 0; }
            try {
                callback({ ok: true, events: traceSince(sinceSeq || 0), stats: traceStats() });
            } catch (e) {
                callback({ ok: false, reason: String(e && e.message || e) });
            }
        });

        this.socket.on('clear-events', (callback) => {
            try { traceClear(); callback?.({ ok: true }); } catch (e) { callback?.({ ok: false }); }
        });

        // 新事件实时转发给 mindserver（由它广播给所有面板）
        traceOnPush((e) => {
            try {
                if (this.socket && this.socket.connected) {
                    this.socket.emit('agent-event', this.agent?.name || 'agent', e);
                }
            } catch { /* 推送失败不影响主链路 */ }
        });

        // 任务/运行时状态（面板"她现在在干什么、任务库多大、有多少有效失败点"）
        this.socket.on('get-task-state', async (callback) => {
            try {
                const agent = this.agent;
                const bot = agent?.bot;
                if (!bot?.entity) { callback({ ok: false, reason: 'bot_not_spawned' }); return; }
                const mapDir = mapDirOf(bot);

                let store = null;
                let activeFails = 0;
                try {
                    const t3 = await import('./library/terrain3d.js');
                    store = t3.stats3d(mapDir);                 // {cells, chunks}
                    activeFails = (t3.readFails(mapDir) || new Map()).size;  // 默认 10 分钟 TTL
                } catch { /* 地形库读不到不影响其它字段 */ }

                const sp = agent.self_prompter;
                callback({
                    ok: true,
                    name: agent.name,
                    action: {
                        current: agent.actions?.currentActionLabel || '',
                        isIdle: agent.isIdle ? agent.isIdle() : null,
                        executing: !!agent.actions?.executing,
                    },
                    selfPrompter: {
                        stopped: sp?.isStopped ? sp.isStopped() : null,
                        paused: sp?.isPaused ? sp.isPaused() : null,
                        active: sp?.isActive ? sp.isActive() : null,
                        loopActive: sp?.loop_active ?? null,
                    },
                    task: this._taskStateOf(agent),
                    modes: (bot.modes && bot.modes.getMiniDocs) ? bot.modes.getMiniDocs() : '',
                    store,
                    activeFails,
                    events: traceStats(),
                });
            } catch (e) {
                callback({ ok: false, reason: String(e && e.message || e) });
            }
        });

        // 记忆：只看摘要（memory 正文 + 版本），不把整份 turns 推给前端
        //
        // ★ R11 CORE-10：两处修正（都是"看起来权威、实际不是同一份数据"）：
        //   ① 路径原来硬编码 `./bots/<name>/memory.json`（**cwd 相对**，且绕开
        //      `botsRootOf()`）—— 设了 `MC_BOTS_ROOT` 时 `history.save()` 写到别处，
        //      面板读的是旧文件或读不到；现在与 `History` 同一个根。
        //   ② `bytes: raw.length` 是**字符数**，中文记忆会低估约 3 倍
        //      （`history.js` 落盘 / `capSize` 的 20KB 上限都是 UTF-8 字节口径）；
        //      改 `Buffer.byteLength(raw, 'utf8')`。
        this.socket.on('get-memory', (callback) => { this._memorySummary(callback); });

        // Request settings and wait for response
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('Settings request timed out after 5 seconds'));
            }, 5000);

            this.socket.emit('get-settings', name, (response) => {
                clearTimeout(timeout);
                if (response?.error) {
                    return reject(new Error(response.error));
                }
                setSettings(response.settings);
                this.socket.emit('connect-agent-process', name);
                // ★ R11 CORE-05：**注册成功之后**才算连上（与重连路径同一口径）
                this.registering = false;
                this.connected = true;
                resolve();
            });
        });

        // ★ R11 PERF-05：把 `pruneFails` 真正接进生产路径。
        //   它原来只有定义 + 单测（`PASS pruneFails 删除过期行`），**生产代码零调用**
        //   ⇒ fail 表只增不清、terrain3d.db 随运行时长单调膨胀。
        //   这里每 5 分钟清一次（TTL 10 分钟，与寻路侧 readFails 同口径），
        //   定时器内部 unref，绝不阻止进程退出；bot 还没就绪时这一轮直接跳过。
        this._startFailPruner();
    }

    /**
     * ★ R11 CORE-11（t19 返工）：面板「任务指示」的**唯一**判据。
     *
     * 缺陷原貌（verifier 在 t13 指出、只修了一半的那一半）：
     *   `agent.task` 在 `agent.js:420` 是**无条件**创建的（`settings.task` 为空也 `new Task(...)`），
     *   所以原来的 `agent.task ? { present: true } : { present: false }` **恒为 true** ——
     *   面板永远显示"有任务"，与"当前有没有正在跑的任务"无关。
     *   真正表达"在跑"的是 `task.data`：`Task.start()` 里只有在 `task_data` 非空时才
     *   `this.data = task_data`（`tasks.js:316`），没有任务时 `data` 保持 `null`。
     *
     * 字段口径（一处算，别在别处再算一遍，否则两条判据必然漂）：
     *   · `present`   = `!!task?.data` —— 「任务真的在跑」
     *   · `name`      = `task.task_id`（`tasks.js:282` 构造函数已赋值；无任务时给 null）
     *   · `type`      = `task.data.type`（= `task.task_type`，取自任务数据本身）
     *   · `startedAt` = `task.taskStartTime`（Task 构造时记录、或从存档恢复的值）。
     *                   ★ 拿不到就给 **null**，**不**用 `Date.now()` 伪造一个"刚刚开始"。
     *
     * @param {any} agent
     * @returns {{present:boolean, name:(string|null), type:(string|null), startedAt:(number|null)}}
     */
    _taskStateOf(agent) {
        const task = agent?.task;
        const data = task?.data ?? null;
        const present = !!data;
        return {
            present,
            // 没有在跑的任务时，`task_id` 可能还留着上一单的名字 —— 不能当"当前任务"报出去
            name: present ? (task?.task_id ?? null) : null,
            type: present ? (data?.type ?? task?.task_type ?? null) : null,
            startedAt: (present && Number.isFinite(task?.taskStartTime)) ? task.taskStartTime : null,
        };
    }

    /**
     * ★ R11 CORE-02（相邻出口）：处理一条来自其它 bot 的消息。
     *
     * `convoManager.receiveFromBot` 是 **async**（conversation.js:244）——
     * 直接裸调一次拒绝就是 unhandledRejection（旧行为直接打挂进程）。
     * 这里显式 `.catch` 接住并记栈；**故意不 await**（bot 间消息回合是长任务，
     * 不该堵住 socket 回调）。
     * @param {string} agentName @param {any} json
     */
    _onChatMessage(agentName, json) {
        let running;
        try {
            running = convoManager.receiveFromBot(agentName, json);
        } catch (error) {
            console.error('[chat-message] receiveFromBot 同步抛错（已隔离）:',
                error?.stack ?? String(error));
            return;
        }
        if (running && typeof running.catch === 'function') {
            running.catch((error) => {
                console.error('[chat-message] receiveFromBot 失败（已隔离，记栈不静默）:',
                    error?.stack ?? String(error));
            });
        }
    }

    /**
     * ★ R11 CORE-02（第 7 处裸 async）：处理一次 `send-message`。
     *
     * `agent.respondFunc` 是 **async**（agent.js:529），外层 try/catch 抓不到
     * Promise 的 rejection —— 那是假保护：一次失败会变成 unhandledRejection，
     * 旧行为直接打挂进程（`docs/audit-r11/core.md` CORE-02 那条链）。
     *
     * 这里显式 `.catch` 接住并记栈（**不静默**），且**故意不 await**：
     * 一次对话回合是长任务，socket 回调 await 它会把后面的 chat-message / 心跳
     * 全堵在后面 —— 这条链本来就该异步。
     *
     * 注意：这是**这一处**的本地兜底，不依赖 agent 子进程入口的 process 级网
     * （那是网，不是修复）。
     *
     * ★ t4（2026-11-20）：**有副作用的快捷指令**在这里开作业（`accepted` → `running`），
     *   并把失败**落进状态**（不再是只记栈）：`catch` 与 rejection 都走 `_failJob`。
     *   普通聊天/查询指令**完全保持原路径**（不产生作业，不改变任何行为）。
     *
     * 抽成方法而不是内联：离线用例要能直接驱动"rejection 被接住"这条断言。
     * @param {{from?:string, message?:string, jobId?:string}} data
     */
    _onSendMessage(data) {
        const cls = classifyPanelMessage(data?.message);
        const job = cls.sideEffect ? this._acceptJob(data, cls) : null;
        this._runInstruction(data, job?.id ?? null);
    }

    /**
     * 把作业状态变化接到这条 socket 上（`job:state` → 服务端广播 `job:changed`）。
     *
     * `setOnChange` 是**替换**语义而不是追加 —— 重连时重复调用不会叠加监听
     * （叠加会让一条状态变推送 N 次，面板上看起来像"作业抖了 N 下"）。
     * 推送失败只吞掉：状态机本身已经落好了，丢一帧好过写坏状态。
     */
    _wireJobPush() {
        panelJobs.setOnChange((view) => {
            try {
                if (this.socket && this.socket.connected) {
                    this.socket.emit('job:state', this.agent?.name || 'agent', view);
                }
            } catch { /* 推送失败不影响状态机 */ }
        });
    }

    /**
     * 接单：把"面板点了这一条指令"变成一条可追踪的作业。
     *
     * id 优先用**服务端**给的那个（ack 里已经回给面板了，两边必须是同一个）；
     * 老服务端/本地直调没给就自己生成一个（作业仍然完整，只是面板可能不知道 id）。
     *
     * 另外一个副作用是把 id 钉到 `agent.currentPanelJobId` 上：命令层在**动作启动时**
     * 读它（`actions.js` 的 runAsAction），这样"新指令打断旧指令"时，旧动作的
     * INTERRUPTED 仍然记回**旧**作业，而不会被记到刚接的这一单头上。
     *
     * @param {{jobId?:string, message?:string}} data
     * @param {{command:(string|null)}} cls
     * @returns {object|null} 作业快照
     */
    _acceptJob(data, cls) {
        const opened = panelJobs.accept({
            id: typeof data?.jobId === 'string' ? data.jobId : undefined,
            agent: this.agent?.name ?? null,
            message: data?.message,
            command: cls?.command ?? null,
        });
        const job = opened?.job ?? null;
        if (!job) return null;
        if (this.agent) this.agent.currentPanelJobId = job.id;
        if (job.state === 'accepted') panelJobs.start(job.id);
        return panelJobs.get(job.id);
    }

    /**
     * 真正把指令交给对话回合，并把结局写进作业（如果有）。
     *
     * ★★★ t9（2026-11-21）：这里曾经是"假成功"的根因。
     *   `respondFunc` 内部不 await 回合 ⇒ 它立刻返回 ⇒ 旧版在这里用"回复已返回"结算
     *   `succeeded`（`settledBy:'reply'`）。真机 e2e 因此看到：**两条采集指令收到但从未执行**，
     *   作业照样 accepted→running→succeeded，`detail` 还是默认的"执行完成"。
     *
     *   现在两条出口都**只做"没有执行"的判定**，成功由动作层（`actions.js`）给：
     *   · 回合真的结束（`respondFunc` 返回的 promise resolve，值为 `used_command`）⇒
     *     `_onTurnSettled()`：作业还没执行过 ⇒ failed + 可读原因；执行过 ⇒ 交给动作层，不插手。
     *   · promise rejection / 同步抛错 ⇒ failed + 可读原因（原来只记栈）。
     *
     * @param {any} data
     * @param {string|null} jobId
     */
    _runInstruction(data, jobId) {
        try {
            // ★ 2026-11-17：这条来自**面板**（socket 已过 token 鉴权）。
            //   传 fromPanel 让命令按 owner 级执行；否则用户必须进游戏 !claim 才能用高级命令。
            // ★ 2026-11-17（用户决策 ②）：发言人**强制改成 PANEL_SOURCE**，不用面板传来的
            //   `from`（前端写的 'ADMIN' 是个假玩家名，她会去 !goToPlayer("ADMIN")）。
            const running = this.agent.respondFunc(PANEL_SOURCE, data?.message, { fromPanel: true });
            // 同步实现（测试桩 / 异常路径）返回 undefined 时没有 rejection 可接
            if (running && typeof running.then === 'function') {
                const chain = running.then(
                    // ★ t9：resolve 的值是 handleMessage 的返回值 used_command（她到底有没有执行命令）
                    (usedCommand) => { this._onTurnSettled(jobId, usedCommand === true); },
                    (error) => {
                        console.error('[send-message] respondFunc 失败（已隔离，记栈不静默）:',
                            error?.stack ?? String(error));
                        this._failJob(jobId, error, 'error');
                    },
                );
                // 上面两个回调本身抛错（例如状态机内部异常）时不许变成 unhandledRejection
                chain.catch((error) => {
                    console.error('[send-message] 作业结算失败（已隔离）:', error?.stack ?? String(error));
                });
            } else if (jobId) {
                // 没有 promise（同步桩 / respondFunc 被前置条件直接 return）⇒ 这一轮根本没跑
                this._onTurnSettled(jobId, false);
            }
        } catch (error) {
            console.error('Error: ', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            this._failJob(jobId, error, 'error');
        }
    }

    /**
     * ★ t9：一轮对话**真的结束之后**的兜底判定（**不再用它结算成功**）。
     *
     * 三种情况：
     *   ① 作业已终态（动作层已经给出真实结果）⇒ 什么都不做（终态不可变）；
     *   ② 作业**执行过**但还没终态 ⇒ 动作还在跑/结果随后就到，**不插手**
     *      （长任务在这里被误判成成功就是缺陷 2 —— `succeeded` 与 `isIdle=false` 并存）；
     *   ③ 作业**没执行过** ⇒ 如实记 failed + 可读原因：
     *      面板发出去了，但她没调用对应命令（被权限拒 / 模型只回了一句话）。
     *
     * @param {string|null} jobId
     * @param {boolean} usedCommand handleMessage 的 `used_command`（被权限拒绝也算 false）
     */
    _onTurnSettled(jobId, usedCommand) {
        if (!jobId) return;
        this._releaseCurrentJob(jobId);
        const job = panelJobs.get(jobId);
        if (!job) return;
        if (job.state === 'succeeded' || job.state === 'failed' || job.state === 'cancelled') return;   // ①
        if (job.executed === true) {
            // ② 执行过：动作还在跑 ⇒ 不插手（长任务在这里被误判成成功就是缺陷 2）
            if (this.agent?.actions?.executing === true) return;
            // ★ t9：执行过、动作也已经不在了，却没人报终态 —— 这是**漏报**（动作层异常退出，
            //   例如 runAction 自己抛错被 executeCommand 兜成一行结果）。不许让它永远挂在
            //   running（面板会一直显示"执行中"，玩家永远等不到结果，也无法重试）。
            //   如实记 failed + 可读原因，重试就能用。
            panelJobs.fail(jobId, `动作已结束但没有报告结果（${job.executedLabel ?? job.command ?? '未知动作'}），可能异常退出`, {
                settledBy: 'action-missing',
            });
            return;
        }
        // ③：没执行过 ⇒ 显式失败（不是"成功"，也不是静默留在 accepted）。
        // ★ t13：这里原来内联了整段文案，而 `panel_jobs.reportNotExecuted()` 里也有一份
        //   （t9 写了却没人调用 ⇒ 死代码 + 两份文案必然漂）。现在交给那一处：
        //   代理层只负责"观察到什么"（回合结束了没 / 动作还在不在跑），
        //   "没执行该怎么说、落成哪个 settledBy" 归作业语义（panel_jobs.js）。
        reportNotExecuted(jobId, { usedCommand });
    }

    /**
     * 失败**必须落到状态里**（需求 3），而不是只进日志。
     *
     * ★ t13：类型收窄成 `'error'` —— 旧的 `'reply'` 选项随 t9 的"回复已返回不算成功"一起消失了，
     *   留着它会让人以为还有一条"用回复结算"的路。所有调用点都传 `'error'`。
     *
     * @param {string|null} jobId
     * @param {any} error
     * @param {'error'} [settledBy]
     */
    _failJob(jobId, error, settledBy = 'error') {
        if (!jobId) return;
        this._releaseCurrentJob(jobId);
        panelJobs.fail(jobId, reasonOfError(error), { settledBy });
    }

    /** 作业结束后把 `currentPanelJobId` 摘掉（只在它仍指向这条作业时）。 */
    _releaseCurrentJob(jobId) {
        try {
            if (this.agent && this.agent.currentPanelJobId === jobId) this.agent.currentPanelJobId = null;
        } catch { /* agent 已经没了：无所谓 */ }
    }

    /**
     * `job:list`：回最近 N 条作业（**新的在前**）。
     * @param {{limit?:number}|undefined} payload
     * @param {(res:any)=>void} callback
     */
    _replyJobs(payload, callback) {
        const reply = ackOnce(callback);
        try {
            reply({ ok: true, jobs: panelJobs.list({ limit: payload?.limit, agent: this.agent?.name ?? null }) });
        } catch (error) {
            reply({ ok: false, reason: 'internal_error', message: reasonOfError(error) });
        }
    }

    /**
     * `job:stop`：**先落"已取消"，再真的停**（顺序不能反）。
     *
     * 反过来的话，`actions.stop()` 的中断回报会在"状态还是 running"时先到，
     * 作业会被记成"被打断"，玩家看到的原因就不是自己按的那个"停止"。
     *
     * @param {{jobId?:string}} payload
     * @param {(res:any)=>void} callback
     * @returns {Promise<void>}
     */
    async _stopJob(payload, callback) {
        const reply = ackOnce(callback);
        const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
        const job = panelJobs.get(jobId);
        if (!job) return reply({ ok: false, reason: 'unknown_job', message: `没有这条作业：${jobId}` });

        // ★★★ t9（缺陷 3 的根因之一）：**能不能停，不看作业状态，看动作在不在跑。**
        //
        // 旧版这里先 `cancel()`，作业已是终态就 `return` 一句"已经结束了" —— 于是
        // `actions.stop()` 根本没被调用，`bot.interrupt` 从来没发出：真机 e2e 里
        // `job:stop` 之后 12 秒背包 oak_log 还涨了 +5（她接着挖）。
        // 现在：只要**这个作业的动作还在跑**，即使状态已经终态也照样打断她。
        const sameJobRunning = this.agent?.currentPanelJobId === jobId;
        const actionExecuting = this.agent?.actions?.executing === true;
        const actionStillRunning = sameJobRunning && actionExecuting;

        const cancelled = panelJobs.cancel(jobId, '面板停止');
        const terminal = cancelled.ok !== true;
        if (terminal && !actionStillRunning) {
            // 终态 + 没有在跑的动作 = 真的没什么可停的（如实回，不假装成功）
            return reply({
                ok: false, reason: 'job_terminal',
                message: `这条作业已经结束了（${cancelled.job?.state ?? job.state}），没有在跑的动作`,
                job: cancelled.job ?? job,
            });
        }

        // 状态先落地，再打断她（顺序不能反：反了的话动作层的中断回报会先到，
        // 作业就会被记成"被打断"而不是玩家点的"停止"）。
        let interrupted = false;
        try { this.agent?.noteCancel?.('panel-job-stop'); } catch { /* 记取消失败不该挡住"停" */ }
        // ★ 先直接发一次中断（同步、最可靠）：`actions.stop()` 在 executing=false 的
        //   空档里不一定发信号（它只在有在飞任务单时补发），而 collect 这类流程可能
        //   正处在两个动作之间、马上要接着干 —— 这一发保证 `bot.interrupt_code` 是置上的。
        try {
            if (this.agent?.requestInterrupt) { this.agent.requestInterrupt(); interrupted = true; }
        } catch (error) {
            console.warn(`[job:stop] 发中断时出错（作业已标为已取消）：${reasonOfError(error)}`);
        }
        // 再走动作层的完整停止：它会循环 requestInterrupt 直到 executing 真的变 false
        // （含 10 秒僵尸判据 —— 那套是给"停不下来"准备的，不该被绕过）。
        //
        // ★ t9：**有界等待**。`actions.stop()` 在"停不下来"时会走满 10 秒的僵尸窗口，
        //   而面板侧的转发超时是 5 秒、前端 ack 超时 8 秒 —— 直接 await 它会让面板先判
        //   TIMEOUT（e2e 的 4a 就是这么红的：作业其实已取消，回执却"超时"）。
        //   所以最多等 3 秒：等到就如实说"已停"，没等到就如实说"还在停"，
        //   并把剩下的等待**留在后台**继续（它自己会把僵尸判据走完）。
        const stopWait = new Promise((resolve) => {
            const t = setTimeout(() => resolve(false), STOP_ACK_BUDGET_MS);
            // ★ 刻意 **不 unref**：这个定时器的唯一职责就是"到点必须回一条 ack"。
            //   unref 掉之后，若此刻进程没有别的句柄（离线用例、或 agent 正卡在动作里），
            //   事件循环可能直接退出 —— 面板就收不到任何回执（实测：用例里 ack 永远不来）。
            try { t?.ref?.(); } catch { /* 无 ref 方法就算了 */ }
        });
        try {
            const stopping = this.agent?.actions?.stop
                ? this.agent.actions.stop('player').then(() => true, () => false)
                : Promise.resolve(true);
            const finishedInBudget = await Promise.race([stopping, stopWait]);
            if (!finishedInBudget) {
                console.warn(`[job:stop] ${STOP_ACK_BUDGET_MS}ms 内没停稳（动作层仍在收尾），先如实回执"还在停"`);
            }
        } catch (error) {
            console.warn(`[job:stop] 打断动作时出错（作业已标为已取消）：${reasonOfError(error)}`);
        }
        const stillExecuting = this.agent?.actions?.executing === true;
        this._releaseCurrentJob(jobId);
        return reply({
            ok: true,
            state: 'cancelled',
            // ★ 如实回报：面板（与 e2e）据此判断"她真的停手了没有"。
            interrupted,
            actionWasRunning: actionStillRunning,
            stillExecuting,
            job: panelJobs.get(jobId),
        });
    }

    /**
     * `job:retry`：**开一张新作业**重跑同一条指令（`attempt+1`，保留上次失败原因）。
     *
     * 不把旧作业改回 running：那会让"上次为什么失败"永久丢失（见 panel_jobs.js 的说明）。
     * 新作业的 id 也是新的，并**立刻**回给面板 —— 面板要拿它去订阅后续状态。
     *
     * @param {{jobId?:string}} payload
     * @param {(res:any)=>void} callback
     */
    _retryJob(payload, callback) {
        const reply = ackOnce(callback);
        const jobId = typeof payload?.jobId === 'string' ? payload.jobId : '';
        const retried = panelJobs.retry(jobId, { id: newJobId() });
        if (!retried.ok) {
            const message = retried.reason === 'job_running'
                ? '这条作业还在跑，先停止再重试'
                : (retried.reason === 'unknown_job' ? `没有这条作业：${jobId}` : `不能重试：${retried.reason}`);
            return reply({ ok: false, reason: retried.reason, message });
        }
        const job = retried.job;
        if (this.agent) this.agent.currentPanelJobId = job.id;
        panelJobs.start(job.id);
        reply({ ok: true, jobId: job.id, state: 'accepted', job: panelJobs.get(job.id) });
        // 重跑同一条指令（不阻塞 ack：它可能是十分钟的活）
        this._runInstruction({ message: job.message, jobId: job.id }, job.id);
    }

    /**
     * ★ R11 CORE-06：回一次全量状态。
     *
     * 失败**必须显式**：原来 `callback(null)` 被上游当成"成功空状态"
     * （`hit?.ok` 只看 ack 到没到），于是缓存帧被清、面板还标"新鲜"。
     * 现在失败回 `{ ok:false, error }`（非 state 形状），控制面据此沿用上一帧 + 标 stale。
     *
     * 抽成方法而不是内联在 socket 回调里：离线用例要能直接驱动这条路径。
     * @param {(res:any)=>void} callback
     */
    _replyFullState(callback) {
        try {
            const state = getFullState(this.agent);
            if (!state || typeof state !== 'object') {
                console.error('get-full-state 拿到空状态（按失败处理，不用 null 冒充成功）');
                callback({ ok: false, error: 'empty_state' });
                return;
            }
            callback(state);
        } catch (error) {
            console.error('Error getting full state:', error);
            callback({ ok: false, error: String(error?.message ?? error) });
        }
    }

    /**
     * identity claim/recover 的 agent → mindserver RPC。
     * 只有 socket 已注册且 connected 时才发；超时/断线都返回结构化失败，绝不让命令层猜。
     */
    _identityRequest(event, payload, timeoutMs = 5000) {
        return new Promise((resolve) => {
            const socket = this.socket;
            if (!socket?.connected || !this.connected) {
                resolve({ ok: false, reason: 'mindserver_unavailable' });
                return;
            }
            let settled = false;
            let timer = null;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve(result && typeof result === 'object' ? result : { ok: false, reason: 'bad_ack' });
            };
            const once = ackOnce(finish);
            timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
            try { timer.unref?.(); } catch { /* 没有 unref 也不影响 */ }
            try {
                socket.emit(event, payload, once);
            } catch (e) {
                finish({ ok: false, reason: 'emit_error', detail: String(e?.message ?? e) });
            }
        });
    }

    claimIdentity(payload) {
        return this._identityRequest('identity-claim', payload);
    }

    recoverIdentity(payload) {
        return this._identityRequest('identity-recover', payload);
    }

    recordInvite(payload) {
        return this._identityRequest('identity-record-invite', payload);
    }

    recordRevoke(payload) {
        return this._identityRequest('identity-record-revoke', payload);
    }
    /**
     * ★ R11 CORE-10：记忆摘要（面板"记忆"卡片）。
     * 路径统一走 `botsRootOf()`（`MC_BOTS_ROOT` 才会生效），字节用 UTF-8 口径。
     * @param {(res:any)=>void} callback
     */
    _memorySummary(callback) {
        try {
            const bot = this.agent?.bot;
            // 身份来源与 `History` 统一（`history.name === agent.name`）；
            // 不再用 bot.username 拼路径 —— 两者在多处被有意区分。
            const name = this.agent?.name || bot?.username || bot?.entity?.name || 'agent';
            const p = `${botsRootOf()}/${name}/memory.json`;
            if (!existsSync(p)) { callback({ ok: false, reason: 'memory_not_found', path: p }); return; }
            const raw = readFileSync(p, 'utf8');
            let j = null;
            try { j = JSON.parse(raw); } catch { /* 坏 JSON 也要能看 */ }
            callback({
                ok: true,
                path: p,
                // ★ 字节数，不是字符数：中文记忆按 raw.length 会低估约 3 倍
                bytes: Buffer.byteLength(raw, 'utf8'),
                codeVersion: j?.codeVersion ?? null,
                memory: typeof j?.memory === 'string' ? j.memory.slice(0, 8000) : null,
                turns: Array.isArray(j?.turns) ? j.turns.length : 0,
            });
        } catch (e) {
            callback({ ok: false, reason: String(e && e.message || e) });
        }
    }

    /**
     * ★ R11 PERF-05：fail 表定期清理的接线（幂等；定时器 unref）。
     * 放在 proxy 而不是 terrain3d 的模块顶层：清理需要"当前 bot 的地形库目录"，
     * 而那个目录来自 `mapDirOf(bot)` —— 只有这里知道 bot 是谁。
     */
    _startFailPruner() {
        if (this._stopFailPruner) return;
        import('./library/terrain3d.js').then((t3) => {
            if (this._stopFailPruner) return;
            this._stopFailPruner = t3.startFailPruner(
                () => { const b = this.agent?.bot; return b ? mapDirOf(b) : null; },
                { everyMs: FAIL_PRUNE_EVERY_MS, ttlMs: FAIL_PRUNE_TTL_MS },
            );
        }).catch((e) => {
            console.warn(`[terrain3d] fail 表定期清理未能启动（已隔离）：${String(e?.message ?? e)}`);
        });
    }

    /**
     * ★ R11 CORE-05：重连后重新注册（带退避 + 次数上限）。
     *
     * 失败分支必须有**恢复路径**：原来只有一行 `console.error` 就 return，
     * 而 `connected` 已置 true、看门狗计时器已清 ⇒ bot 永远"假在线"：
     * WS 连着、进程活着，但服务端不认为她在游戏里（chat-message 不路由给她），
     * 而 120s 看门狗也失效 ⇒ 只能人工重启。
     *
     * 现在：
     *   · 失败不置 `connected`（看门狗继续有效），按 1/2/4/8/16s 退避重试，最多 6 次；
     *   · 6 次仍失败 ⇒ `cleanKill` 让**父进程重拉**（本仓对"起不来必须被看见"的硬口径）；
     *   · 注册成功才 `connected = true` 并清看门狗。
     */
    _reregister() {
        if (this.connected) return;
        if (!this.socket?.connected) return;     // 又断了：等下一次 connect 事件
        this.registering = true;
        this.socket.emit('get-settings', this.name, (response) => {
            if (response?.error) {
                this.registering = false;
                const attempt = this._reregisterAttempts + 1;
                if (attempt > REREGISTER_MAX_ATTEMPTS) {
                    // 重试到头：不假装成功，交给父进程重拉（否则就是永久假在线）
                    console.error(`Re-register 重试 ${REREGISTER_MAX_ATTEMPTS} 次仍失败（${response.error}），` +
                        '判定这只 bot 已不可用，交给父进程重拉。');
                    this.agent?.cleanKill?.('Re-register failed after retries. Killing agent process.');
                    return;
                }
                this._reregisterAttempts = attempt;
                const delay = Math.min(
                    REREGISTER_BACKOFF_MAX_MS,
                    REREGISTER_BACKOFF_BASE_MS * (2 ** (attempt - 1)),
                );
                console.error(`Re-register failed (${response.error})；` +
                    `${delay}ms 后重试（${attempt}/${REREGISTER_MAX_ATTEMPTS}）。` +
                    '重试期间 connected 保持 false，看门狗仍然有效。');
                if (this._reregisterTimer) clearTimeout(this._reregisterTimer);
                this._reregisterTimer = setTimeout(() => {
                    this._reregisterTimer = null;
                    this._reregister();
                }, delay);
                // 不许这个重试计时器单独把进程吊住
                try { this._reregisterTimer.unref?.(); } catch { /* 没有 unref 就算了 */ }
                return;
            }
            setSettings(response.settings);
            this.socket.emit('connect-agent-process', this.name);
            this.login();
            this.registering = false;
            this._reregisterAttempts = 0;
            this.connected = true;
            if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
            console.log('Agent re-registered after reconnect.');
        });
    }

    setAgent(agent) {
        this.agent = agent;
    }

    getAgents() {
        return this.agents;
    }

    getNumOtherAgents() {
        return this.agents.length - 1;
    }

    login() {
        this.socket.emit('login-agent', this.agent.name);
    }

    shutdown() {
        // ★ R11 PERF-05：停掉 fail 表清理定时器（它本身已 unref，这里只是让它干净退出）
        try { this._stopFailPruner?.(); } catch { /* 已停 */ }
        this._stopFailPruner = null;
        this.socket.emit('shutdown');
    }

    getSocket() {
        return this.socket;
    }
}

// Create and export a singleton instance
export const serverProxy = new MindServerProxy();

/**
 * bot 间对话的发送入口。
 *
 * ★ R10：真正的实现已挪到 `mindserver_wire.js`（conversation.js 只 import 那个叶子，
 *   不再 import 本文件 —— 否则 conversation ↔ proxy 那条环会回来）。
 *   这个导出**保留**只是为了不破坏既有调用点/测试的外部契约；新代码请直接用 wire。
 */
export function sendBotChatToServer(agentName, json) {
    sendBotChat(agentName, json);
}

// for sending general output to server for display
export function sendOutputToServer(agentName, message) {
    serverProxy.getSocket().emit('bot-output', agentName, message);
}
