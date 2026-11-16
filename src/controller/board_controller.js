/**
 * board 的 **controller**（协议适配层）。
 *
 * ══ 这一层只做四件事，顺序固定 ══
 *   1. **解析**：把协议给的原始入参变成契约认识的对象（例如 `host:port` 合串拆开、字符串数字转数字）；
 *   2. **校验**：调用 `api/board.js` 的 zod schema（**不在这一层手写业务规则**）；
 *   3. **调用**：`service.board.*`（不知道背后的实现是 local 还是 remote）；
 *   4. **组装返回**：把异常/校验失败映射成**协议可表达**的结果（`{ok:false, code, detail}`），
 *      而不是让异常冒到 socket 层变成"连接莫名断开"。
 *
 * ══ 三条禁令（违反就是走错层）══
 *   · **不许 import `../dao/**` 或 `../logic/**`** —— 由 eslint 依赖方向规则强制（ADR-0002）。
 *     需要新数据 → 去 service 加方法，再让 logic 调 dao。
 *   · **不许写业务分支**。看到 `if (job.state === 'running' && Date.now() > job.leaseUntil)`
 *     这种就是走错了：那是 logic 的状态机。controller 里的 if 只允许是"解析/错误映射"。
 *   · **不许拼 SQL / 摸文件**：SQL 只在 dao；文件路径解析属于装配或 logic。
 *
 * ══ 现状 ══
 * 骨架期没有接到任何真实通道（socket/HTTP 接线属 `mindserver.js`，本单不许动）。
 * 这两个函数是**形态样板**：接线时照它写，别另起一套。
 */

import { ListJobsQuery, CountJobsQuery } from '../api/board.js';
import { BAD_REQUEST, INTERNAL_ERROR } from '../api/protocol_codes.js';
import { board } from '../service/board.js';
import { LayerError } from '../model/errors.js';

/**
 * 统一把异常映射成协议结果。
 *
 * ★ 为什么要收敛在这一处：socket 处理器里逐个 try/catch 会写出 N 份不同的映射，
 *   于是"同一种失败在不同通道里有不同错误码"——前端只能靠猜。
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

/**
 * 处理「列出任务」。
 *
 * @param {unknown} raw 协议原始入参（**未经校验**）
 * @returns {Promise<{ok: true, data: import('../model/dto/board_dto.js').BoardListResultDto}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleListJobs(raw) {
    const parsed = ListJobsQuery.safeParse(raw ?? {});
    if (!parsed.success) {
        return {
            ok: false,
            code: BAD_REQUEST,
            detail: '入参不符合契约',
            issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        };
    }
    try {
        const data = await board.listJobs(parsed.data);
        return { ok: true, data };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「各状态计数」。
 *
 * @param {unknown} raw
 * @returns {Promise<{ok: true, data: import('../model/dto/board_dto.js').BoardCountsDto}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleCountJobs(raw) {
    const parsed = CountJobsQuery.safeParse(raw ?? {});
    if (!parsed.success) {
        return {
            ok: false,
            code: BAD_REQUEST,
            detail: '入参不符合契约',
            issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        };
    }
    try {
        const data = await board.countJobs(parsed.data);
        return { ok: true, data };
    } catch (err) {
        return toErrorResult(err);
    }
}
