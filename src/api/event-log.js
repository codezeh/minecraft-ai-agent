/**
 * event-log 域的 socket 契约（面板只读时间线）。
 *
 * 这里只放 wire 形状；查询、limit 归一和 global_store 错误翻译在
 * logic/events/local.js。事件行刻意不包含 sourceIp / payloadOk：这两个字段
 * 是内部排障信息，不属于面板契约。
 */

import { z } from 'zod';

export const EVENT_LOG_LIMITS = Object.freeze({
    DEFAULT: 200,
    MAX: 500,
});

/** number 游标是 at >= since；{at,id} 游标是严格向后翻页。 */
export const EventLogCursor = z.union([
    z.number().finite().nonnegative(),
    z.strictObject({
        at: z.number().finite().nonnegative(),
        id: z.string().optional(),
    }),
]);

/** 请求字段保持宽松：原有 handler 对 since/kind/limit 的错误原因不能被提前改掉。 */
export const EventsSinceRequest = z.looseObject({
    since: z.unknown().nullable().optional(),
    kind: z.unknown().optional(),
    worldId: z.unknown().optional(),
    limit: z.unknown().optional(),
});

export const EventLogRow = z.strictObject({
    id: z.string().min(1),
    worldId: z.string().nullable(),
    avatarId: z.string().nullable(),
    kind: z.string().min(1),
    payload: z.unknown().nullable(),
    at: z.number().int(),
});

export const EventsSinceSuccess = z.strictObject({
    ok: z.literal(true),
    events: z.array(EventLogRow),
    count: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
});

export const EventsSinceFailure = z.strictObject({
    ok: z.literal(false),
    reason: z.string().min(1),
});

export const EventsSinceResponse = z.union([
    EventsSinceSuccess,
    EventsSinceFailure,
]);

export const EventsStatsRequest = z.looseObject({
    worldId: z.unknown().optional(),
});

export const EventKindStat = z.strictObject({
    kind: z.string().min(1),
    count: z.number().int().nonnegative(),
    firstAt: z.number().int(),
    lastAt: z.number().int(),
});

export const EventsStatsSuccess = z.strictObject({
    ok: z.literal(true),
    kinds: z.array(EventKindStat),
});

export const EventsStatsFailure = z.strictObject({
    ok: z.literal(false),
    reason: z.string().min(1),
});

export const EventsStatsResponse = z.union([
    EventsStatsSuccess,
    EventsStatsFailure,
]);

export default {
    EVENT_LOG_LIMITS,
    EventLogCursor,
    EventsSinceRequest,
    EventLogRow,
    EventsSinceResponse,
    EventsSinceSuccess,
    EventsSinceFailure,
    EventsStatsRequest,
    EventKindStat,
    EventsStatsResponse,
    EventsStatsSuccess,
    EventsStatsFailure,
};