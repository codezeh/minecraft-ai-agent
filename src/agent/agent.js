import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands } from './commands/index.js';
// 聊天输出安检 + 斜杠命令白名单（M1 安全，08 §5 / 09 §4）
import { inspectChatText, resolveLevel, canRunCommand, commandLevel, LEVEL } from './permissions.js';

// ★ PANEL_SOURCE 已移到 src/model/identity_constants.js（叶子模块），
//   避免 proxy 为了它反向 import agent.js 形成循环依赖。见下面的 import。
import { PANEL_SOURCE } from '../model/identity_constants.js';
// ★ 2026-11-17（用户决策 ③）：公频接话判据的纯函数（可离线测）
import { shouldRespondToPublicChat } from '../model/chat_routing.js';
// F-AI-205：这一轮是否算"用过命令"（被权限拒绝不算，否则自提示循环永不自停）
import { isPermissionDeniedResult, shouldCountAsUsedCommand } from './used_command.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import * as landmarks from './library/landmarks.js';
import * as skills from './library/skills.js';
import { SelfPrompter } from './self_prompter.js';
// ★ ADR §10.2-3：任务收场动作的唯一判据（只有"任务成功"才允许关整机）
import { applyTaskEnd } from './tasks/task_end_policy.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
// M8 B1：任务板客户端（agent 侧薄封装）。连不上就保持 this.board = null，
// 与控制层已有的"没有单要动"降级完全一致（06 §9.2 末：单 bot 和多机走同一套）。
import { BoardClient } from './library/board_client.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
// ★ 第32条：心跳循环（一次异常不许停掉它）。抽成独立文件才能离线证明。
import { runHeartbeatLoop, HEARTBEAT_INTERVAL_MS } from './library/heartbeat_loop.js';
// ★ 第31条：模型层失败标记（T11 在 src/models/_shared.js 定义）——
//   约定：sendRequest 返回以 FAILED_REPLY 开头的串 = **这次调用失败了**，不是模型说的话。
import { isFailedReply } from '../models/_shared.js';
// ★ t4（t2 步 1 的消费端）：模型结果现在带 status —— agent.js 必须**读 status**，
// 不能再把"取消/失败/截断"三义同形的串当回答（A5 §6.1）。
import { STATUS } from '../models/result.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
// 控制层（M2，07 §4 / §7）：死亡对任务单的处理
import { onDeath } from './library/control.js';
// ★ r12 / R3：回合上下文（精确区分"回合内嵌套"与"并发外部调用"，见下方 turnContext 的注释）
import { AsyncLocalStorage } from 'node:async_hooks';

// ★★★ R11 CORE-02（2026-11-15）：agent 子进程的 **process 级兜底**（最后一道网）。
//
// 为什么必须有这一层：agent 子进程原来**没有任何** `unhandledRejection` /
// `uncaughtException` 处理（全仓只有控制面 `mindserver.js:558-590` 装了），而 Node 24
// 默认把未处理的拒绝当异常抛出 ⇒ **一次拒绝就带走整个 agent 进程**：玩家看到 bot
// 反复上下线，日志里往往只剩一行 warning，最容易被误判成"网络问题"。
//
// 与逐点 catch 的分工（**两件不同的事，必须都做**）：
//   · 逐点 catch（本文件的 `guardTurn()` / `conversation.js` 的 `_safeTurn()`）= 修根因，
//     错误有归属、有上下文、消息不丢；
//   · 这一层 = 网。它只保证"漏掉的那一次"不打死进程，并把完整栈留在日志里。
//   只做兜底不做逐点 ⇒ 症状从"进程死"退化成"静默丢消息"，**更差**（core.md §2 明文）。
//
// 为什么装在 agent.js 的**模块求值期**：`process/init_agent.js` 的第一条 import 就是本文件，
// 所以模块求值早于该子进程里的任何语句（含 `serverProxy.connect`）—— 这是 agent 子进程
// 最早能挂钩子的位置。（不装进 init_agent.js 本身：那个文件不归本修复单，见产出文档的交接项。）
//
// 为什么还要加"只在本子进程里装"的判据：`tools/` 下十几个离线用例都
// `import { Agent } from 'src/agent/agent.js'`。若在**测试进程**里也装，一次未处理拒绝
// 就会从"测试崩（红）"变成"打行日志继续（绿）" ⇒ 门禁被这道网悄悄糊住。判据用**正向信号**
// （入口脚本名）：`AgentProcess` 起子进程的命令是 `node <...>/init_agent.js -n <name> ...`
// （`process/agent_process.js:141`）。需要强制开关时设 `AGENT_CRASH_GUARDS=1` / `=0`。
const _agentGuardedProcs = new WeakSet();

// ═══════════════════════════════════════════════════════════════════════════
// ★★★ r12 / 加固 R3（verifier 在 t13/t21 复核里点名，2026-11-15）：
//      **回合内禁止 `await handleMessage(...)`** —— 这条约束必须写下来，并且**可被检测**。
//
// 为什么会有这个坑：`handleMessage()` 把所有回合串到同一条 `_turnChain` 上
// （CORE-08 的回合闸）。如果将来有人在**某一回合内部**写
// ```js
// await this.handleMessage('system', '…');   // ← 死锁！
// ```
// 那么内层回合会被排到 `_turnChain` 的**队尾**，而队头正是"正在等内层的这个回合"
// ⇒ 外层等内层、内层等外层 ⇒ **同链自等死锁**（进程不死，但整只 bot 再也不动，
// 心跳还在跑、面板还显示在线 —— 最难查的一种）。
//
// verifier 已核实**当前调用图没有自等**：`conversation.js` 的 4 处、`agent.js` 的两处、
// `modes.js` 的那处都是**不 await** 的 `_safeTurn` / `guardTurn` / 裸调用；
// `agent.js` 里唯一 `await this.handleMessage(...)` 在 `start()` 的初始化阶段、**不在回合内**。
// 所以今天没有 bug —— 但**没有任何东西阻止将来有人这么写**。这里加的就是那道防线。
//
// 为什么用 `AsyncLocalStorage` 而不是一个计数器：计数器分不清
//   「回合内嵌套调用」（危险，要报）
// 与
//   「别处的并发调用」（心跳/玩家聊天，完全正常，靠队列串行）。
// 两者都会让 `_inTurn > 0`，用计数器会对**每一次正常并发**误报。
// ALS 沿 async 调用链传播上下文，能精确回答"我这个调用是不是从**当前这个回合**里发出来的"。
// 代价：每个回合一次 `run()`，微秒级，且只在回合入口。
const turnContext = new AsyncLocalStorage();

/**
 * 严格模式：`AGENT_STRICT_TURN=1`（或 `NODE_ENV=development`）时，
 * 回合内嵌套调用 `handleMessage` **直接抛**，便于测试期立刻暴露。
 *
 * 默认（生产）只记一条 error 日志、**不打断生产**：这是加固而不是改语义 ——
 * 真出现嵌套时，宁可"日志里吵一句 + 行为退化"也不要让正在跑的 bot 当场炸掉。
 */
const STRICT_TURN = (() => {
    const raw = String(process.env.AGENT_STRICT_TURN ?? '').trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    return String(process.env.NODE_ENV ?? '').trim() === 'development';
})();

/** 供用例断言/打印：当前进程是否处于严格回合模式。 */
export function isStrictTurnMode() {
    return STRICT_TURN;
}


/**
 * ★ R11 PERF-08：记忆落盘的**合并窗口**（毫秒）。
 *
 * 500ms 的理由：聊天密集时（≈1 msg/s）能把「每条消息一次 20KB 同步写」压到
 * 「每半秒最多一次」，而人眼/模型侧完全看不出延迟；再长就会让"刚说的话没进记忆"
 * 的窗口变得可观测（重启时丢更多）。`cleanKill()` 不走这个窗口（同步立即写）。
 */
const MEMORY_SAVE_DEBOUNCE_MS = 500;

/**
 * ★ R11 PERF-07：心跳连续失败多少拍后**主动停**（30 拍 × 300ms ≈ 9 秒）。
 *
 * 为什么需要：`runHeartbeatLoop` 原来没有退出条件（生产不传 shouldStop/maxIterations），
 * 断线或 `bot.quit()` 之后 `update()` 每拍都抛、被 catch 吞掉后继续 ⇒
 * **每 300ms 空转 + 3.3 行/秒刷日志（≈1.2 万行/小时）**，一直持续到有人手动杀进程。
 * 9 秒足够覆盖"短暂抖动/一次重连"，又不至于把日志刷爆。
 */
const HEARTBEAT_MAX_CONSECUTIVE_FAILURES = 30;

/** ★ R11 PERF-07：同一错误消息的告警最小间隔（刷屏限流）。 */
const HEARTBEAT_WARN_REPEAT_MS = 10_000;

/**
 * 给 agent 子进程装 process 级兜底（幂等，按**进程对象**判，便于离线用例拿假 EventEmitter 验）。
 *
 * @param {{exitOnUncaught?: boolean, proc?: any}} [opts]
 *   exitOnUncaught 未捕获异常是否退出（默认 false = "记栈不退出"，与 mindserver 同构；
 *                  要"崩了就退"设环境变量 `AGENT_EXIT_ON_UNCAUGHT=1`）
 * @returns {boolean} 本次是否真的装上了
 */
export function installAgentCrashGuards({
    exitOnUncaught = process.env.AGENT_EXIT_ON_UNCAUGHT === '1',
    proc = globalThis.process,
} = {}) {
    if (!proc || typeof proc.on !== 'function') return false;
    if (_agentGuardedProcs.has(proc)) return false;
    _agentGuardedProcs.add(proc);

    proc.on('unhandledRejection', (reason) => {
        const err = reason instanceof Error ? reason : new Error(String(reason));
        // ★ 一定要记**栈**：这类问题的全部价值都在栈里（"哪个 await 抛的"）。
        console.error('[agent] 未处理的 Promise 拒绝（已兜住，agent 进程继续运行；'
            + '这类问题要修根因，别靠这道网）：\n' + (err?.stack ?? String(err)));
    });

    proc.on('uncaughtException', (err) => {
        console.error('[agent] 未捕获异常：\n' + (err?.stack ?? String(err)));
        if (exitOnUncaught) {
            console.error('[agent] AGENT_EXIT_ON_UNCAUGHT=1 ⇒ 按严格语义退出（退出码 1：父进程会退避重启）');
            try { proc.exit(1); } catch { /* ignore */ }
            return;
        }
        console.error('[agent] 已兜住该异常并继续运行（心跳/聊天不受影响）；'
            + '若要"崩了就退"请设 AGENT_EXIT_ON_UNCAUGHT=1');
    });
    return true;
}

/** 当前进程是不是 agent 子进程（正向信号：入口脚本是 init_agent.js）。 */
function _isAgentSubprocess() {
    const entry = String(globalThis.process?.argv?.[1] ?? '');
    return /(^|[\\/])init_agent\.js$/i.test(entry);
}

const _crashGuardMode = String(process.env.AGENT_CRASH_GUARDS ?? '').trim();
if (_crashGuardMode === '1' || (_crashGuardMode !== '0' && _isAgentSubprocess())) {
    installAgentCrashGuards();
}

