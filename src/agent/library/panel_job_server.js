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

import { handleJobList, handleJobRetry, handleJobState, handleJobStop } from '../../controller/panel_job_controller.js';
import { jobWireFrame } from '../../logic/job/wire.js';
import { bindJobRuntime, isJobRuntimeBound, unbindJobRuntime } from '../../logic/job/runtime.js';
import { createLocalJobImpl } from '../../logic/job/local.js';
import { job } from '../../service/job.js';
import { isRegistered, registerService } from '../../service/registry.js';

export { jobWireFrame };

function splitAck(rawArgs) {
    const list = Array.isArray(rawArgs) ? [...rawArgs] : [];
    let ack = () => {};
    if (list.length && typeof list[list.length - 1] === 'function') ack = list.pop();
    return { args: list, ack };
}

function reply(ack, payload) {
    try { ack?.(payload); } catch { /* client disconnected */ }
}

/**
 * 面板作业协议适配器：保留 `socket.on('job:*')` 字面锚点，
 * 参数拆分和 ack 回传在这里，业务/权限/转发交给 controller/service。
 */
export function attachPanelJobServer(deps = {}) {
    const { io, connections } = deps;
    if (!io) throw new Error('attachPanelJobServer 需要 io');

    const CONTROL_CODE = deps.CONTROL_CODE;
    if (!CONTROL_CODE || typeof CONTROL_CODE !== 'object') {
        throw new Error('attachPanelJobServer 需要 deps.CONTROL_CODE（wire 错误码的唯一真源在 mindserver 的 CONTROL_CODE）');
    }

    const knownAgent = typeof deps.knownAgent === 'function' ? deps.knownAgent : (n) => {
        const name = typeof n === 'string' ? n.trim() : '';
        return name && connections && Object.prototype.hasOwnProperty.call(connections, name) ? name : null;
    };
    const roleOf = typeof deps.socketRole === 'function' ? deps.socketRole : () => null;
    const ROLE_PANEL = deps.ROLE_PANEL ?? 'panel';
    const takeToken = typeof deps.takeToken === 'function' ? deps.takeToken : () => true;
    const isAgentIdentity = typeof deps.isAgentIdentity === 'function' ? deps.isAgentIdentity : () => false;
    const agentNameOfSocket = typeof deps.agentNameOfSocket === 'function' ? deps.agentNameOfSocket : null;
    const timeoutMs = Number(deps.requestTimeoutMs) > 0 ? Number(deps.requestTimeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;

    const ownsRuntime = !isJobRuntimeBound();
    if (ownsRuntime) {
        bindJobRuntime({ connections, knownAgent, agentNameOfSocket, requestTimeoutMs: timeoutMs, io });
    }

    if (!isRegistered(job)) {
        try {
            registerService(job, createLocalJobImpl(), { implName: 'job/local-legacy' });
        } catch (e) {
            if (ownsRuntime) unbindJobRuntime();
            throw e;
        }
    }

    const contextFor = (socket) => ({
        socket, role: roleOf(socket), ROLE_PANEL, takeToken, isAgentIdentity,
        agentNameOfSocket, CONTROL_CODE, jobService: job,
    });

    io.on('connection', (socket) => {
        socket.on('job:list', async (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            await handleJobList(socket, args, ack, contextFor(socket));
        });

        socket.on('job:stop', async (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            await handleJobStop(socket, args, ack, contextFor(socket));
        });

        socket.on('job:retry', async (...rawArgs) => {
            const { args, ack } = splitAck(rawArgs);
            await handleJobRetry(socket, args, ack, contextFor(socket));
        });

        socket.on('job:state', (agentName, view) => {
            const result = handleJobState(agentName, view, contextFor(socket));
            if (!result) return;
            try { io.emit('job:changed', result.agentName, result.frame); } catch { /* 广播失败不影响业务 */ }
        });
    });

    return {
        close: () => {
            if (ownsRuntime) unbindJobRuntime();
        },
    };
}
