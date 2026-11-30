/**
 * board 域**真实 socket 读路径**契约（zod）。
 *
 * 事实来源（照代码建模，不另造协议）：
 *   · `src/agent/library/board_server.js` 的 `board:list` / `board:get` / `board:set-state`
 *   · `src/logic/board/state.js` 的 `JOB_STATE`（兼容入口仍从 board_store 导出）
 *   · `src/logic/board/mapper.js` 的 `mapBoardRow()`（旧名 `rowToJob()` 兼容）
 *   · `src/agent/library/board_client.js` 的真实调用载荷
 *
 * 这里只放形状与取值范围；状态机是否允许某次转移仍由 `logic/board/state.js` 判定。
 */

import { z } from 'zod';

/**
 * 任务状态清单 —— 必须与 `board_store.js` 的 `JOB_STATE` 逐项一致。
 * 不要只保留“常用状态子集”：客户端类型也不能比服务端事实更窄。
 */
export const BOARD_STATES = Object.freeze([
    'pending',
    'ready',
    'claimed',
    'running',
    'paused',
    'blocked',
    'done',
    'failed',
    'cancelled',
]);

/** 任务状态。 */
export const BoardState = z.enum(BOARD_STATES);

/** `board:list` 的 scope 三档；未知 scope 由服务端明确拒绝，绝不默默当 mine。 */
export const BoardScope = z.enum(['mine', 'claimable', 'all']);

/**
 * `board:add` 请求。适配器还会按技能注册表、manifest 参数和 service 规则继续校验；
 * 这里锁的是传输字段形状与范围，不代表技能一定存在。
 */
export const BoardAddRequest = z.looseObject({
    skill: z.string().min(1),
    args: z.unknown().optional(),
    kind: z.string().min(1).optional(),
    parentId: z.string().min(1).nullable().optional(),
    title: z.string().nullable().optional(),
    why: z.string().nullable().optional(),
    priority: z.number().int().min(0).max(9).optional(),
    source: z.string().nullable().optional(),
    assignee: z.string().min(1).nullable().optional(),
    requires: z.unknown().optional(),
    claims: z.unknown().optional(),
    state: BoardState.optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    notBefore: z.number().int().nullable().optional(),
    repeat: z.object({ everyMs: z.number().int() }).nullable().optional(),
    dependsOn: z.unknown().optional(),
    progress: z.unknown().optional(),
    checkpoint: z.unknown().optional(),
    result: z.unknown().optional(),
    interrupted: z.unknown().optional(),
});

/**
 * `board:list` 请求。
 *
 * 兼容真实客户端的 `states: null`（`board_client.refresh()` 会把缺省数组序列化为 null），
 * 并用 loose object 接收未知扩展字段，避免旧/新客户端只因多带了一个提示字段而被误杀。
 */
export const BoardListRequest = z.looseObject({
    scope: BoardScope.optional(),
    state: BoardState.optional(),
    states: z.array(BoardState).nullable().optional(),
    mine: z.string().min(1).optional(),
    skill: z.string().min(1).optional(),
    openOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
});

/** 任务进度视图：真实前端会读取 count/want/item；其余字段由 loose 保留。 */
const BoardProgressView = z.looseObject({
    count: z.number().nullable().optional(),
    want: z.number().nullable().optional(),
    item: z.string().nullable().optional(),
});

/** 结果/中断视图：面板稳定读取 code/message；其余诊断字段由 loose 保留。 */
const BoardOutcomeView = z.looseObject({
    code: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
});

/**
 * 任务条目视图 —— 形状对齐 `board_store.rowToJob()` 的真实输出。
 *
 * 关键字段钉住；JSON 列（args/requires/claims/progress/checkpoint/result/interrupted/
 * dependsOn）的实际结构随技能而异，按 unknown 保留，不用伪精确类型误导前端。
 * `lease_owner`/`lease_until` 已被 `rowToJob()` 合并为 `lease`，`repeat_ms` 已转成 `repeat`。
 */
