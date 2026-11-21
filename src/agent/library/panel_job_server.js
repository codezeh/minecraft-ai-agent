/**
 * 面板作业的**协议适配层**（socket 事件）—— `job:list` / `job:stop` / `job:retry` / `job:state`。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这一层，以及为什么**不**把作业表放在服务端
 *
 *   作业的真相在**执行它的那个 agent 子进程**里：只有它知道动作有没有做完、
 *   为什么没做完（`NO_PATH` / `NO_TARGET` / 超时 / 被打断）。服务端如果自己存一份，
 *   马上就有"两份状态、谁说了算"的问题（本仓在任务板上已经踩过：库一套、socket 一套）。
 *
 *   所以这里的定位与 `get-full-state` / `get-task-state` / `get-output` **完全一致**：
 *     · 面板 → 服务端（本文件）：校验 + 限流，把请求**转发**给目标 bot 的 socket；
 *     · bot → 服务端（本文件 `job:state`）：把状态变化广播给所有面板。
 *   服务端**不缓存**作业状态，因此不存在"服务端说在跑、其实早停了"的错位。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 事件清单（都在这里注册，`scripts/compat-lock.mjs` 的协议抽取按 `socket.on('…')`
 * 字面锚点扫本文件 —— 所以本文件必须留在 SERVER_FILES 里，否则新事件会变成
 * "锁看不见的私有渠道"）：
 *
 *   面板 → 服务端（全部**只给面板**，与 `send-message` 同一条口径：
 *   能指定"对哪只 bot 下指令"就等于能指挥她，这不是 agent 凭据该有的能力）
 *     · `job:list`  (agentName, {limit}, ack)       只读
 *     · `job:stop`  (agentName, jobId, ack)         有副作用（会让她停下）
 *     · `job:retry` (agentName, jobId, ack)         有副作用（会让她重跑）
 *
 *   agent → 服务端
 *     · `job:state` (agentName, view)               只接受 **agent 自己的连接**（同
 *       `bot-output` / `agent-event` 的 F-WEB-101 口径：面板不得伪造"某个作业失败了"）
 *       收到后广播 `job:changed` 给所有面板。
 *
 *   ack 形状（与 `send-message` 一致）：`{ ok, code?, message?, ... }`；
 *   `code` 一律取自 **mindserver 的 `CONTROL_CODE`**（装配点注入，见 `attachPanelJobServer` 里
 *   那段"控制面错误码只认 mindserver 那一份"）—— 本文件不写死任何码字面量。
 *   转发超时 / 回执形状不对都回 `BAD_REQUEST` + 一句说明（`CONTROL_CODE` 里没有独立的
 *   `TIMEOUT`/`BAD_RESPONSE`；造一个新码会让"码表"出现第二个来源），客户端据此显示
 *   "没回应/回执不对"，而不是永远转圈。
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** 转发等待 agent 回执的上限（一次 ack 就回来了，不需要更长）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

/** 每个面板连接对这几个事件的令牌桶（`job:list` 会被面板轮询，给得比控制事件宽）。 */
const RATE = Object.freeze({ list: [60, 60_000], control: [30, 60_000] });

/**
 * 广播帧里允许出现的字段（白名单拷贝：agent 侧将来多塞字段也不会漏到面板）。
 *
 * ★ t15（2026-11-21）：补上 t9 新增的 `executed` / `executedAt` / `executedLabel`。
 *   它们原来只在本数组外 —— 后果很具体：`job:list` 的 ack 走**全量快照**（带这三个字段），
 *   而 `job:changed` 的**推送帧**会被本白名单剥掉 ⇒ 面板"刷新才准、实时不准"。
 *   界面主判据是 `state + settledBy`（两个本来就在白名单里），所以既有分支没受影响，
 *   但 `executedLabel`/`executedAt` 无法随推送更新 —— 面板想显示「她真的在挖（collectBlocks）」
 *   就只能等下一次全量拉取。
 *
 *   顺序与 `panel_jobs.snapshot()` 保持一致（本文件的字段序是快照的子序列），
 *   这样两份清单可以逐项对照，将来漏字段一眼能看出来。
 */
const WIRE_FIELDS = Object.freeze([
    'id', 'agent', 'command', 'message', 'state', 'attempt', 'retryOf', 'previousFailure',
    'progress', 'reason', 'detail', 'settledBy',
    'executed', 'executedAt', 'executedLabel',
    'createdAt', 'updatedAt', 'startedAt', 'endedAt', 'why',
]);

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 把 agent 推上来的作业快照压成白名单对象（不认识的字段一律丢掉）。 */
export function jobWireFrame(view) {
    if (!view || typeof view !== 'object') return null;
    const out = {};
    for (const k of WIRE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(view, k)) out[k] = view[k];
    }
    if (!str(out.id, 64)) return null;
    return out;
}