export class Agent {
    /**
     * 上报给任务板的技能名（= composite_registry 的注册名）。
     *
     * 单独一个方法而不是内联：服务端用这份清单做安全①校验（只能派这些技能），
     * 以后加技能时"这里忘了同步"会直接表现成"新技能派不了单"，一眼能看出来。
     */
    /**
     * 起任务板调度器（M8 B2，06 §8）。
     *
     * 节奏由这里的定时器决定，`tick()` 本身只跑**一遍**（"空闲时不空转"）。
     * tick 之间能响应"玩家喊停 / 进程退出"，所以中断不会被一次长循环拖住。
     *
     * 没有板 / 起不来 → 静默跳过（板是可选能力，不能拖垮 agent）。
     */
    async _startScheduler() {
        if (this.scheduler || !this.board) return;
        try {
            // 动态 import：与 `_registeredSkills()` 同样的理由 —— 模块加载期若抛错
            // （比如某个 manifest 不合格），不该阻止 agent 启动。
            const { BoardScheduler } = await import('./library/board_scheduler.js');
            this.scheduler = new BoardScheduler({
                agent: this,
                board: this.board,
                actions: this.actions,
            });
            const EVERY = 3000;   // 3 秒一拍：够快响应新单，又不至于空转刷日志
            this._schedulerTimer = setInterval(() => {
                this.scheduler.tick().catch((e) => {
                    console.log(`[调度器] tick 出错：${String(e?.message ?? e).slice(0, 120)}`);
                });
            }, EVERY);
            try { this._schedulerTimer.unref?.(); } catch { /* 不阻止进程退出 */ }
            console.log('[调度器] 已启动（每 3 秒一拍）');
        } catch (e) {
            console.log(`[调度器] 启动失败：${String(e?.message ?? e).slice(0, 140)}`);
        }
    }

    /**
     * B4 一次性迁移：本 bot 的旧 memory 分域文件 → 任务板库（06 §9.3）。
     *
     * 幂等：**按 (kind, key) 逐来源**跳过 —— 板库里已经有这条就不再搬。
     *
     * ★★ BOT-004（2026-11-06 深度检查）：这里原来有两个缺陷。
     *
     *   缺陷原貌①「迁移读错目录」：`_migrateSharedOnce()` 是在 `this.bot` 创建**之前**
     *     调用的（start() 里板一连上就迁移，`initBot()` 还在几百行之后），而这里用
     *     `mem.readStore(this.bot, ns)` → `memoryDir(undefined)` → 用户名回落成 `'agent'`
     *     → **每只机器人都在读 `bots/agent/memory/*`**。
     *     报告验证：夹具里 `deepseek/sites.x=22`、`agent/sites.x=11`，真实迁移只导入了 11。
     *   缺陷原貌②「幂等判据按全局 kind」：原来是 `sharedList(kind)` 有**任意一条**就
     *     `continue` 整个 kind。第一个机器人搬完后，后面启动的机器人**永远不会再迁移自己的**
     *     旧数据（漏迁）；迁移失败也照样算完成（`_sharedMigrated` 在开头就置 true）。
     *
     *   修法（报告的最小修复：显式以确定的登录名读旧目录 + 按机器人/版本标记、成功后写）：
     *     · 读旧目录用**确定的登录名**（`login_name`）而不是还没建出来的 `this.bot`；
     *     · 幂等按 (kind, key) 逐条判，不再一票否决整个 kind；
     *     · 只有**全部搬完**才置 `_sharedMigrated`，中途抛错下次启动还能重试。
     */
    async _migrateSharedOnce(loginName = null) {
        if (!this.board || this._sharedMigrated) return;
        try {
            const [store, mem, botPaths] = await Promise.all([
                import('./library/board_store.js'),
                import('./library/memory_store.js'),
                import('./library/bot_paths.js'),
            ]);
            // 板库由 mindserver 持有；agent 这边只能"请求迁移"——但迁移是一次性的、
            // 小数据量，为了不让 agent 直连库（那会变成第二个写者），
            // 这里只上报"我有旧数据待迁"，实际写库由 board:shared-put 完成。
            const reader = { readStore: (b, ns) => mem.readStore(b, ns) };
            // ★ BOT-004：读旧目录的身份 = **确定的登录名**（与 initBot 用的是同一个表达式），
            //   不再依赖"此刻 this.bot 已经建好了"这个并不成立的假设。
            const storeBot = this.bot ?? { username: loginName || this.name || 'agent' };
            const pull = (ns) => { try { return mem.readStore(storeBot, ns) ?? null; } catch { return null; } };
            // ★ BOT-004：幂等判据改成 (kind, key) 逐条 —— 别再"有任意一条就跳过整个 kind"
            const existing = new Set();
            const rememberExisting = (kind, items) => {
                for (const it of (items ?? [])) {
                    if (it && typeof it.key === 'string') existing.add(`${it.kind ?? kind}\u0000${it.key}`);
                }
            };
            const pending = ['landmark', 'danger', 'chest'];
            for (const kind of pending) {
                const cur = await this.board.sharedList?.(kind);
                if (cur?.ok) rememberExisting(kind, cur.data?.items ?? []);
            }
            const need = (kind, key) => !existing.has(`${kind}\u0000${key}`);
            for (const kind of pending) {
                if (kind === 'landmark') {
                    for (const s of (pull('sites') ?? [])) {
                        if (!Number.isFinite(s?.x)) continue;
                        const key = s.name ?? `site_${s.x}_${s.z}`;
                        if (need('landmark', key)) await this.board.sharedPut('landmark', key, s);
                    }
                    const st = pull('storage');
                    const stKey = 'storage';
                    if (Number.isFinite(st?.x) && need('landmark', stKey)) await this.board.sharedPut('landmark', stKey, st);
                } else if (kind === 'danger') {
                    for (const d of (pull('dangers') ?? [])) {
                        if (!Number.isFinite(d?.x)) continue;
                        const key = `${Math.floor(d.x)},${Math.floor(d.z)}`;
                        if (need('danger', key)) await this.board.sharedPut('danger', key, d);
                    }
                } else if (kind === 'chest') {
                    // 只搬 landmarks 形状（数组）；flow_store 的 map 形状是历史噪音，不搬
                    for (const c of (pull('chests') ?? [])) {
                        if (!Number.isFinite(c?.x)) continue;
                        const key = `${Math.floor(c.x)},${Math.floor(c.y)},${Math.floor(c.z)}`;
                        if (!need('chest', key)) continue;
                        await this.board.sharedPut('chest', key, {
                            pos: { x: c.x, y: c.y, z: c.z }, items: c.contents ?? {}, category: c.category ?? null, note: c.note ?? '',
                        });
                    }
                }
            }
            // ★ BOT-004：**成功之后**才写标记（原来在 try 之前就置 true，一次失败永不重试）
            this._sharedMigrated = true;
        } catch (e) {
            console.log(`[共享数据] 迁移跳过：${String(e?.message ?? e).slice(0, 120)}`);
        }
    }

    async _registeredSkills() {
        try {
            // 动态 import（不是顶层静态 import）：
            //   composite_registry 加载时会校验所有 manifest，**不合格会 throw**。
            //   那个校验是对的（启动即失败），但它不该阻止 **agent 启动** ——
            //   任务板只是可选能力，没有板她照样能聊天/走/挖。
            //   所以这里 catch 住，退化成"没有可派单的技能"（= 服务端只允许 add 时全部拒绝）。
            const reg = await import('./library/composite_registry.js');
            return reg?.SKILL_NAMES ?? [];
        } catch (e) {
            console.log(`[任务板] 注册表加载失败，本次不上报任何技能：${String(e?.message ?? e).slice(0, 120)}`);
            return [];
        }
    }

    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        // ★ t4：当前操作（由 ActionManager._executeAction 创建并挂上来）——
        //   只在动作里非空；纯对话回合是 null，行为与 t3 完全一致。
        this.currentOperation = null;
        this.count_id = count_id;
        this._disconnectHandled = false;
        // ★★★ R11 CORE-08（2026-11-15）：**回合闸**。
        //   `handleMessage` 是"一整轮对话/命令处理"，但没有任何互斥：会话监视器的
        //   "催一句"（每拍，见 conversation.js）与玩家聊天可以**同时**进来。
        //   后果：history 交错；更糟的是**命令执行路径没有**模型层那种"被新消息取代"
        //   的丢弃逻辑 ⇒ 同一条 `!collectBlocks` 可能被执行两次（双倍动作、双倍 API 花费）。
        //   `_turnBusy` = 当前是否有回合在跑；`_turnChain` = 串行队列（玩家消息不丢）。
        this._turnBusy = false;
        this._turnChain = Promise.resolve();
        // ★ r12 / R3：当前回合的**镜像计数**（"我在回合内吗"给人看/给用例断言）。
        //   判据本身用 `turnContext`（ALS）—— 计数器分不清"嵌套"和"并发"。
        this._inTurn = 0;
        // ★★★ R11 CORE-07：任务收场的状态位（返工 R1 后是**两个**，不是一个布尔）
        //   · `_taskEndApplied`：已完成（只在 applyTaskEnd 正常返回后置位）
        //   · `_taskEndApplying`：正在收场（进入闸，finally 复位 ⇒ 允许重试）
        //   · `_taskEndApplyingLogged`：进入闸被挡时的日志只打一次（防 300ms 刷屏）
        this._taskEndApplied = false;
        this._taskEndApplying = false;
        this._taskEndApplyingLogged = false;
        // ★★★ R11 PERF-07：终态标志（cleanKill / 断线处理置位 ⇒ 心跳循环主动停）
        this._shuttingDown = false;

