/**
 * panel job controller：协议参数归一化、角色/限流闸门和 service 错误映射。
 *
 * 不持有作业状态、不直接访问 agent_connections、不向 agent socket emit；
 * 这些分别由 job service/runtime 负责。
 */

import { JobListRequest, JobRetryRequest, JobStopRequest } from '../api/jobs.js';

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function reply(ack, payload) {
    try { ack?.(payload); } catch { /* client disconnected */ }
}

function reject(ack, code, message) {
    reply(ack, { ok: false, code, message });
}

function panelOnly(socket, event, ack, context) {
    if (context.role === context.ROLE_PANEL) return true;
    reply(ack, { ok: false, code: context.CONTROL_CODE.PANEL_ONLY, message: '只有面板能看/操作作业状态' });
    void event;
    return false;
}

function consumeToken(socket, event, ack, context, capacity, windowMs) {
    if (context.takeToken(socket, event, capacity, windowMs) !== false) return true;
    reply(ack, { ok: false, code: context.CONTROL_CODE.RATE_LIMITED, message: `太频繁：${event} 限 ${capacity} 次/${windowMs / 1000} 秒` });
    return false;
}

function mapFailure(kind, event, code, extra = {}) {
    if (kind === 'unknown_agent') return { ok: false, code: code.UNKNOWN_AGENT, message: `未知 agent：${extra.agentName ?? ''}` };
    if (kind === 'agent_offline') return { ok: false, code: code.NOT_IN_GAME, message: '这只 bot 不在游戏里（拿不到它的通道）' };
    if (kind === 'timeout') return { ok: false, code: code.BAD_REQUEST, message: `${extra.event ?? event} 超过 ${extra.timeoutMs}ms 没有回执` };
    if (kind === 'bad_ack') return { ok: false, code: code.BAD_REQUEST, message: `${event} 回执不是对象` };
    if (kind === 'emit_error') return { ok: false, code: code.NOT_IN_GAME, message: `转发出错：${extra.detail ?? ''}` };
    return null;
}

async function runForward(kind, event, args, ack, context, capacity, windowMs) {
    if (!panelOnly(context.socket, event, ack, context)) return;
    if (!consumeToken(context.socket, event, ack, context, capacity, windowMs)) return;
    if (typeof args.precheck === 'function' && args.precheck() !== true) return;
    const parsed = args.schema.safeParse(args.payload);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        reply(ack, { ok: false, code: context.CONTROL_CODE.BAD_REQUEST, message: `${event} 载荷非法：${issue?.path?.join('.') || '(根)'}: ${issue?.message ?? 'invalid'}` });
        return;
    }
    const [agentName, value] = parsed.data;
    const result = await context.jobService[args.method]({
        agentName,
        ...(kind === 'list' ? { limit: value?.limit } : { jobId: value }),
    });
    if (result?.kind === 'ack') {
        reply(ack, result.ack);
        return;
    }
    const failure = mapFailure(result?.kind, event, context.CONTROL_CODE, {
        agentName, detail: result?.detail, timeoutMs: result?.timeoutMs, event,
    });
    if (failure) reply(ack, failure);
}

export async function handleJobList(socket, args, ack, context) {
    const agentName = String(args?.[0] ?? '');
    const payload = args?.[1] && typeof args[1] === 'object' ? args[1] : null;
    await runForward('list', 'job:list', {
        schema: JobListRequest,
        payload: [agentName, payload],
        method: 'listJobs',
    }, ack, { ...context, socket }, 60, 60000);
}

export async function handleJobStop(socket, args, ack, context) {
    const agentName = String(args?.[0] ?? '');
    const jobId = str(args?.[1], 64);
    await runForward('stop', 'job:stop', {
        schema: JobStopRequest,
        payload: [agentName, jobId],
        method: 'stopJob',
        precheck: () => {
            if (jobId) return true;
            reply(ack, { ok: false, code: context.CONTROL_CODE.BAD_REQUEST, message: 'job:stop 需要 jobId' });
            return false;
        },
    }, ack, { ...context, socket }, 30, 60000);
}

export async function handleJobRetry(socket, args, ack, context) {
    const agentName = String(args?.[0] ?? '');
    const jobId = str(args?.[1], 64);
    await runForward('retry', 'job:retry', {
        schema: JobRetryRequest,
        payload: [agentName, jobId],
        method: 'retryJob',
        precheck: () => {
            if (jobId) return true;
            reply(ack, { ok: false, code: context.CONTROL_CODE.BAD_REQUEST, message: 'job:retry 需要 jobId' });
            return false;
        },
    }, ack, { ...context, socket }, 30, 60000);
}

export function handleJobState(agentName, view, context) {
    if (context.isAgentIdentity?.(context.socket) !== true) return null;
    const bound = typeof context.agentNameOfSocket === 'function'
        ? context.agentNameOfSocket(context.socket)
        : agentName;
    if (!bound || String(agentName) !== String(bound)) return null;
    const result = context.jobService.publishState({ agentName: bound, view });
    if (result?.kind !== 'frame') return null;
    return { agentName: result.agentName, frame: result.frame };
}

export default {
    handleJobList,
    handleJobStop,
    handleJobRetry,
    handleJobState,
};