/**
 * 把面板发来的一串参数解析成 `{args, ack}`：最后一个函数参数是 ack。
 * @param {any[]} rawArgs
 */
function splitAck(rawArgs) {
    const list = Array.isArray(rawArgs) ? [...rawArgs] : [];
    let ack = () => {};
    if (list.length && typeof list[list.length - 1] === 'function') ack = list.pop();
    return { args: list, ack };
}

/**
 * 注册面板作业事件。
 *
 * @param {{
 *   io:any,
 *   connections:Record<string, {socket?:any}>,
 *   knownAgent?:(name:any)=>(string|null),
 *   socketRole?:(socket:any)=>(string|null),
 *   ROLE_PANEL?:string,
 *   takeToken?:(socket:any, key:string, max:number, windowMs:number)=>boolean,
 *   isAgentIdentity?:(socket:any)=>boolean,
 *   requestTimeoutMs?:number,
 * }} deps
 * @returns {{close:()=>void}}
 */
export function attachPanelJobServer(deps = {}) {
    const { io, connections } = deps;
    if (!io) throw new Error('attachPanelJobServer 需要 io');
    const knownAgent = typeof deps.knownAgent === 'function' ? deps.knownAgent : (n) => {
        const name = typeof n === 'string' ? n.trim() : '';
        return name && connections && Object.prototype.hasOwnProperty.call(connections, name) ? name : null;
    };
    const roleOf = typeof deps.socketRole === 'function' ? deps.socketRole : () => null;
    const ROLE_PANEL = deps.ROLE_PANEL ?? 'panel';
    const takeToken = typeof deps.takeToken === 'function' ? deps.takeToken : () => true;
    const isAgentIdentity = typeof deps.isAgentIdentity === 'function' ? deps.isAgentIdentity : () => false;
    const timeoutMs = Number(deps.requestTimeoutMs) > 0 ? Number(deps.requestTimeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;

    // ── 控制面错误码：**只认 mindserver 那一份**（`CONTROL_CODE`，wire 码的唯一真源）──
    //
    // 为什么不用字面量、也不在这里造一份：`PANEL_ONLY` / `RATE_LIMITED` / `UNKNOWN_AGENT` …
    // 是**控制面词汇**，它们的真源是 `mindcraft/mindserver.js` 的 `CONTROL_CODE`；
    // 面板前端 `humanizeControl(code)` 也是照那份码表说话的。
    // 本文件在 `src/agent/library/`（不能 import mindserver —— 那会把整个服务端拽进 agent 子进程），
    // 所以按本仓既有做法**由装配点注入**（与 `src/controller/*.js` 拿 CONTROL_CODE 的方式一致）。
    // 写死一份字面量表看着更省事，但那就是第二套码值：一端改了码、另一端还在说旧词，
    // 而 `tools/preflight.mjs` 的错误码审计会把它当"未注册码"报红 —— 它在替我们拦这件事。
    const CONTROL_CODE = deps.CONTROL_CODE;
    if (!CONTROL_CODE || typeof CONTROL_CODE !== 'object') {
        throw new Error('attachPanelJobServer 需要 deps.CONTROL_CODE（wire 错误码的唯一真源在 mindserver 的 CONTROL_CODE）');
    }

    /** 统一的 ack 包装：**永远**回一条（不许把面板卡在加载中）。 */
    const reply = (ack, payload) => {
        try { ack?.(payload); } catch { /* 客户端已断开 */ }
    };

    /** 面板专用闸门：不是面板就拒，并说清"这是管理面事件"。 */
    const panelOnly = (socket, event, ack) => {
        const role = roleOf(socket);
        if (role === ROLE_PANEL) return true;
        console.warn(`[mindserver] 拒绝 ${event}：这是管理面事件，只允许面板连接（当前角色=${role ?? 'unknown'}）`);
        reply(ack, { ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能看/操作作业状态' });
        return false;
    };

    /** 解析目标 bot：不存在 / 不在游戏里都要**显式**回错误，不能静默丢弃。 */
    const targetOf = (agentName, ack) => {
        const name = knownAgent(agentName);
        if (!name) {
            reply(ack, { ok: false, code: CONTROL_CODE.UNKNOWN_AGENT, message: `未知 agent：${String(agentName)}` });
            return null;
        }
        const target = connections?.[name];
        if (!target?.socket) {
            reply(ack, { ok: false, code: CONTROL_CODE.NOT_IN_GAME, message: '这只 bot 不在游戏里（拿不到它的通道）' });
            return null;
        }
        return { name, socket: target.socket };
    };

    /**
     * 转发一次请求给 bot，并把它的回执转成面板的 ack（带超时）。
     *
     * 为什么超时是**必须**的：agent 可能卡在长动作里，socket 事件却不会永远不回来 ——
     * 没有超时的话面板会一直转圈，而玩家以为"点了没反应"。
     */
    const forward = (target, event, payload, ack) => {
        let settled = false;
        const done = (p) => {
            if (settled) return;
            settled = true;
            reply(ack, p);
        };
        const timer = setTimeout(() => {
            done({ ok: false, code: CONTROL_CODE.BAD_REQUEST, message: `${event} 超过 ${timeoutMs}ms 没有回执` });
        }, timeoutMs);
        try { timer?.unref?.(); } catch { /* 老 Node 没有 unref 就算了 */ }
        try {
            target.socket.emit(event, payload, (res) => {
                clearTimeout(timer);
                done(res && typeof res === 'object' ? res : { ok: false, code: CONTROL_CODE.BAD_REQUEST, message: `${event} 回执不是对象` });
            });
        } catch (e) {
            clearTimeout(timer);
            done({ ok: false, code: CONTROL_CODE.NOT_IN_GAME, message: `转发出错：${String(e?.message ?? e)}` });
        }
    };

    io.on('connection', (socket) => {
        // ── 只读：列作业（面板刷新/轮询用）──────────────────────────────
        socket.on('job:list', (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            if (!panelOnly(socket, 'job:list', ack)) return;
            if (!takeToken(socket, 'job:list', RATE.list[0], RATE.list[1])) {
                return reply(ack, { ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：job:list 限 60 次/60 秒' });
            }
            const agentName = args[0];
            const payload = (args[1] && typeof args[1] === 'object') ? args[1] : {};
            const target = targetOf(agentName, ack);
            if (!target) return;
            forward(target, 'job:list', { limit: payload.limit }, ack);
        });

        // ── 有副作用：停止（→ cancelled）────────────────────────────────
        socket.on('job:stop', (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            if (!panelOnly(socket, 'job:stop', ack)) return;
            if (!takeToken(socket, 'job:stop', RATE.control[0], RATE.control[1])) {
                return reply(ack, { ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：job:stop 限 30 次/60 秒' });
            }
            const agentName = args[0];
            const jobId = str(args[1], 64);
            if (!jobId) return reply(ack, { ok: false, code: CONTROL_CODE.BAD_REQUEST, message: 'job:stop 需要 jobId' });
            const target = targetOf(agentName, ack);
            if (!target) return;
            forward(target, 'job:stop', { jobId }, ack);
        });

        // ── 有副作用：重试（→ 新一次尝试，保留上次失败原因）──────────────
        socket.on('job:retry', (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            if (!panelOnly(socket, 'job:retry', ack)) return;
            if (!takeToken(socket, 'job:retry', RATE.control[0], RATE.control[1])) {
                return reply(ack, { ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：job:retry 限 30 次/60 秒' });
            }
            const agentName = args[0];
            const jobId = str(args[1], 64);
            if (!jobId) return reply(ack, { ok: false, code: CONTROL_CODE.BAD_REQUEST, message: 'job:retry 需要 jobId' });
            const target = targetOf(agentName, ack);
            if (!target) return;
            forward(target, 'job:retry', { jobId }, ack);
        });

        // ── agent 推上来的状态变化 → 广播给面板 ────────────────────────
        socket.on('job:state', (agentName, view) => {
            // ★ F-WEB-101 同源：只有 **agent 自己的连接** 能推作业状态，
            //   否则任何面板客户端都能伪造"她的砍木头失败了"，把排障指向错的方向。
            if (!isAgentIdentity(socket)) {
                console.warn(`[mindserver] 丢弃伪造的 job:state：连接未以 agent 身份互联，声称 agent=${JSON.stringify(agentName)}`);
                return;
            }
            const name = knownAgent(agentName);
            if (!name) return;                                  // 未注册的 agent：不收（同 bot-output 的口径）
            const frame = jobWireFrame(view);
            if (!frame) return;
            try { io.emit('job:changed', name, frame); } catch { /* 广播失败不影响业务 */ }
        });
    });

    return { close: () => { /* 事件挂在 io 上，随 io 一起关闭；保留接口给单测 */ } };
}