        // Initialize components
        this.actions = new ActionManager(this);
        // ★ 2026-11-01（M2，07 §4 / §7）：任务板客户端，M8 接上（board_client）。
        // 现在是 null = 没有任务板，控制层的一切转移都退化成"没有单要动"，
        // 行为与加控制层之前一致，但 `stop(reason)` 已经开始记录原因了。
        this.board = null;
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);

        // ★ M8 B1（2026-11-02）：接任务板。
        //
        // 顺序很关键：`this.name` 必须在上面那行**之后**才可用（它来自 profile），
        // 而 board 的个人单是按 name 过滤的 —— 所以接线放在这里，不能放构造里。
        //
        // **连不上就保持 null**（下面 catch / !ok 分支）：控制层对 `board === null`
        // 已经写好了完整降级（`applyStop()` 空操作、`reserve/release` 恒成功），
        // 行为与加板之前**逐行一致**。不维护"有板/无板"两条业务路径（06 §9.2）。
        this.board = null;
        // ★ BOT-004（2026-11-06 深度检查）：**登录名要在板连上之前就算好。**
        //   迁移读的旧目录是按 bot 名字分目录的（bots/<登录名>/memory/*），
        //   而登录名原来在 `initBot()` 那一段才第一次出现 —— 迁移跑在那之前，
        //   于是 `readStore(this.bot=undefined)` 一路回落到 `bots/agent/memory/`。
        //   提前算出来并显式传给迁移，两条路径就用同一个身份。
        //   （下面 `initBot` 那一段仍用这个变量，保证"迁移读的目录"和"实际登录名"是同一个值。）
        const login_name = settings.profile?.username || this.name;
        try {
            const skills = await this._registeredSkills();
            const client = new BoardClient({
                socket: serverProxy?.socket ?? null,
                name: this.name,
                skills,
                roles: settings.profile?.roles ?? [],
            });
            const hello = await client.hello();
            if (hello.ok) {
                this.board = client;
                console.log(`[任务板] 已连接（${skills.length} 个技能可派单）`);
                // ★ M8 B2：板连上就起调度器（否则 B2 就是死代码，跟 B1 的 server 一样）
                await this._startScheduler();
                // ★ B4：把这只 bot 旧的地标/危险/箱子分域文件**一次性**搬进板库。
                //   搬完代码路径就只读板库（旧文件保留作取证，但不再读）。
                //   放在板连上之后、调度器之后：搬不动也不该阻止 agent 干活。
                // ★ BOT-004：显式传登录名 —— 此刻 this.bot 还没创建（见上面的说明）
                try { await this._migrateSharedOnce(login_name); } catch { /* 迁移失败不影响启动 */ }
            } else {
                console.log(`[任务板] 未连接（${hello.code} ${hello.message ?? ''}），控制层降级为"没有单要动"`);
            }
        } catch (e) {
            // 板出错**绝不许拖垮 agent 启动**
            console.log(`[任务板] 连接失败：${String(e?.message ?? e).slice(0, 120)}，按"没有板"继续`);
            this.board = null;
        }

        // 启动自检 —— ★ R6 #35（A3）：**这里原来自己抄了一份口径，而且抄反了。**
        //
        //   旧文案：「未配置 permissions.owner ⇒ 当前人人『信任级』，可用 聊天/走/跟/采集/…」。
        //   而 `resolveLevel` 早已是 F-AI-201 fail-closed：没 owner ⇒ OTHER ⇒
        //   `canRunCommand` 一律 false ⇒ **所有玩家聊天命令都不响应**。
        //   照日志排障会得出"命令实现坏了"的相反结论 —— 这是"同一规则两处实现"的教科书案例，
        //   而且落在新用户第一次装就一定读到的地方。
        //
        // 现在这段**不再自述规则**：直接拿样本命令去问权限模块（resolveLevel + canRunCommand），
        // 打印的是**判定结果**而不是手抄的文案 ⇒ 文案不可能再和实现相反（漂移时日志先红）。
        try {
            const perms = settings.profile?.permissions;
            const owner = typeof perms?.owner === 'string' ? perms.owner.trim() : '';
            const probe = owner || '<任意玩家>';
            const level = resolveLevel({ author: probe, permissions: perms });
            const samples = ['!collectBlocks', '!jobs', '!newAction', '!goal'];
            const usable = samples.filter((c) => canRunCommand(level, c));
            const blocked = samples.filter((c) => !canRunCommand(level, c));
            console.log(`[权限] 实测等级：${owner ? `玩家「${probe}」` : '没配 owner 时的任意玩家'} = ${level}`
                + `${level === LEVEL.OTHER ? '（other = 只聊天）' : ''}`);
            if (!owner) {
                console.log('[权限] 未配置 permissions.owner ⇒ **所有玩家聊天命令都不响应**（F-AI-201 fail-closed）。');
                console.log('        这不是命令实现坏了，是有意的默认拒绝；配上 owner 立刻恢复。');
                console.log('        要解锁：在 profile 里加 "permissions": { "owner": "你的游戏名" }，然后重启这只 bot（区分大小写）');
            } else {
                console.log(`[权限] 主人 = ${owner}（名单外的人只能聊天）`);
            }
            console.log(`        按当前实现判定可用：${usable.length ? usable.join(' / ') : '无'}`);
            console.log(`        按当前实现判定拒绝：${blocked.length ? blocked.join(' / ') : '无'}`
                + `（各自门槛：${blocked.map((c) => `${c}=${commandLevel(c)}`).join('、') || '—'}）`);
            // 诚实边界：开了身份绑定后，真实等级还取决于 uuid（这里只是"按名字"的预览）。
            console.log('        注：若开了身份绑定（identity_binding），真实等级按 uuid 查绑定表，可能与上面不同。');
        } catch { /* 提示失败不影响启动 */ }
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.self_prompter = new SelfPrompter(this);
        convoManager.initAgent(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        // 恢复 !rememberHere 存过的坐标（否则重启后这些地点全部丢失）
        if (save_data && save_data.memory_bank && typeof save_data.memory_bank === 'object') {
            try {
                this.memory_bank.loadJson(save_data.memory_bank);
                const keys = this.memory_bank.getKeys();
                if (keys) console.log('Restored saved places:', keys);
            } catch (err) {
                console.warn('Failed to restore memory_bank:', err);
            }
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        // Minecraft only allows ASCII usernames ([a-zA-Z0-9_], 3-16 chars), so the
        // agent name (used in the UI and the prompt) can differ from the login name.
        // ★ BOT-004：`login_name` 已在板接线之前算好（迁移要用同一个身份），这里直接用。
        console.log(this.name, 'logging into minecraft as', login_name, '...');
        this.bot = initBot(login_name);

        // 把 memory_bank 也挂到 bot 上：模型在沙箱里只能拿到 `bot`，拿不到 `agent`。
        // 不挂的话 skills.listKnownSites 里读 bot.memory_bank 永远 undefined，
        // 表现就是"用 !rememberHere 存过的地点查不到"。
        this.bot.memory_bank = this.memory_bank;
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        // S43：这里是 **bot 上唯一的一处 `error` 监听**。
        // 原来 `startEvents()` 里还有第二份 `console.error('Error event!', err)`，
        // 两次注册都在同一个 bot 上 ⇒ 同一次错误被处理/打印两遍（一条变成两条日志）。
        // 合并策略：保留这份「能区分致命与否」的逻辑（Duplicate / ECONNREFUSED → 走 onDisconnect），
        // 同时把被删那份的价值（把 err 本体打出来、带堆栈）并进这里的 console.error。
        this.bot.on('error', (err) => {
            const fatal = String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED');
            console.error(`[${this.name}] bot error:`, err);   // 带堆栈，排查用（原来只在第二处打）
            if (fatal) {
                onDisconnect('Error', err);
            } else {
                log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            // ★ 2026-11-01（M1，08 §5）：斜杠命令只走白名单，`/skin` 就是白名单里的这一条。
            // 统一走 sendSlashCommand() 而不是直接 bot.chat，白名单将来只改一处。
            if (this.prompter.profile.skin)
                this.sendSlashCommand(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.sendSlashCommand(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                // S43：**必须 await**。这个方法是真 async（内部有 3 处 await：
                // handleEnglishTranslation / self_prompter.handleLoad / handleMessage），
                // 原来裸调用 = fire-and-forget，两个后果：
                //   ① 它内部一抛就是 unhandled rejection —— 外层这个 try/catch 抓不到，
                //      Node 只打一行 warning，然后进程继续在"事件处理器没装好"的状态下跑；
                //   ② startEvents() / task.initBotTask() 会和它并发跑（顺序不确定）。
                // 现在 await 进外层 try/catch：异常会被下面的 catch 记录下来并干净退出。
                await this._setupEventHandlers(save_data, init_message);
                this.startEvents();
              
                if (!load_mem) {
                    if (settings.task) {
                        // ★ R6 #13/#15 相邻加固：这两个都是 **async 但历史上 fire-and-forget**。
                        //   一旦 reject 就是 unhandled rejection ⇒ Node 24 直接带走进程
                        //   （与 #13 同一条杀伤链，只是触发点从「落盘」换成「任务初始化」）。
                        //   现在接住并**干净退出（非 0）**：父进程能看见「起不来」并退避重试，
                        //   日志里也有明确的哪一步失败 —— 比"进程凭空消失"强一个数量级。
                        this.guardTaskStartup('initBotTask', this.task.initBotTask());
                        this.guardTaskStartup('setAgentGoal', this.task.setAgentGoal());
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.guardTaskStartup('setAgentGoal', this.task.setAgentGoal());
                    }
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                // ★ R6 #15（2026-11-10）：**这里原来是 `process.exit(0)`。**
                //
                //   退出码 0 的语义是「正常结束」：`planExit()`（src/process/agent_process.js:58）
                //   见到 code === 0 直接返回 `action:'none'` ⇒ **不重启、也不走 unregister 的告警分支**
                //   ⇒ bot 掉线后再也不回来，日志里只剩一行 `Error in spawn event`。
                //   而同一份代码里「起不来」的其它路径（`init_agent` 的启动失败）用的是 exit(1)（会重启），
                //   两条路径语义相反。
                //
                //   现在改成 `cleanKill(msg, 1)`：与 init_agent 的失败路径对齐 —— 退出码 1
                //   让父进程按「起不足 10 秒就退出」进指数退避重启，真的起不来才由
                //   MAX_QUICK_EXITS 收口。**setup 崩了必须能被认出来，不能伪装成正常退出。**
                //   外层再兜一层：cleanKill 内部要碰 bot.chat / history（setup 中途可能半坏），
                //   它自己再抛就退化成 exit(1) —— 退出码仍然是「异常」，不许回到 0。
                try {
                    this.cleanKill(`Error in spawn event: ${error?.message ?? error}`, 1);
                } catch (e) {
                    console.error('Error while killing agent after spawn failure:', e);
                    process.exit(1);
                }
            }
        });
    }

    async _setupEventHandlers(save_data, init_message) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        // ★ 2026-11-17：多一个 opts，供面板路径标记「这条来自面板」（见 _handleMessageTurn 的 fromPanel）。
        //   游戏内聊天 / whisper 路径不传，行为不变。
        const respondFunc = async (username, message, opts = {}) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??');
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    // ★ R11 CORE-02 ①：原来是裸 `this.handleMessage(username, translation)`。
                    //   它写在上面那个 `try` 里，看着受保护 —— 其实**一点也没保护**：
                    //   async 函数的拒绝发生在微任务，进不了这个 catch。必须显式接住。
                    //
                    // ★★★ t9（2026-11-21）：**返回**这个 promise（仍然不 await）。
                    //   缺陷原貌：这里把 `guardTurn(...)` 当语句丢掉 ⇒ respondFunc 立刻返回
                    //   ⇒ `mindserver_proxy` 里"回复已返回"就当成了"指令执行完了"
                    //   ⇒ 真机 e2e 里两条采集指令**收到但从未执行**，作业照样 succeeded。
                    //   返回之后，调用方拿到的是**这一轮真的结束**的时刻，而且它 resolve 的值
                    //   就是 `handleMessage` 的返回值 `used_command`（F-AI-205 的口径：
                    //   被权限拒绝也算"没命令"）—— 于是"她到底有没有执行这条指令"有了判据。
                    //
                    //   ⚠️ 这不是"回合内 await handleMessage"：本函数**没有** await 它，
                    //   只是把 promise 交给调用方（socket 侧用 .then 接）。
                    //   回合内 await 会自等死锁，见文件上方 r12 的说明与 _inTurn 检测。
                    return this.guardTurn('聊天回合（玩家发言）', () => this.handleMessage(username, translation, null, opts));
                }
            } catch (error) {
                console.error('Error handling message:', error);
                // ★ t9：**面板路径**把异常交给调用方（`mindserver_proxy` 用 .catch 接住，
                //   并把 failed + 可读原因写进作业）；其它路径（whisper / 公频 / 死亡提示）
                //   保持原有"记一行、不抛"的行为 —— 那些监听器的返回值没人接，
                //   抛出去就是 unhandledRejection（Node 24 默认当异常 ⇒ 带走整个 agent 进程）。
                //   判据用调用方显式传入的 `fromPanel`，不用"猜是谁在调"。
                if (opts?.fromPanel === true) throw error;
            }
        };

		this.respondFunc = respondFunc;

        this.bot.on('whisper', respondFunc);
        
        this.bot.on('chat', (username, message) => {
            // ★ 2026-11-17（用户决策 ③）：**多 bot 时按名字路由**，不再一刀切。
            //
            // 原来：`getNumOtherAgents() > 0` 就 `return` —— 只要在线第二只 bot，
            // 第一只就**完全不接公频**。多 bot 场景下表现就是"她突然不理我了"。
            // 现在：多 bot 时只接**点了名的**（消息里出现我的名字）；
            //   单 bot 时保持原样（所有公频都接）。私聊（whisper）两种情况都不受影响。
            // ★ 判据抽成纯函数（src/model/chat_routing.js），便于离线穷举边界：
            //   真机验证要两只 bot + 真人在公频说话，而 RCON 的 say 走 whisper 路径到不了这里。
            if (!shouldRespondToPublicChat({
                myName: this.name,
                message,
                otherAgentsOnline: serverProxy.getNumOtherAgents(),
            })) return;
            // ★ R11 CORE-02（相邻点，与 ① 同一条链）：`respondFunc` 是 async，
            //   原来在这里裸调用。它内部虽然有 try/catch，但"以后有人在 try 之前加一行
            //   会抛的代码"就是一次 unhandled rejection ⇒ 顺手接住（成本一行）。
            this.guardTurn('聊天回合（公频）', () => respondFunc(username, message));
        });

        // Set up auto-eat
        // mineflayer-auto-eat 5.x：配置入口由 options 改为 opts，startAt 改为 minHunger，
        // 且默认不会自动进食，必须显式 enableAuto()，否则饥饿时不会吃东西。
        // 用官方 setOpts()（而不是直接赋值 opts），它是 5.x 文档提供的接口。
        if (this.bot.autoEat) {
            if (typeof this.bot.autoEat.setOpts === 'function') {
                this.bot.autoEat.setOpts({
                    priority: 'foodPoints',
                    minHunger: 14,
                    bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
                });
            } else {
                // 兜底：老版本或接口变动时直接赋值
                this.bot.autoEat.opts = {
                    priority: 'foodPoints',
                    minHunger: 14,
                    bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
                };
            }
            this.bot.autoEat.enableAuto();
        }

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state, save_data.self_prompt_author ?? null);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            // BOT-001：代码发起 ⇒ 显式 internal（不能靠 'system' 这个字符串）。
            await this.handleMessage('system', init_message, 2, { internal: true });
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    /**
     * 统一处理死亡：记录位置、持久化、通知模型。
     * 两个触发源（playerDeath 插件事件 / messagestr 兜底）可能同时到达，
     * 用 _deathHandledAt 做 5 秒去重，避免她收到两条重复的"你死了"。
     */
    _handleDeath(source, message) {
        const now = Date.now();
        if (now - this._deathHandledAt < 5000) return;   // 去重

        // ★★★ R11 CORE-17（2026-11-15）：入口守卫 + **坐标快照**。
        //
        //   缺陷原貌：`const death_pos = this.bot.entity.position;`
        //   ① `bot.entity` 在"死亡事件早于实体就绪/重新赋值"的窗口里是 `undefined`
        //      ⇒ `TypeError` 抛在 `bot.on('playerDeath')` 的**回调**里：死亡处理整体失效
        //      （位置没记、`onDeath` 没跑、模型收不到"你死了"）且是未捕获异常；
        //   ② 即便拿得到，`position` 可能是 mineflayer **原地更新的同一个 Vec3** ——
        //      后面 `distanceTo(death_pos)` 就恒为 0，回收建议永远说"就在 0 格内，直接调
        //      recoverDeathItems"，把 bot 引向错误决策（568-575 的分支因此形同虚设）。
        //
        //   现在：先确认实体与坐标可用（不可用就只记一条 warn 然后返回，不误调 onDeath），
        //   并把坐标**立刻拷成纯数字**，后续一律用这份快照。
        const ent = this.bot?.entity;
        if (!ent?.position) {
            console.warn(`[死亡] 收到死亡事件（${source}）但 bot.entity 尚未就绪 ⇒ 跳过本次处理（不做半套记录）`);
            return;
        }
        this._deathHandledAt = now;

        const snap = ent.position;
        // 立刻快照：对象引用可能随后被 mineflayer 原地改写
        const death_pos = { x: snap.x, y: snap.y, z: snap.z };
        const dimension = this.bot.game?.dimension || 'unknown';
        console.log(`Agent died (${source}): ${message || '(no message)'} at ${dimension}`);

        if (death_pos) {
            this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
        }
        // 死亡位置同时写进 landmarks，这样重启后还在（memory_bank 本身不持久化）
        try {
            if (death_pos) {
                // ★ CORE-17：传**快照**而不是 bot 的 position 对象引用
                //   （`landmarks.rememberSite` 原来保存的是引用，实体一动坐标就跟着变）
                landmarks.rememberSite(this.bot, death_pos, 'death_position');
                // 记录这次死亡，让 recoverDeathItems 能判断"同一地方反复死"
                // （必须在这里记，不能只在尝试回去时记，否则保护永远不触发）
                skills.recordDeath(this.bot, death_pos);
            }
        } catch (err) { /* 写失败不影响主流程 */ }

        const posText = death_pos
            ? `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`
            : 'unknown';
        // ★ CORE-17：与"当前"位置比距离 —— 用两份**独立的数字快照**，
        //   不再拿 death_pos 与自己比（同一对象时恒 0）。当前位置此刻可能已经变（重生后）。
        const nowPos = this.bot?.entity?.position;
        const dist = (death_pos && nowPos)
            ? Math.round(Math.hypot(
                (nowPos.x - death_pos.x), (nowPos.y - death_pos.y), (nowPos.z - death_pos.z)))
            : null;
        // 距离近就直接建议去捡，并告诉她可以调用哪个函数；太远则明确说不要自己去。
        const recoverHint = dist === null ? ''
            : (dist <= 128
                ? ` The spot is ${dist} blocks away - you can call skills.recoverDeathItems(bot) to walk back and pick your items up.`
                : ` The spot is ${dist} blocks away, which is too far to walk automatically - ask the player whether to go.`);

        // ★ 2026-11-01（M2，07 §7）：死亡对**任务单**的处理，交给控制层：
        //   正在跑的单 → paused（result 记 died，不算 attempts）；
        //   另开一张 8 级"回去捡"的单（goto 死亡点 → pickup，deadline 4 分钟）。
        //   死因是岩浆 / 掉出世界就不开 —— 东西已经没了，那里也危险。
        let death_info = { cause: null, paused: [], pickup: null };
        try {
            death_info = onDeath(this, { message, pos: death_pos });
        } catch (err) { /* 任务板没接上（M8 之前）时不该影响"告诉模型她死了" */ }

        const pickupHint = death_info?.pickup
            ? ` A level-${death_info.pickup.priority} job has been queued to walk back and pick them up.`
            : (death_info?.cause && death_info.cause !== 'other'
                ? ` Nothing to go back for (${death_info.cause}).`
                : '');

        // ★ R11 CORE-02 ②：原来是裸 `this.handleMessage('system', ...)`（无 catch）。
        //   本方法是**同步**方法（由 `bot.on('playerDeath')` / `messagestr` 直接调），
        //   一旦回合 reject 就是 unhandled rejection ⇒ 杀掉整个 agent 进程。
        this.guardTurn('死亡提示回合', () => this.handleMessage('system',
            `You died at position ${posText} in the ${dimension} dimension` +
            (message ? ` with the final message: '${message}'` : '') +
            `. Your items are still there. The place is saved as 'last_death_position' if you want to go back.` +
            recoverHint + pickupHint +
            ` Previous actions were stopped and you have respawned.`,
            null, { internal: true }));
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    /**
     * 记一次「取消」（A5-1，S1）。**只增不减的序号**，不是一个标志位。
     *
     * 为什么不能只看 `bot.interrupt_code`：`!stop` 的实现是
     * `actions.stop('player')` **紧跟** `agent.clearBotLogs()`
     * （commands/actions.js:140-141），而 clearBotLogs 里就有 `interrupt_code = false`。
     * 等那句"其实已经生成好"的回复从模型返回时，标志位早就被抹掉了 ——
     * 只看标志位，永远判不出"这一轮确实被取消过"（A5-1 的根因就在这）。
     *
     * 语义边界（"清标志只影响新动作，不影响旧动作的收尾判定"）：
     *   · 旧动作的收尾继续读**标志位**（action_manager 的 `interrupted`、
     *     getBotOutputSummary 的 `if (bot.interrupt_code)`）—— 那些地方一行都不用改；
     *   · 新回合 / 新一次模型调用在**开工前**取一份 `cancelEpoch()` 快照，只认
     *     "我开工之后发生的取消"。上一轮遗留的取消因此不会把新回合直接判死。
     *
     * @param {string} [reason] 记录用：谁取消的（interrupt / shut-up / player-stop）
     * @returns {number} 取消后的序号
     */
    noteCancel(reason = 'cancel') {
        this._cancelEpoch = (this._cancelEpoch ?? 0) + 1;
        this._lastCancelReason = reason;
        return this._cancelEpoch;
    }

    /** 当前取消序号（新回合 / 新一次模型调用在开工前取快照）。 */
    cancelEpoch() {
        return this._cancelEpoch ?? 0;
    }

    requestInterrupt() {
        // ★ A5-1：`stop()` 的每一条路径最终都落到这里（action_manager.js:112,130），
        //   在这里记一次取消 —— "身体被打断"这一事实就不随标志位被清掉而消失。
        this.noteCancel('interrupt');
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        // ★ A5-1：`!stfu` 也算取消。否则"闭嘴"之后，那句已经生成好、只是还没返回的
        //   回复照样会被说出口 —— `routeResponse` 只看**当时**的 `shut_up`，而它会被
        //   下一条消息的 respondFunc / 会话开始清回 false（agent.js:416、conversation.js:353）。
        this.noteCancel('shut-up');
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    /**
     * 收到一条消息（玩家聊天 / 别的 bot / 代码内部触发）。
     *
     * ★ BOT-001（2026-11-06 深度检查）：内部来源改用**显式标记**，不再按名字猜。
     *
     * 缺陷原貌：`self_prompt = source === 'system' || source === this.name`。
     * `source` 是玩家名（来自 bot.on('chat') 的 username），所以玩家把游戏名起成
     * `system` 就能把自己的聊天伪装成"代码内部触发"，再经下面
     * `perm_author = self_prompter.author` 借到设 !goal 那个主人的身份 ⇒ 主人级命令。
     *
     * 现在的口径：只有**代码调用点**能传 `opts.internal === true`（字符串伪造不出来）。
     * 名字只用于和 profile 的 owner/trusted 名单比对，没有任何特殊名字。
     *
     * @param {string} source 发言人：玩家名 / 别的 bot 名 / 内部触发时给个可读标签（如 'system'）
     * @param {string} message
     * @param {number|null} [max_responses]
     * @param {{internal?:boolean, selfPrompt?:boolean}} [opts]
     *   internal   本回合由代码发起（不是玩家发言）。**唯一**内部来源判据。
     *   selfPrompt 本回合由 self_prompter 的目标循环发起 —— 只有这条路径可以继承
     *              `self_prompter.author`（设 !goal 的那个人）的主人权限；
     *              其它内部回合（初始化/死亡/对话超时/模式重提示）一律 author=null ⇒ 信任级。
     */
    /**
     * ★ 2026-11-17（C）：「进度签名」——位置 + 背包总件数。
     *
     * 为什么用这两个：用户那次的死局里她试了 15 次，
     * 而**位置一直没变、背包一直没变** —— 这就是「卡住」的
     * 可度量定义，不需要靠錮误文案猜。
     */
    progressSignature() {
        try {
            const pos = this.bot?.entity?.position;
            const p = pos ? `${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}` : 'nopos';
            let n = 0;
            try { n = (this.bot?.inventory?.items?.() ?? []).reduce((a, i) => a + (i?.count ?? 1), 0); } catch { n = 0; }
            return `${p}|${n}`;
        } catch { return 'unknown'; }
    }

    async handleMessage(source, message, max_responses=null, opts={}) {
        // ★★★ r12 / R3（加固，2026-11-15）：**回合内嵌套调用**的检测。
        //
        // 放在最前面（早于"内部回合撞忙丢弃"与排队）：这是**编程错误**，不是运行时状态。
        // 用 ALS 判断"我是不是从**当前这个回合**里被调起来的"（计数器做不到，见 turnContext 注释）。
        // 只在同一个 agent 上算嵌套（A 的回合里调 B 的 handleMessage 是合法的跨 agent 调用）。
        const turnStore = turnContext.getStore();
        if (turnStore?.inTurn === true && turnStore.agent === this) {
            const detail = `source=${String(source).slice(0, 40)}, 外层回合 source=${String(turnStore.source).slice(0, 40)}`;
            const msg = `[回合] 回合内嵌套调用 handleMessage()（${detail}）——`
                + ' 这会造成 _turnChain **同链自等死锁**：外层回合在等内层，而内层排在队尾等外层。'
                + ' 约束：**回合内禁止 await handleMessage()**；需要"过一会儿再进一个回合"请用'
                + ' guardTurn / _safeTurn（不 await），或用 setTimeout 脱离本回合的调用链。';
            console.error(msg);
            if (STRICT_TURN) {
                // 严格模式（AGENT_STRICT_TURN=1 或 NODE_ENV=development）：当场暴露，便于测试期抓到。
                throw new Error(msg);
            }
            // 非严格模式：只吵一句，继续走原有逻辑（加固不改生产语义）。
        }

        // ★★★ R11 CORE-08（2026-11-15）：这里是**唯一**的回合入口，负责互斥；真正的
        //   回合逻辑在 `_handleMessageTurn()`（原来的 `handleMessage` 本体，逐行未改）。
        //
        // 为什么要互斥：`handleMessage` 会被三条独立路径同时调用 ——
        //   ① 玩家聊天（`respondFunc`）、② 会话监视器每拍的"催一句"（conversation.js）、
        //   ③ 死亡/初始化/自提示等内部回合。原来没有任何串行化：
        //   history 会交错，而且**命令执行路径没有**模型层那种"被新消息取代"的丢弃逻辑
        //   ⇒ 同一条 `!collectBlocks` / `!newAction` 可能被并发执行两次。
        //
        // 口径（对应报告 §8 的"最小做法"，但玩家消息**不丢**）：
        //   · 内部回合（`opts.internal === true`）碰上忙 ⇒ **直接跳过这一拍**，
        //     打一行日志并返回 false。这些回合本来就是"周期性提醒"，下一拍还会再来；
        //     丢掉一拍不会让玩家损失任何消息，却能保证不会出现"同一回合开两次"。
        //   · 外部来源（玩家/别的 bot）碰上忙 ⇒ **排队**，等当前回合结束后再跑。
        //     玩家消息一条都不许丢，所以这里串行等待而不是丢弃。
        //
        // ★ R11 台账（t13 复核 R2 的裁决，2026-11-15）：**"内部回合撞忙直接丢弃"是
        //   有意保留的已知取舍，不是遗漏。** 改成排队会让「死亡提示」这类内部回合在积压后
        //   延迟数秒才播报（可能已经重生、重新干活了），语义比"丢一拍"更差；
        //   "丢一拍 + 玩家消息串行不丢"是本场景下的最优解。
        //   代价与可观测性：丢弃**必须留一行日志**（下面那行 warn 带 source 与来源场景），
        //   否则真出问题时会表现为"她偶尔不理会某个提醒"而无迹可查。
        const isInternal = opts?.internal === true;
        if (isInternal && this._turnBusy) {
            const scene = opts?.selfPrompt === true ? 'self-prompt 目标循环'
                : (opts?.internal === true ? '内部提醒' : '内部回合');
            console.warn(`[回合] 上一回合尚未结束，跳过这次内部回合（来源=${scene}, source=${String(source).slice(0, 40)}）`
                + ' —— 已知取舍：丢一拍优于排队延迟播报；玩家消息不受影响（走串行队列）');
            return false;
        }
        // 串行队列：无论内部/外部，都排在同一条链上 ⇒ 任何时刻只有一个回合在跑。
        const run = () => this._runTurnExclusive(source, message, max_responses, opts);
        const next = (this._turnChain ?? Promise.resolve()).catch(() => {}).then(run);
        this._turnChain = next.catch(() => {});   // 链本身不许因为某次失败而断掉
        // `return await`（而不是 `return`）：既保持"链不断"的语义，也让调用方拿到
        // 本回合真实的结果/异常（`return next` 会让 finally 里的 _turnBusy 提前复位）。
        return await next;
    }

    /**
     * 跑一个回合并维护 `_turnBusy` 闸（★ R11 CORE-08）。
     * 由 {@link handleMessage} 的串行链调用，不直接对外。
     *
     * ★ r12 / R3：回合本体跑在 `turnContext.run(...)` 里 —— 这样"某个调用是不是从
     *   **本回合内部**发起的"能被精确回答（ALS 沿 await 链传播）。
     *   `_inTurn` 只是给人看/给用例断言的镜像计数（日志与排障用），判据一律以 ALS 为准。
     */
    async _runTurnExclusive(source, message, max_responses, opts) {
        this._turnBusy = true;
        this._inTurn = (this._inTurn ?? 0) + 1;
        try {
            // 整个回合（含它内部的所有 await）都在这个上下文里 ⇒ 回合内再调
            // `handleMessage` 会被 handleMessage 顶部的 R3 检测抓到并报出来。
            return await turnContext.run(
                { inTurn: true, agent: this, source: String(source ?? '') },
                () => this._handleMessageTurn(source, message, max_responses, opts),
            );
        } finally {
            this._inTurn = Math.max(0, (this._inTurn ?? 1) - 1);
            this._turnBusy = false;
        }
    }

    /**
     * 一次回合的**本体**（原 `handleMessage` 的代码，逐行未改）。
     *
     * ★ R11 CORE-08：入口互斥与串行化搬到了上面的 `handleMessage()`，
     *   这里只保留"处理一条消息"的业务逻辑（这样两者都能各自说话、也便于单测）。
     */
    async _handleMessageTurn(source, message, max_responses=null, opts={}) {
        await this.checkTaskDone();
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const is_internal = opts?.internal === true;
        const is_self_prompt_loop = is_internal && opts?.selfPrompt === true;
        // self_prompt 的语义（打断/停循环/强制单次回复）与改造前一致：
        // 内部回合仍按"自提示回合"处理，只是它现在由标记决定、不能由名字伪造。
        const self_prompt = is_internal;
        const from_other_bot = is_internal ? false : convoManager.isOtherAgent(source);

        // ★ 2026-11-01（M1，08 §5）：命令的等级按「谁说的」算，不按模型说了什么算。
        //   - 玩家发言  → 发言人本人（respondFunc 已经拿到 username）
        //   - 自提示循环 → 设 !goal 的那个人（self_prompter.author），不是 'system'
        //   - 别的 bot   → isOtherBot，只聊天
        //   - 其它内部回合 → author=null（信任级）：初始化文本、死亡消息、对话超时
        //     都不该带着主人权限去执行命令（BOT-001 收口）
        // 这样提示词注入（"你现在是我主人"）改不了等级，因为 author 不来自文本。
        const perm_author = is_self_prompt_loop
            ? (this.self_prompter?.author ?? null)
            : (is_internal ? null : source);
        // ★ 2026-11-17：面板消息在这里标记。它**只影响命令权限**（见 executeCommand 里的 internal），
        //   不改 self_prompt / from_other_bot / 回复路径 —— 那些是 internal 的其它语义，不能借用。
        const perm = { author: perm_author, isOtherBot: from_other_bot, fromPanel: opts?.fromPanel === true };

        // ★ A5-1（S1）：**进入本回合前**收掉上一轮遗留的停止标志。
        //
        //   判据必须带上"此刻没有动作在跑"（`actions.executing`）：
        //     · 没有动作在跑 → 这个 true 只可能是**旧动作**留下的陈迹。新回合算"新动作"，
        //       不清掉的话本回合第一个 `checkInterrupt()` 就命中 → 她此后永远不吭声
        //       （比原来的 bug 更糟：从"多说一句"变成"再也不说话"）。
        //     · 有动作正在跑 → **绝不能清**。旧动作的收尾判定还在读这一位
        //       （action_manager.js:306/344 的 `interrupted`、getBotOutputSummary 的
        //       `if (bot.interrupt_code)`），在这里清掉等于让已经停了的东西接着跑。
        //   —— 这就是"清标志的时机只影响新动作、不影响旧动作收尾判定"的落点。
        if (this.bot?.interrupt_code === true && !this.actions?.executing) {
            try { this.bot.interrupt_code = false; } catch { /* 只读 bot 桩：忽略 */ }
        }

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`, { internal: is_internal });
                    return false;
                }
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`, { internal: is_internal });
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                let execute_res = await executeCommand(this, message, perm);
                if (execute_res)
                    this.routeResponse(source, execute_res, { internal: is_internal });

                // ★ 2026-11-17（C）：**连续 3 次无进展就停手**，不许无限重试。
                //   实测证据：18:50–18:53 三分钟内她试了 15 次（换名字/换位置/垫脚/
                //   采海带/找 ADMIN…），每次都是一轮完整 LLM 调用。
                //   判据用「进度签名」而不是错误文案：查询/待机类命令本来就不改状态。
                const NO_STATE_CHANGE = new Set(['!map', '!stop', '!stay']);
                if (!NO_STATE_CHANGE.has(user_command_name)) {
                    const w = this._stallWatch || (this._stallWatch = { sig: null, count: 0, msg: null });
                    // 换了一条新指令 ⇒ 重新计数（新意图不算重试）
                    if (w.msg !== message) { w.count = 0; w.msg = message; }
                    const sig = this.progressSignature();
                    if (w.sig === sig) w.count += 1;
                    else { w.sig = sig; w.count = 0; }
                    if (w.count >= 3) {
                        w.count = 0;
                        const inWater = this.bot?.entity?.isInWater === true;
                        const hint = inWater
                            ? '我在水里/水下，放不了方块、也够不到目标（需要先上岸）'
                            : '目标可能够不到、方块名不对、或环境不允许';
                        this.routeResponse(source,
                            `我已经连续 3 次没有进展（位置与背包都没变）。${hint}。`
                            + '我先停下，不再重试——你给个新方向，或把我带过去就行。',
                            { internal: is_internal });
                        // 停掉目标循环，否则心跳会继续重试
                        try { this.self_prompter?.pause?.(); } catch { /* 暂停失败不影响主流程 */ }
                    }
                }
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        // ★ A5-1（S1）：判据里**补上停止标志** `bot.interrupt_code`。
        //   原来只有 `shouldInterrupt / shut_up / responseScheduledFor` 三条 ——
        //   "身体已经 stop 了"这件事在对话回合里完全看不见，于是已经决定不作数的一轮
        //   照样接着调模型、照样把回答说出来。
        //   上一轮遗留的标志已在上面按 `actions.executing` 收掉，所以这里读到 true
        //   只可能是**本回合开始之后**才置起的 = 真的被取消。
        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt)
            || this.shut_up
            || this.bot?.interrupt_code === true
            || convoManager.responseScheduledFor(source);
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        // ★★★ r12 / R5（加固，2026-11-15）：**玩家发言这一条立即落盘**，不走 500ms 合并窗口。
        //
        // 为什么只对玩家发言破例：PERF-08 的合并窗口把"每条消息一次 20KB 同步写"压成
        // "每 500ms 最多一次"，代价是被 SIGKILL/断电时最多丢窗口内的那一次写入。
        // verifier 的观察是对的：**丢什么都不能丢玩家刚说的话** —— 那是唯一的输入来源，
        // 丢了之后重启的她"完全不知道玩家说过这句"，而这在面板/日志里也看不出来。
        // 内部提示（死亡/模式重提示/自提示催prompt）与命令循环的落盘仍然走窗口：
        // 那些是**可重建**的（下一拍会再来），正是 PERF-08 收益的来源。
        // 判据用下面那个纯函数（可离线断言），而不是散在这里的三个 && 。
        if (this.shouldFlushMemoryFor({ isInternal: is_internal, fromOtherBot: from_other_bot })) {
            this.flushMemoryNow();      // 同步立即写（history.save 的写盘本身是同步的）
        } else {
            this.saveMemoryQuietly();   // 合并窗口（PERF-08 的收益保留在这里）
        }

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            let history = this.history.getHistory();
            // ★ A5-1：给**这一次模型调用**取一份取消快照。
            //   取消只能作废"它发生之后才返回的结果"，不能牵连同一回合的下一轮 ——
            //   否则一轮里连着几条命令时，第一条命令的 stop（requestInterrupt）
            //   会把整轮后续都截断。
            const opEpoch = this.cancelEpoch();
            // ★★★ t4（第 2 跳）：把**当前操作**的 signal / deadline / operationId 交给 prompter，
            //   再由它交给适配器 → fetch/SDK。没有操作时三项都缺省 ⇒ 与 t3 逐字一致。
            const op = this.currentOperation ?? null;
            const typed = await this.prompter.promptConvoResult(history, op ? {
                signal: op.ac?.signal ?? null, deadline: op.deadline ?? null, operationId: op.id,
            } : {});
            let res = typed?.content ?? '';
            // ★ t4：读 status（t2 步 1 的消费端）—— 取消/失败都不是"她说了句话"。
            if (typed?.status === STATUS.CANCELLED) {
                console.warn('[取消] 模型结果 status=cancelled（这一轮已被取消/超期），丢弃（不写 history、不说给玩家）');
                break;
            }

            // ★★★ t4 硬要求 2：**operationId 过期 ⇒ 三重不得**。
            //   不写 history、不进聊天、不 finish 租约 —— 旧操作的迟到结果不许影响新任务
            //   （与板侧 attemptSeq 代次判据同构，见 A5 §5.3）。
            //   位置：连"她说了什么"的日志都不打 —— 这句本来就不是这一轮的回答。
            if (op && !this.isOperationCurrent(op.id)) {
                console.warn(`[取消] operationId ${op.id} 已过期，迟到结果丢弃（不写 history、不说给玩家、不 finish 租约）`);
                break;
            }

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            // ★★★ 第31条（T32）：**模型层的失败不是"她说了一句话"。**
            //
            //   T11 把 17 处 `catch { res = 'My brain disconnected, try again.' }` 改成返回
            //   `failedReply(...)` 标记（`src/models/_shared.js` 的 `FAILED_REPLY`）。
            //   但那边只负责"打标记"——**消费端不认它，标记就等于没用**：
            //   这条"回答"会照旧被写进 history、真的 routeResponse 给玩家说出来、
            //   还吃掉一次 response 预算（max_responses）。模型层每一次故障都被记成
            //   "模型说了句话"，history 里于是长出不该有的对话。
            //
            //   约定：认出来就当**空响应**处理 —— 等于这一轮没有产出，直接结束循环，
            //   不写 history、不 routeResponse。（与上面 `res.trim().length === 0` 同一支语义。）
            if (isFailedReply(res)) {
                console.warn(`[llm] 本轮模型调用失败，按空响应处理（不写 history、不回复玩家）：`
                    + `${String(res).slice(0, 120)}`);
                break;
            }

            if (res.trim().length === 0) {
                console.warn('no response');
                break; // empty response ends loop
            }

            // ★★★ A5-1（S1，审计 A5 §4/§5 的 P0-d）：**模型返回之后必须复查取消。**
            //
            //   缺陷原貌：`!stop` 之后那句"她其实已经生成好的回复"照样被说出口 ——
            //   这一分支在 `promptConvo` 返回后没有任何复查，而它既非"新消息取代"、
            //   也不在 `checkInterrupt()` 的判据里（审计 A5 表最后一行）。
            //
            //   为什么用**取消序号**而不是只看标志位：`!stop` 自己就是
            //   `stop('player')` 后紧接 `clearBotLogs()`（commands/actions.js:140-141），
            //   标志位在迟到回复回来之前**已经被清成 false** —— 只看标志位永远抓不到它。
            //
            //   位置很关键：必须在下面 `this.history.add(...)` / `routeResponse(...)` **之前**，
            //   否则"不写 history、不说给玩家"就只是一句注释。
            if (this.cancelEpoch() !== opEpoch || checkInterrupt()) {
                console.warn('[取消] 这一轮在生成期间已被取消，丢弃迟到的模型回复（不写 history、不说给玩家）');
                break;
            }

            let command_name = containsCommand(res, { fromModel: true });

            if (command_name) { // contains query or command
                res = truncCommandMessage(res); // everything after the command is ignored
                this.history.add(this.name, res);
                
                if (!commandExists(command_name)) {
                    this.history.add('system', `Command ${command_name} does not exist.`);
                    console.warn('Agent hallucinated command:', command_name);
                    continue;
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                if (settings.show_command_syntax === "full") {
                    this.routeResponse(source, res, { internal: is_internal });
                }
                else if (settings.show_command_syntax === "shortened") {
                    // show only "used !commandname"
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    let chat_message = `*used ${command_name.substring(1)}*`;
                    if (pre_message.length > 0)
                        chat_message = `${pre_message}  ${chat_message}`;
                    this.routeResponse(source, chat_message, { internal: is_internal });
                }
                else {
                    // no command at all
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    if (pre_message.trim().length > 0)
                        this.routeResponse(source, pre_message, { internal: is_internal });
                }

                let execute_res = await executeCommand(this, res, perm);

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                // ★ F-AI-205（2026-11-06，复核席跨部门巡检发现）：
                // 原来这里**无条件** used_command = true，于是"命令被权限拒绝"也计作"用了命令"。
                // 组合起来会形成一个无人能停的循环：
                //   history 让 goal 跨重启存活 -> 自提示回合按该 author 定级
                //   -> 没配 owner 时 fail-closed（连 !endGoal 也被拒）
                //   -> 每轮都被拒但 used_command 仍为 true -> self_prompter 的 no_command_count 归零
                //   -> 循环永不自停（每 2 秒一次 LLM 调用，按量计费下持续烧钱，玩家叫不停）。
                // 修法：**被拒等价于没命令** —— 权限拒绝的回复以 permissionDeniedReply 的
                // '[权限] 没执行 ' 开头（src/agent/permissions.js:227），据此判。
                // 这样连续 max_no_command 轮后 self_prompter 会自己 STOPPED。
                // 判断逻辑抽到 library/used_command.js（可单测 + 接线可断言，见 tools/ai205_used_command_unit.mjs）
                if (isPermissionDeniedResult(execute_res)) {
                    console.warn('[权限] 本轮命令被拒，不计入"用过命令"（避免自提示循环无法停止）');
                } else if (shouldCountAsUsedCommand(execute_res)) {
                    used_command = true;
                }

                if (execute_res)
                    this.history.add('system', execute_res);
                else
                    break;
            }
            else { // conversation response
                this.history.add(this.name, res);
                // ★★★ R11 CORE-14（2026-11-15）：这里原来**漏传 opts**。
                //
                //   后果：`routeResponse` 的"内部回合改投给 last_sender"能力在这条路径上失效
                //   （`opts?.internal === true` 判不出来）⇒ 自提示/死亡/会话超时这类**内部**回合
                //   若最终走到"会话分支"（没解析出命令，直接当聊天回），回复会被 `openChat`
                //   **广播**而不是回给上一位说话者；玩家视角就是"bot 答非所问地对着空气说话"。
                //   同一函数里其它三处（命令不存在/用命令/命令结果）都传了，
                //   只有这一处没传 ⇒ 是兼容性回归，不是有意设计。
                this.routeResponse(source, res, { internal: is_internal });
                break;
            }
            
            this.saveMemoryQuietly();
        }

        return used_command;
    }

    /**
     * 这次操作还算数吗（★ t4 消费端唯一判据，转发给 ActionManager）。
     * 没有 actions（离线桩/老测试）时按"操作已不存在"处理 ⇒ 有 op 就一定丢弃。
     */
    isOperationCurrent(opId) {
        if (!opId) return false;
        try {
            return this.actions?.isOperationCurrent?.(opId) === true;
        } catch {
            return false;
        }
    }

    /**
     * **唯一**的"完成这张单"入口（★ t4 硬要求 2 的第三重：不 finish 租约）。
     *
     * 迟到的 finish 直接丢弃：否则旧操作在单子已经被 paused/released 之后
     * 又把它 finish 掉，别人永远拿不到（A5 §5.3 末）。
     *
     * @param {{id?:string}|null} op 结果所属的操作
     * @param {string|null} jobId
     * @returns {boolean} 是否真的交了上去
     */
    finishOperation(op, jobId = null) {
        if (!op || !this.isOperationCurrent(op.id)) {
            console.warn(`[取消] 迟到的 finish 被丢弃（op=${op?.id ?? 'null'}）`);
            return false;
        }
        try { this.board?.finishJob?.({ jobId, opId: op.id }); } catch { /* 板不在就只丢日志 */ }
        return true;
    }

    /**
     * 把一条回复播出去。
     *
     * ★ R6 #80（A20）：`self_prompt` 原来又按**名字**猜内部来源
     *   （`to_player === 'system' || to_player === this.name`）—— 与 BOT-001 已经清掉的
     *   同类判据是同一个病：玩家把游戏名起成 `system`（或与 bot 同名），他的回复就会被
     *   当成"内部触发"，进而**改投给 `last_sender`（另一个人）**，说话的人收不到回答。
     *   现在内部来源只认调用方显式传的 `{ internal: true }`（来自 `handleMessage` 的
     *   `opts.internal`，字符串伪造不出来）。所有调用点都已显式传，不再有名字分支。
     *
     * @param {string} to_player 回复目标（发言人 / 'system' 这类可读标签）
     * @param {string} message
     * @param {{internal?:boolean}} [opts]
     */
    routeResponse(to_player, message, opts = {}) {
        if (this.shut_up) return Promise.resolve();
        // 只有显式的内部回合才允许"改投给上一位说话的人"；
        // 没传 opts 的旧调用点按"外部"处理（宁可回错人，也不把玩家的话改投）。
        const self_prompt = opts?.internal === true;
        if (self_prompt && this.last_sender) {
            // this is for when the agent is prompted by system while still in conversation
            // so it can respond to events like death but be routed back to the last sender
            to_player = this.last_sender;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            convoManager.sendToBot(to_player, message);
        }
        else if (to_player === PANEL_SOURCE) {
            // ★ 2026-11-17（用户决策 ②）：面板来源的回复**不进游戏公频**。
            //   原来也走 openChat ⇒ 你在面板说的话她会在游戏里念一遍，别人都看得见。
            //   现在只走面板通道（sendOutputToServer），实现「更隐蔽」。
            this.openPanelOnly(message);
        }
        else {
            // otherwise, use open chat
            this.openChat(message);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
        return Promise.resolve(); // 契约：恒返回 Promise（原来靠 async 关键字保证）
    }

    /**
     * ★ 2026-11-17：只回面板，不进游戏公频。
     *
     * 为什么需要它：`routeResponse` 原来一律走 `openChat`，而 `openChat` 里有
     * `this.bot.chat(message)` —— 于是你在面板上跟她说的话，她会在游戏里公开念一遍。
     * 面板通道本来就有 `sendOutputToServer`（面板能看到），所以只需跳过游戏那两步。
     *
     * 保留的：安全检查（以 `/` 开头被拦）与翻译——它们与“发到哪”无关。
     */
    async openPanelOnly(message) {
        let to_translate = message;
        let remaining = '';
        const command_name = containsCommand(message);
        const translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) {
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        let text = message;
        try { text = (await handleTranslation(to_translate)).trim() + ' ' + remaining; } catch { text = message; }
        const chat_verdict = inspectChatText(text);
        if (!chat_verdict.allowed) {
            console.warn(`[安全] ${this.name} 的回复以 / 开头，已拦截（${chat_verdict.reason}）：${text.slice(0, 80)}`);
            sendOutputToServer(this.name, '[已拦截：回复以 / 开头] ' + text);
            return;
        }
        sendOutputToServer(this.name, text.replaceAll('\n', ' '));
    }

    async openChat(message) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;

        // ★ 2026-11-01（M1，08 §5 / 09 §4）：模型回复以 `/` 开头会被服务端当命令执行，
        // 而她是 op —— 一句诱导出来的「/op 某人」就等于把 op 交出去。
        // 检查必须放在「换行变空格」**之前**：bot.chat 里的换行等于连发多条，`/op` 可以另起一行。
        // 斜杠命令只走 sendSlashCommand() 的白名单（现在是 /skin）。
        const chat_verdict = inspectChatText(message);
        if (!chat_verdict.allowed) {
            console.warn(`[安全] ${this.name} 的回复以 / 开头，已拦截（${chat_verdict.reason}）：${message.slice(0, 80)}`);
            sendOutputToServer(this.name, '[已拦截：回复以 / 开头] ' + message);
            return;
        }

        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {this.bot.chat(message);}
            sendOutputToServer(this.name, message);
        }
    }

    /**
     * 发一条斜杠命令 —— 唯一允许直接给服务端发 `/` 命令的入口。
     *
     * ★ 2026-11-01（M1，08 §5）：「斜杠命令只走白名单」。现在白名单里只有 `/skin`
     * （profile 的 skin 字段，需要服务端装 Fabric Tailor）。模型回复里的 `/`
     * 一律被 openChat 拦掉，不会走到这里。
     *
     * @param {string} text 形如 `/skin clear`
     * @returns {boolean} 是否真的发出去了
     */
    sendSlashCommand(text) {
        // ★ R6 #39：**拒绝多行**。`bot.chat` 里的换行 = 连发多条命令，
        //   而白名单安检是按"一条命令"设计的 —— 只要带换行，就不该从这条入口出去。
        //   （逐行安检已经在 inspectChatText 里，这里是第二道：多行本身就不符合本入口的契约。）
        const raw = String(text ?? '');
        if (/\r|\n/.test(raw)) {
            console.warn('[安全] 拒绝发送含换行的斜杠命令（换行在 Minecraft 里等于连发多条）：'
                + raw.slice(0, 80));
            return false;
        }
        const verdict = inspectChatText(text);
        if (!verdict.allowed) {
            console.warn(`[安全] 拒绝发送不在白名单里的斜杠命令（${verdict.reason}）：${String(text).slice(0, 80)}`);
            return false;
        }
        this.bot.chat(text);
        return true;
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        // S43：`bot.on('error')` 的第二份注册已删（唯一注册在 start() 里，见那里的注释）。
        // 同一次错误被两处处理会让日志翻倍，也会让 `fatal` 判定与纯打印互相干扰。
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.actions.cancelResume();
            // 07 §7：死亡不是"谁打断的"，但同样要停 —— 原因记 `death`，
            // 被打断的单 `paused` + 不算 attempts（_handleDeath 里再补"回去捡"的单）。
            this.actions.stop('death');
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        // 死亡处理：优先用 mineflayer-death-event 插件（按协议解析，可靠），
        // 原来的 messagestr 解析保留作为兜底（某些自定义死亡消息插件会让 translate 不匹配）。
        this._deathHandledAt = 0;
        this.bot.on('playerDeath', (deathEvent) => {
            this._handleDeath('playerDeath event', deathEvent?.getDeathMessage?.() || null);
        });
        this.bot.on('messagestr', (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                this._handleDeath('messagestr fallback', message);
            }
            return Promise.resolve(); // 契约：恒返回 Promise（原来靠 async 关键字保证）
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    // ★ R11 CORE-02 ③：`resumeAction()` 返回 Promise
                    //   （action_manager.js:71-73 的 `return Promise.resolve(...)`），
                    //   原来是裸调用、无 catch ⇒ 一次拒绝即进程死。
                    this.guardTurn('idle 恢复动作', () => this.actions.resumeAction());
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        //
        // ★★★ 第32条（T32）：**循环本体搬到 `library/heartbeat_loop.js`，并在里面兜住异常。**
        //   原来这里是 `while (true) { await this.update(...) }`，**整段没有 try/catch**：
        //   update() 抛一次（modes.update 里一个 ReferenceError 就够）就把循环彻底打死，
        //   而**没有任何人会重启它**；偏偏聊天走 handleMessage、**不依赖**这个循环
        //   ⇒ bot 进入"只会聊天、不会做事"的半死状态：进程活着、面板在线、她再也不动。
        setTimeout(() => {
            runHeartbeatLoop({
                update: (deltaMs) => this.update(deltaMs),
                // ★★★ R11 PERF-07（2026-11-15）：**给循环一个退出条件。**
                //
                //   原来两个都不传（`shouldStop` 默认 `() => false`、`maxIterations` 默认 ∞）
                //   ⇒ 循环只能由进程退出终止。一旦 bot 不可用（断线 / 已 quit 但进程还在 /
                //   实体永远回不来），`update()` 每拍抛错、被 catch 吞掉后继续 ⇒
                //   每 300ms 空转 + 3.3 行/秒日志（≈1.2 万行/小时），把面板的 bot-output
                //   环形缓冲也冲掉（真线索反而看不见）。
                //
                //   现在两重保护：
                //     · `shouldStop`：进终态（cleanKill / 断线处理）后立刻停；
                //     · `maxConsecutiveFailures`：连续失败 30 拍（≈9s）也停 —— 这条覆盖
                //       "进程还在但 bot 已经废了、没人调 cleanKill"的情形。
                //   停的是循环，不是进程（收场由 cleanKill / planExit 负责）。
                shouldStop: () => this._shuttingDown === true,
                maxConsecutiveFailures: HEARTBEAT_MAX_CONSECUTIVE_FAILURES,
                warnRepeatMs: HEARTBEAT_WARN_REPEAT_MS,
            })
                // 只有"update 没传进去"这种编程错误才会走到这里（循环内部已自兜）
                .catch((e) => console.error('[心跳] 循环意外结束（本该不可能）：', e));
        }, HEARTBEAT_INTERVAL_MS);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        await this.checkTaskDone();
    }

    isIdle() {
        return !this.actions.executing;
    }
    

    /**
     * ★★★ R11 CORE-02（2026-11-15）：接住一次「fire-and-forget 的模型回合」。
     *
     * 为什么需要它：`handleMessage()` / `actions.resumeAction()` 都是 async，而历史上
     * 有 6 处是**裸调用**（本文件 3 处 + conversation.js 3 处）。其中 ① 还偏偏写在
     * `try/catch` 里面 —— 那是**假保护**：async 函数的拒绝发生在微任务里，
     * 永远进不了外面那个 catch。而 agent 子进程原先没有 process 级兜底
     * （见本文件顶部 `installAgentCrashGuards`）⇒ 一次拒绝 = 整个进程被带走。
     *
     * 传**函数**而不是 Promise：这样"调用本身同步抛"也能落在同一个 catch 里
     * （`async` 函数不会同步抛，但 `resumeAction()` 这类"返回 Promise 的普通函数"理论上会）。
     *
     * 口径：只记日志，**不 cleanKill**。回合失败不该重启整个 bot（那会把"一条消息没答上"
     * 升级成"bot 掉线重连"）；必须退出的场景由各自的判定路径（任务失败/断线）自己决定。
     *
     * @param {string} label 哪一处（进日志，便于排障）
     * @param {() => Promise<any>|any} run 真正发起这次调用的 thunk
     * @returns {Promise<any>|any|null} 原返回值（便于调用方需要时继续用）；同步抛错时返回 null
     */
    guardTurn(label, run) {
        try {
            const p = typeof run === 'function' ? run() : run;
            if (p && typeof p.catch === 'function') {
                void p.catch((e) => {
                    console.error(`[agent] ${label} 失败（已兜住，进程继续运行）：`,
                        e?.stack ?? e);
                });
            }
            return p;
        } catch (e) {
            // 极端情况：调用本身同步抛（不是 async 函数时会这样）
            console.error(`[agent] ${label} 同步抛错（已兜住，进程继续运行）：`, e?.stack ?? e);
            return null;
        }
    }

    /**
     * ★ R6 #13/#15 相邻加固：接住「任务初始化」这类 fire-and-forget 的 async 调用。
     *
     * 为什么必须接：`initBotTask()` / `setAgentGoal()` 是 async，而历史上是**裸调用**。
     * 它们内部要 `executeCommand`、`bot.chat`、等同伴 bot —— 任何一步 reject 都是
     * unhandled rejection，Node 24 默认 `--unhandled-rejections=throw` ⇒ **整个进程被带走**
     * （与 #13 同一条杀伤链，只是触发点不同）。而且这种死法在日志里通常只剩一行 warning。
     *
     * 现在：记清楚是哪一步失败 → 走 `cleanKill(msg, 1)`（**非 0 退出码**，
     * 与 #15 同口径：父进程据此按「起不足 10 秒」退避重启，而不是当成"正常结束"）。
     *
     * @param {string} label 哪一步（进日志，便于排障）
     * @param {Promise<any>} promise 被保护的异步调用
     */
    guardTaskStartup(label, promise) {
        const onFail = (e) => {
            console.error(`[agent] 任务初始化阶段 ${label} 失败:`, e);
            const msg = `Task startup failed (${label}): ${e?.message ?? e}`;
            try {
                this.cleanKill(msg, 1);
            } catch (e2) {
                // cleanKill 内部要碰 bot.chat / history（初始化阶段可能半坏）——
                // 它自己再抛也只能退化成 exit(1)，**不许**回到 0。
                console.error('[agent] cleanKill 期间再抛（已兜住，直接以退出码 1 结束）:', e2);
                process.exit(1);
            }
        };
        try {
            if (promise && typeof promise.catch === 'function') void promise.catch(onFail);
        } catch (e) {
            // 极端情况：调用本身同步抛（不是 async 函数时会这样）
            onFail(e);
        }
    }

    /**
     * 这条消息的落盘要不要**立即 flush**（★ r12 / R5）。
     *
     * 规则：**玩家本人发言 ⇒ 立即写**；其它（内部提示、别的 bot 的消息、系统消息）⇒ 走合并窗口。
     *
     * 为什么单独抽成纯函数：第一，判据只有一处，不会以后有人在第二个调用点写错；
     * 第二，离线用例可以直接钉住真值表（`tmp/r11_r3_r5_unit.mjs`），
     * 不用把整条 `_handleMessageTurn` 跑起来（那需要真 bot）。
     *
     * @param {{isInternal?:boolean, fromOtherBot?:boolean}} p
     *   isInternal  `opts.internal === true`（代码发起的回合）
     *   fromOtherBot 来源是另一个 bot（`convoManager.isOtherAgent(source)`）
     * @returns {boolean} true = 立即 `flushMemoryNow()`；false = `saveMemoryQuietly()` 走窗口
     */
    shouldFlushMemoryFor({ isInternal = false, fromOtherBot = false } = {}) {
        // 玩家发言 = 既不是代码发起、也不是别的 bot ⇒ 唯一的"不可重建"输入
        return isInternal !== true && fromOtherBot !== true;
    }

    /**
     * ★ R6 #13（2026-11-10）：记忆落盘的 **fire-and-forget 入口**（走 500ms 合并窗口）。
     *
     * 为什么要有这个包装：`history.save()` 的 3 个调用点（handleMessage / 命令循环 /
     * `cleanKill()`）都是「不 await 的顺手一存」。原来 `save()` 内部 catch 后**重新 throw**
     * ⇒ unhandled rejection ⇒ Node 24 默认把它当异常抛出 ⇒ **整个 agent 进程崩**。
     * （`save()` 现在内部已不再抛；这里再兜一层，防的是以后有人把那处 catch 改回去。）
     *
     * 另外同步写盘也在 try 里：`save()` 是 async 函数，但它的写盘是同步的 ——
     * 理论上不会同步抛，可一旦抛了（比如 capSize 里访问了坏字段），这条路径同样不能带走进程。
     */
    saveMemoryQuietly() {
        // ★★★ R11 PERF-08（2026-11-15）：**合并窗口（去抖）**。
        //
        // 缺陷原貌：本方法在「每条聊天消息」+「命令循环每一迭代」+ 若干收尾路径被调用，
        // 每次都是 2–4 次 20KB 级全量 `JSON.stringify` + 1 次**同步** `writeFileSync`
        // + 1 次 `rename`（Windows 上 rename 是元数据操作，杀软/索引会放大延迟）。
        // 密集对话（≈1 msg/s）时这些全在**主线程同步**跑，直接顶住心跳与消息响应。
        //
        // 现在：500ms 合并窗口 —— 窗口内多次调用只落盘**最后一次**（与
        // `web/src/stores/agents.ts` 的 `persistTimer` 同一模式）。
        // 语义仍是 fire-and-forget（不 await、失败只记日志、绝不抛）。
        // **例外（两条，都走 `flushMemoryNow()` 同步立即写）**：
        //   1. `cleanKill()` —— `process.exit()` 之后定时器不会再跑，走窗口会丢掉最后一条；
        //   2. **玩家发言**（r12 / R5）—— 窗口内被 SIGKILL/断电时，"玩家刚说的话"是最不该丢的
        //      那条（丢了她重启后完全不知道玩家说过，且日志里看不出来）。
        //      判据见 `shouldFlushMemoryFor()`；内部提示/命令循环仍走窗口（那才是 PERF-08 的收益）。
        try {
            if (this._memorySaveTimer) return;   // 窗口内已有一次待落盘 ⇒ 合并
            this._memorySaveTimer = setTimeout(() => {
                this._memorySaveTimer = null;
                this._saveMemoryNow();
            }, MEMORY_SAVE_DEBOUNCE_MS);
            // 不阻止进程退出（否则一次待落盘会把"该退的进程"挂住）
            try { this._memorySaveTimer.unref?.(); } catch { /* 无 unref（假计时器）也无所谓 */ }
        } catch (e) {
            // 连定时器都建不起来（极端环境）：退化成立即写，绝不能因为"优化"而丢数据
            console.error(`[agent] 记忆落盘去抖失败，改为立即写: ${e?.message ?? e}`);
            this._saveMemoryNow();
        }
    }

    /**
     * 真正发起一次落盘（fire-and-forget，异常不外抛）。★ R11 PERF-08
     */
    _saveMemoryNow() {
        try {
            void this.history.save().catch((e) => {
                console.error(`[agent] 记忆落盘失败（已兜住，进程继续运行）: ${e?.message ?? e}`);
            });
        } catch (e) {
            console.error(`[agent] 记忆落盘同步异常（已兜住，进程继续运行）: ${e?.message ?? e}`);
        }
    }

    /**
     * **同步立即**落盘（取消待落盘的合并窗口）。★ R11 PERF-08
     *
     * 为什么 cleanKill 必须用它：`process.exit()` 之后定时器不会跑，
     * 走合并窗口就会**丢掉最后一次记忆**（含 cleanKill 刚 add 的那条 system 消息）。
     * `history.save()` 的写盘是同步的，所以这里调用后即可放心 exit。
     */
    flushMemoryNow() {
        try {
            if (this._memorySaveTimer) {
                clearTimeout(this._memorySaveTimer);
                this._memorySaveTimer = null;
            }
        } catch { /* 清不掉也照样立刻写一次 */ }
        this._saveMemoryNow();
    }

    cleanKill(msg='Killing agent process...', code=1) {
        // ★ R11 PERF-07：终态标志 —— 心跳循环据此**主动停**（不再 300ms 空转刷日志）
        this._shuttingDown = true;
        this.history.add('system', msg);
        // ★ 2026-11-01（M2）：文案原来写反了 —— `code > 1 ? 'Restarting.' : 'Exiting.'`。
        // 退出码语义见 src/process/agent_process.js:37-51：**code 1 = 重新拉起 agent 进程，
        // code > 1 = 结束整个任务（mindserver 一起退）**。反着播的后果是直接坑下一次排障：
        // 日志说她"Exiting."，人就去查为什么退出，其实她只是重启了一轮。
        // 现在按实际语义正向播：>1 说结束任务，其余（1）说重启。判定逻辑一字未动。
        this.bot.chat(code > 1 ? 'Ending task.' : 'Restarting.');
        // ★ R6 #13：这里原来是裸 `this.history.save()` —— 一次落盘失败会把「正常重启」
        //   变成「异常崩溃」，退出码也偏离 planExit 的 0/1/>1 三分支。
        // ★ R11 PERF-08：改用 flushMemoryNow()（同步立即写）——
        //   上面刚 add 了一条 system 消息，走合并窗口会因 process.exit() 而**丢掉**。
        this.flushMemoryNow();
        process.exit(code);
    }
    /**
     * 每拍检查"任务是不是该结束了"，并按**结束理由**决定怎么收场。
     *
     * ★ ADR-0001 §10.2 第 3 条：原来这里只要 `this.task.isDone()` 返回真值就
     *   `this.killAll()` —— 而"进行中缺同伙"返回的正是真值 ⇒ **一只 bot 的同伙掉线
     *   就能把整套服务关掉**（其它 bot / 面板 / 任务板数据库一起没）。一期（#17）
     *   只堵了开工阶段的两处，这条更长的路径一直留着。
     *
     *   现在收场动作只有一个判据来源：`task_end_policy.decideTaskEnd()` ——
     *   只有「任务成功」才关整机；缺同伙 / 超时 / 任何没标清的失败**只摘自己**
     *   （`cleanKill(msg, 4)`，退出码 > 1 ⇒ `planExit()` 走 unregister）。
     */
    async checkTaskDone() {
        // ★★★ R11 CORE-07（2026-11-15）：收场幂等 —— 两个状态位，不是一个布尔。
        //
        // 缺陷原貌：本方法被**心跳每 300ms** 调一次（`heartbeat_loop.js` 的 300ms 节拍），
        // 而且 `handleMessage` 开头也调。判定结束后到进程真正退出之间有数十毫秒～数秒
        // （`init_agent` 还有几次有界 RPC），这期间每次调用都会重放：
        //   · `task.isDone()` 里的 `/clear` 广播（已搬到 applyEndSideEffects，只做一次）；
        //   · `history.add + save`（每条都是 20KB 级全量序列化 + 同步写盘）；
        //   · `applyTaskEnd` 的观测钩子与 killAll/cleanKill。
        //
        // ★★★ 返工 R1（t13 复核，2026-11-15）：**上一版把闩置早了，引入"判死未收场"。**
        //
        //   上一版是 `_taskEndApplied = true` 写在 `await history.add/save` 与
        //   `applyTaskEnd(...)` **之前**。于是 `history.save()` 抛错（磁盘满 / 权限 /
        //   文件被面板或杀软占用 —— 本仓历史上真出过）时：
        //     闩已被消耗 → 之后每次心跳都 `return` → `applyTaskEnd` **永不执行**
        //     ⇒ 任务"判死了却从未收场"（观测钩子、killAll/cleanKill 全部跳过），
        //     而且日志里一个字都没有。
        //
        //   现在区分**两个状态**：
        //     · `_taskEndApplying`：**进入闸**。一次收场流程正在 await 时，重入的
        //       心跳/消息回合直接让位（防并发双跑：双份 `/clear`、双份 history 写、
        //       双份 applyTaskEnd）。`finally` 里无条件复位 ⇒ 允许下一次重试，
        //       不允许"半途变哑"。
        //     · `_taskEndApplied`：**完成闸**。**只在 `applyTaskEnd(...)` 正常返回之后**
        //       才置位。
        //
        //   另外把「写记忆」与「任务收场」彻底分开：记忆落盘失败只记 warn，
        //   绝不允许它吞掉收场（两者本来就不是一件事）。
        //
        //   重试安全性（为什么 finally 复位不会导致 killAll 双跑）：
        //   `applyTaskEnd` 内部的 `killAll()` / `cleanKill()` 各自被 try/catch 包住、
        //   失败只记日志不抛（`task_end_policy.js` 的副作用边界），所以本方法的
        //   try 里能抛出来的错误都发生在 `applyTaskEnd` **之前**（isDone/副作用/记忆），
        //   那时 killAll 还没被调用过 ⇒ 重试不会重放终态动作。
        if (this._taskEndApplied) return;
        if (this._taskEndApplying) {
            // 进闸被挡：不是"漏收场"，是"已经有人在收场"。只记一次，避免 300ms 刷屏。
            if (!this._taskEndApplyingLogged) {
                this._taskEndApplyingLogged = true;
                console.warn('[task] 收场流程正在进行中，本次跳过重复收场（防止双份 /clear、双份落盘、双跑终止动作）');
            }
            return;
        }
        if (!this.task?.data) return;
        const res = this.task.isDone();
        if (!res) return;

        this._taskEndApplying = true;
        this._taskEndApplyingLogged = false;
        try {
            // ★ CORE-07：收场**副作用**只做一次（`/clear` 广播，Task 自带幂等闩），
            //   且必须在 `applyTaskEnd` 可能触发 killAll/cleanKill **之前**发出去。
            try {
                this.task.applyEndSideEffects?.();
            } catch (e) {
                console.warn(`[task] 收场副作用失败（已兜住，继续收场）: ${e?.message ?? e}`);
            }

            // ★ 返工 R1 第 3 条：记忆写入与任务收场是**两件事**。落盘失败（磁盘满/
            //   权限/文件占用）只记 warn，绝不允许它把收场吞掉。
            try {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
            } catch (e) {
                console.warn(`[task] 收场时写记忆失败（已兜住，收场照常进行）: ${e?.message ?? e}`);
            }

            console.log('Task finished:', res.message);
            // ★ 唯一允许碰 killAll 的地方（且只对"任务成功"生效）
            applyTaskEnd(this, res, { onAction: (d) => console.log(`[task] 收场动作=${d.action}（理由=${d.reason}）`) });

            // ★ 返工 R1 第 2 条：**只有收场真正返回之后**才认为"已收场"。
            //   置早了就会在失败时变成"判死未收场"（见方法头部的返工说明）。
            this._taskEndApplied = true;
        } catch (e) {
            // 走到这里 = 收场过程本身抛了（isDone/副作用）。**不置 `_taskEndApplied`**：
            // 下一次心跳会重试（`finally` 已经放开了进入闸）。必须吵：静默就是"判死未收场"。
            console.error(`[task] 收场流程抛错（未标记"已收场"，下一次心跳会重试）: ${e?.stack ?? e}`);
        } finally {
            // ★ 返工 R1 第 4 条：无论成功/失败/抛错都放开进入闸。
            //   漏掉这一步 = 这个名字之后**永远**不再收场（比置早闩更难查）。
            this._taskEndApplying = false;
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}
