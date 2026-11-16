/**
 * board 域的**入参/出参契约**（zod）。
 *
 * ★ 为什么契约放 api/ 而不是 controller/：controller 是"协议适配器"，将来 socket 和 HTTP
 *   两条通道各有各的 controller，但它们**必须共用同一份校验规则**。放在 controller 里，
 *   第二个通道出现时就会复制一份，然后两份慢慢漂移（历史上 chests.json 与 flow_store
 *   两份账本并存就是这种漂移的成品）。契约放 api/，两个 controller 都 import 它。
 *
 * ★ 这里只放"形状"，不放业务规则：
 *   ✅ `limit: z.number().int().min(1).max(500)`（形状/范围）
 *   ❌ "只有 state='running' 的任务才能领"（业务状态机，属于 logic）
 *   判据：这条规则换个业务策略就要改吗？要 → logic；不要 → 这里。
 */

import { z } from 'zod';

/**
 * 任务状态机里**当前已知**的状态名。
 * ★ 这份清单必须与 `src/agent/library/board_store.js` 的状态常量保持一致；
 *   骨架期先列出确定存在的几个，迁 logic 时以那边为准（不一致就是缺陷，不要靠"宽容解析"兜）。
 */
export const BOARD_STATES = Object.freeze(['pending', 'running', 'done', 'failed', 'cancelled']);

/** @typedef {import('zod').infer<typeof ListJobsQuery>} ListJobsQuery */

/** 列表查询入参。 */
export const ListJobsQuery = z.object({
    /** 只取某个状态；不传 = 全部 */
    state: z.enum(BOARD_STATES).optional(),
    /** 最多返回多少条（默认由 logic 决定；这里只封顶，防止一次拉爆面板） */
    limit: z.number().int().min(1).max(500).optional(),
    /** 只看某个执行者 */
    assignee: z.string().min(1).optional(),
}).strict();

/** 计数入参（当前无过滤条件；保留对象形状，将来加筛选不必改签名）。 */
export const CountJobsQuery = z.object({}).strict();

/** 一条任务（出参形状，与 model/dto/board_dto.js 的 BoardJobDto 一一对应）。 */
export const BoardJob = z.object({
    id: z.string().min(1),
    kind: z.string(),
    title: z.string(),
    skill: z.string().nullable(),
    state: z.string(),
    priority: z.number().int(),
    attempts: z.number().int().min(0),
    maxAttempts: z.number().int().min(0),
    leaseUntil: z.number().int().nullable(),
    args: z.record(z.string(), z.unknown()),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});

/** 列表结果信封。 */
export const BoardListResult = z.object({
    items: z.array(BoardJob),
    total: z.number().int().min(0),
    truncated: z.boolean(),
});

/** 计数结果：state → 行数。 */
export const BoardCounts = z.record(z.string(), z.number().int().min(0));

export default {
    BOARD_STATES,
    ListJobsQuery,
    CountJobsQuery,
    BoardJob,
    BoardListResult,
    BoardCounts,
};