export const BoardJobView = z.looseObject({
    id: z.string().min(1),
    kind: z.string(),
    parentId: z.string().nullable(),
    title: z.string().nullable(),
    skill: z.string().nullable(),
    args: z.unknown(),
    why: z.string().nullable(),
    priority: z.number().int(),
    source: z.string().nullable(),
    assignee: z.string().nullable(),
    requires: z.unknown(),
    claims: z.unknown(),
    state: BoardState,
    attempts: z.number().int().min(0),
    maxAttempts: z.number().int().min(0),
    lease: z.looseObject({
        owner: z.string().nullable(),
        until: z.number().int().nullable(),
    }),
    progress: BoardProgressView.nullable(),
    checkpoint: z.unknown(),
    result: BoardOutcomeView.nullable(),
    interrupted: BoardOutcomeView.nullable(),
    notBefore: z.number().int().nullable(),
    repeat: z.object({ everyMs: z.number().int() }).nullable(),
    dependsOn: z.unknown(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});

/**
 * 失败应答（socket.io ack）。
 * `code` 是可选协议码，`reason` 是人读原因；两者都不能用 boolean 随便替代。
 */
const BoardFailure = z.looseObject({
    ok: z.literal(false),
    code: z.string().min(1).optional(),
    reason: z.string().min(1),
});

/** `board:add` 成功应答：`{ok:true,id,job}`。 */
export const BoardAddSuccess = z.looseObject({
    ok: z.literal(true),
    id: z.string().min(1),
    job: BoardJobView,
});

/** `board:add` 完整应答。 */
export const BoardAddResponse = z.union([BoardAddSuccess, BoardFailure]);

/** `board:list` 的成功应答：真实服务端返回 `{ok:true,jobs,scope}`。 */
export const BoardListSuccess = z.looseObject({
    ok: z.literal(true),
    jobs: z.array(BoardJobView),
    scope: BoardScope,
});

/** `board:list` 完整应答。 */
export const BoardListResponse = z.union([BoardListSuccess, BoardFailure]);

/**
 * `board:get` 请求：当前真实调用既发 `{id}`，也兼容旧调用直接发裸字符串 id。
 * 对象分支保持 loose，避免客户端附带的追踪字段被误判。
 */
export const BoardGetRequest = z.union([
    z.string().min(1),
    z.looseObject({ id: z.string().min(1) }),
]);

/** `board:get` 成功应答：job 必须存在，但值允许为 null（“查无此单”是正常结果）。 */
export const BoardGetSuccess = z.looseObject({
    ok: z.literal(true),
    job: BoardJobView.nullable(),
});

/** `board:get` 完整应答。 */
export const BoardGetResponse = z.union([BoardGetSuccess, BoardFailure]);

/** `board:set-state` 请求；state 使用完整九状态枚举。 */
export const BoardSetStateRequest = z.looseObject({
    id: z.string().min(1),
    state: BoardState,
    reason: z.string().optional(),
    attemptSeq: z.number().int().min(1).nullable().optional(),
});

/** `board:set-state` 成功应答：服务端回写后的最新任务视图。 */
export const BoardSetStateSuccess = z.looseObject({
    ok: z.literal(true),
    job: BoardJobView,
});

/** `board:set-state` 完整应答。 */
export const BoardSetStateResponse = z.union([BoardSetStateSuccess, BoardFailure]);

export default {
    BOARD_STATES,
    BoardState,
    BoardScope,
    BoardAddRequest,
    BoardListRequest,
    BoardJobView,
    BoardAddSuccess,
    BoardAddResponse,
    BoardListSuccess,
    BoardListResponse,
    BoardGetRequest,
    BoardGetSuccess,
    BoardGetResponse,
    BoardSetStateRequest,
    BoardSetStateSuccess,
    BoardSetStateResponse,
};