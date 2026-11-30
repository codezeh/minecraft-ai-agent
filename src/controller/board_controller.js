/**
 * board controller（协议适配层）。
 *
 * 固定顺序：用 api/board.js 的 schema 解析校验 -> 调用 service -> 组装协议可表达的返回。
 * 不直接 import dao/logic，也不在 controller 内复制 board 业务规则。
 */

import { BoardAddRequest, BoardGetRequest, BoardListRequest, BoardSetStateRequest } from '../api/board.js';
import { BAD_REQUEST, INTERNAL_ERROR } from '../api/protocol_codes.js';
import { board } from '../service/board.js';
import { LayerError } from '../model/errors.js';

/**
 * 统一把异常映射成协议结果。
 *
 * @param {unknown} err
 * @returns {{ok: false, code: string, detail: string}}
 */
export function toErrorResult(err) {
    if (err instanceof LayerError) {
        return { ok: false, code: err.code, detail: err.message };
    }
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, code: INTERNAL_ERROR, detail };
}

function validationFailure(parsed) {
    const issues = parsed.error.issues.map((issue) => ({
        path: issue.path.length ? issue.path.join('.') : '(根)',
        message: issue.message,
    }));
    return {
        ok: false,
        code: BAD_REQUEST,
        detail: `入参不符合契约：${issues.map((i) => `${i.path}: ${i.message}`).join('；')}`,
        issues,
    };
}

/**
 * 处理「新增任务」。
 *
 * adapter 已完成技能/参数/身份/限流等前置校验；这里再锁传输形状，
 * 然后调用 service 落库。时钟只从可信 context 进入，不能来自 payload。
 *
 * @param {unknown} raw
 * @param {{now?: number}} [context]
 * @returns {Promise<{ok: true, id: string, job: import('../model/dto/board_dto.js').BoardJobView}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleAddJob(raw, context = {}) {
    const parsed = BoardAddRequest.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed);

    try {
        const job = await board.addJob(parsed.data, context);
        return { ok: true, id: job.id, job };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「列出任务」。
 *
 * @param {unknown} raw
 * @returns {Promise<{ok: true, jobs: import('../model/dto/board_dto.js').BoardJobView[], scope: import('../model/dto/board_dto.js').BoardScopeDto}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleListJobs(raw) {
    const parsed = BoardListRequest.safeParse(raw ?? {});
    if (!parsed.success) return validationFailure(parsed);

    try {
        const { jobs, scope } = await board.listJobs(parsed.data);
        return { ok: true, jobs, scope };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「读取单张任务」；兼容裸 string 与 {id} 两种请求。
 *
 * @param {unknown} raw
 * @returns {Promise<{ok: true, job: import('../model/dto/board_dto.js').BoardJobView|null}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleGetJob(raw) {
    const parsed = BoardGetRequest.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed);

    const id = typeof parsed.data === 'string' ? parsed.data : parsed.data.id;
    try {
        const job = await board.getJob(id);
        return { ok: true, job };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「取消/暂停/恢复/退回」状态修改。
 *
 * 身份与归属校验留在 socket adapter：controller 只接收已经过协议的请求，
 * 再校验形状并调用 service；状态机本身在 logic 层。
 *
 * @param {unknown} raw
 * @param {{now?: number}} [context] 可信 adapter/装配点注入的时钟；不读 payload.now
 * @returns {Promise<{ok: true, job: import('../model/dto/board_dto.js').BoardJobView}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleSetState(raw, context = {}) {
    const parsed = BoardSetStateRequest.safeParse(raw);
    if (!parsed.success) return validationFailure(parsed);

    try {
        const result = await board.setState({
            id: parsed.data.id,
            state: parsed.data.state,
            reason: parsed.data.reason,
            attemptSeq: parsed.data.attemptSeq ?? null,
        }, context);
        if (result?.ok === true) return { ok: true, job: result.job };
        return {
            ok: false,
            code: result?.code ?? INTERNAL_ERROR,
            detail: result?.message ?? result?.reason ?? result?.code ?? '修改任务状态失败',
        };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「各状态计数」。
 *
 * 当前协议没有独立的 count 请求 schema；raw 仅保留给未来通道兼容，不参与业务。
 * 返回 `{ok:true,data:counts}`，与 controller 现有 data 信封一致。
 *
 * @param {unknown} raw
 * @returns {Promise<{ok: true, data: import('../model/dto/board_dto.js').BoardCountsDto}
 *                 | {ok: false, code: string, detail: string}>}
 */
export async function handleCountJobs(raw) {
    void raw;
    try {
        const data = await board.countJobs();
        return { ok: true, data };
    } catch (err) {
        return toErrorResult(err);
    }
}
