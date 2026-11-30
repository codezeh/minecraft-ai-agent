/**
 * api 层总入口：**事件名 → 契约** 的注册表 + 生成器用的 schema 清单。
 *
 * ★ 两个消费者，一份真相：
 *   1. 服务端（`mindserver.js`）在**入站**处按事件名查 schema 校验参数；
 *      `tools/gen_api_types.mjs` 读 `SCHEMAS` 生成 `web/src/api/types.gen.ts`。
 *   2. 二者都只 import 本文件 —— 不存在"生成器的清单"和"运行时的清单"两份，
 *      所以**不会出现"类型生成了但没校验"或"校验了但类型没生成"的漂移**。
 *
 * ★ 与 `events.js` 的分工：
 *   `events.js` 是骨架期的通用登记表（`defineEvent` / `parseEventPayload`，含示例事件）。
 *   本文件是**已接线**事件的清单：名字与 `mindserver.js` / `mindserver_proxy.js` 里的
 *   真实 `socket.on(...)` / `socket.emit(...)` **逐字一致**（每条都写了出处行）。
 *   两者不合并，是因为 `events.js` 的示例条目带 `exampleOnly: true`，
 *   合并会让"哪些已经接上真线"这件事重新变模糊。
 */

import * as agentsApi from './agents.js';
import * as terrainApi from './terrain.js';
import * as boardApi from './board.js';
import * as jobsApi from './jobs.js';
import * as identityApi from './identity.js';
import * as federationApi from './federation.js';
import * as eventLogApi from './event-log.js';
import * as configApi from './config.js';

/**
 * 已接线事件的契约登记表：`事件名 → { schema, direction, summary, source }`。
 *
 * `direction`：
 *   · `'out'` 服务端 → 客户端（目前只有 `state-update`）；
 *   · `'in'`  客户端 → 服务端（入站，必须校验）。
 *
 * `response`（可选）：这个事件的**应答**形状（socket.io 的 ack 载荷）。
 *   ★ 为什么挂在同一条目上而不是另起一行：注册表是「事件名 → 契约」，
 *     同名事件不能有两条（一入一出会互相覆盖，谁后写谁赢 = 运气问题）。
 *     应答与请求同属"这一次调用"的契约，放一起才能保证"要么都有、要么都没有"。
 *   ★ 应答校验**只在开发模式/开关打开时**跑（见 `mindserver.js` 的接入点），
 *     因为应答校验是在返回路径上，生产环境加它不是"更安全"而是纯开销；
 *     而形状漂移是开发期该发现的问题。
 *
 * `source` 写**出处**（文件 + 函数），因为事件名最容易在这里写错一个字符。
 */
export const EVENT_SCHEMAS = new Map([
    ['state-update', {
        schema: agentsApi.StateUpdatePayload,
        direction: 'out',
        summary: '服务端每秒（内容变化时 + 10s 心跳）广播的所有 bot 全量状态',
        source: 'mindserver.js broadcastStates() → listener.emit(\'state-update\', states)',
    }],
    ['request-terrain', {
        schema: terrainApi.TerrainRequest,
        response: terrainApi.TerrainResponse,
        direction: 'in',
        summary: '面板拉取某只 bot 的 3D 地形（opts 部分；agentName 是独立参数）',
        source: 'mindserver.js socket.on(\'request-terrain\', (agentName, opts, cb))',
    }],
    ['get-terrain', {
        schema: terrainApi.TerrainRequest,
        response: terrainApi.TerrainResponse,
        direction: 'in',
        summary: '控制面转发给 agent 的地形拉取请求（与 request-terrain 同一份 opts 契约）',
        source: 'mindserver_proxy.js socket.on(\'get-terrain\', (opts, callback))',
    }],
    ['board:list', {
        schema: boardApi.BoardListRequest,
        response: boardApi.BoardListResponse,
        direction: 'in',
        summary: '面板/agent 读取任务板列表（scope + 单状态/多状态过滤；limit 1..500）',
        source: "board_server.js socket.on('board:list', (filter, cb)) → ack({ok:true,jobs,scope})",
    }],
    ['board:get', {
        schema: boardApi.BoardGetRequest,
        response: boardApi.BoardGetResponse,
        direction: 'in',
        summary: '读取一张任务单；请求兼容裸 id 与 {id}，成功时 job 可为 null',
        source: "board_server.js socket.on('board:get', (payload, cb)) → ack({ok:true,job})",
    }],
    ['board:set-state', {
        schema: boardApi.BoardSetStateRequest,
        response: boardApi.BoardSetStateResponse,
        direction: 'in',
        summary: '取消/暂停/恢复任务单（state 使用完整 JOB_STATE 枚举）',
        source: "board_server.js socket.on('board:set-state', (payload, cb)) → ack({ok:true,job})",
    }],
    ['board:add', {
        schema: boardApi.BoardAddRequest,
        response: boardApi.BoardAddResponse,
        direction: 'in',
        summary: '新增任务单；adapter 还负责技能/参数、身份、限流与未终结单上限',
        source: "board_server.js socket.on('board:add', (job, cb)) → controller → service",
    }],
    ['job:list', {
        schema: jobsApi.JobListRequest,
        response: jobsApi.JobListResponse,
        direction: 'in',
        summary: '面板读取某只 bot 的最近作业；位置参数为 (agentName, options)',
        source: "panel_job_server.js socket.on('job:list', (agentName, options, ack))",
    }],
    ['job:stop', {
        schema: jobsApi.JobStopRequest,
        response: jobsApi.JobStopResponse,
        direction: 'in',
        summary: '面板停止一条作业；请求位置参数为 (agentName, jobId)',
        source: "panel_job_server.js socket.on('job:stop', (agentName, jobId, ack))",
    }],
    ['job:retry', {
        schema: jobsApi.JobRetryRequest,
        response: jobsApi.JobRetryResponse,
        direction: 'in',
        summary: '面板重试一条终态作业，agent 会创建新作业 id',
        source: "panel_job_server.js socket.on('job:retry', (agentName, jobId, ack))",
    }],
    ['job:state', {
        schema: jobsApi.JobStateRequest,
        direction: 'in',
        summary: 'agent 上报作业状态；只允许 agent 身份且必须绑定到同名 bot',
        source: "panel_job_server.js socket.on('job:state', (agentName, view))",
    }],
    ['job:changed', {
        schema: jobsApi.JobChangedPayload,
        direction: 'out',
        summary: '服务端把 agent 的作业状态广播给所有面板，位置参数为 (agentName, frame)',
        source: "panel_job_server.js io.emit('job:changed', name, frame)",
    }],
    ['start-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '启动一只 bot（参数元组 [agentName, {requestId}?]；ack 不计入契约）',
        source: 'mindserver.js socket.on(\'start-agent\', …)（SEC-07 幂等）',
    }],
    ['stop-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '停止一只 bot（参数元组 [agentName, {requestId}?]；ack 不计入契约）',
        source: 'mindserver.js socket.on(\'stop-agent\', …)（SEC-07 幂等）',
    }],
    // ★ 下面两条与 start/stop **共用同一份参数元组契约**：四个控制事件都经
    //   `idempotentHandler` → `parseControlArgs`（`mindserver.js`，函数名定位而非行号：
    //   行号会随任何一次编辑失效，而这种注释一旦错就是在骗下一个人），
    //   也就是 meta 在**倒数第二**、ack 永远**最后一位**。
    //   之所以仍逐条登记：注册表的用途是"按事件名查形状"，一条没登记的事件
    //   在 `parseEvent` 里会抛"未登记" —— 那正是我们想要的行为（加 handler 必须登记契约），
    //   但如果只在需要时登记两条，另外两条就会变成"看起来没契约"的灰区。
    ['restart-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '重启一只 bot（同 start/stop 的参数元组；限 3 次/60 秒，仅面板）',
        source: 'mindserver.js socket.on(\'restart-agent\', …)（SEC-07 幂等）',
    }],
    ['destroy-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '销毁一只 bot（删注册表项；等确认退出才删，限 3 次/60 秒，仅面板）',
        source: 'mindserver.js socket.on(\'destroy-agent\', …)（SEC-07 幂等）',
    }],
    // identity 域：位置参数；callback 不属于契约载荷。
    ['identity-status', {
        schema: identityApi.IdentityStatusRequest,
        response: identityApi.IdentityStatusResponse,
        direction: 'in',
        summary: '面板读取绑定码元数据、绑定、人表、恢复码与当前 owner 策略',
        source: "controller/identity_controller.js socket.on('identity-status', (agentName, cb))",
    }],
    ['identity-issue-code', {
        schema: identityApi.IdentityAgentRequest,
        response: identityApi.IdentityIssueCodeResponse,
        direction: 'in',
        summary: '面板为一只 bot 签发 5 分钟、单次使用的绑定码',
        source: "controller/identity_controller.js socket.on('identity-issue-code', (agentName, cb))",
    }],
    ['identity-bind-player', {
        schema: identityApi.IdentityBindPlayerRequest,
        response: identityApi.IdentityBindPlayerResponse,
        direction: 'in',
        summary: '面板直接把玩家绑定为某只 bot 的 owner/trusted',
        source: "controller/identity_controller.js socket.on('identity-bind-player', (agentName, who, cb))",
    }],
    ['identity-unbind', {
        schema: identityApi.IdentityUnbindRequest,
        response: identityApi.IdentityUnbindResponse,
        direction: 'in',
        summary: '面板按 uuid 或名字移除某只 bot 的绑定缓存，不改 people 权威表',
        source: "controller/identity_controller.js socket.on('identity-unbind', (agentName, who, cb))",
    }],
    ['identity-recovery-issue', {
        schema: identityApi.IdentityRecoveryIssueRequest,
        response: identityApi.IdentityRecoveryIssueResponse,
        direction: 'in',
        summary: '面板为一个人签发一次性恢复码；people 只保存 sha256',
        source: "controller/identity_controller.js socket.on('identity-recovery-issue', (personId, cb))",
    }],
    ['identity-recovery-revoke', {
        schema: identityApi.IdentityRecoveryRevokeRequest,
        response: identityApi.IdentityRecoveryRevokeResponse,
        direction: 'in',
        summary: '面板作废某个人尚未使用的恢复码',
        source: "controller/identity_controller.js socket.on('identity-recovery-revoke', (personId, cb))",
    }],
    ['identity-avatar-relink', {
        schema: identityApi.IdentityAvatarRelinkRequest,
        response: identityApi.IdentityAvatarRelinkResponse,
        direction: 'in',
        summary: '面板把一只 bot 退役后改挂到另一个人；不重写绑定缓存',
        source: "controller/identity_controller.js socket.on('identity-avatar-relink', (agentName, personId, cb))",
    }],
    // agent → mindserver 的身份写 RPC：agentName 由服务端凭据/通道推导。
    ['identity-claim', {
        schema: identityApi.IdentityClaimRequest,
        response: identityApi.IdentityClaimResponse,
        direction: 'in',
        summary: 'agent 用一次性绑定码完成 claim；文件写入只在 mindserver service 内发生',
        source: "controller/identity_controller.js socket.on('identity-claim', (payload, cb))",
    }],
    ['identity-recover', {
        schema: identityApi.IdentityRecoverRequest,
        response: identityApi.IdentityRecoverResponse,
        direction: 'in',
        summary: 'agent 用一次性恢复码找回分身；核销/退役/改挂由 mindserver service 完成',
        source: "controller/identity_controller.js socket.on('identity-recover', (payload, cb))",
    }],
    ['identity-record-invite', {
        schema: identityApi.IdentityRecordInviteRequest,
        response: identityApi.IdentityRecordInviteResponse,
        direction: 'in',
        summary: 'agent 在白名单成功后请求服务端记录邀请人与 person',
        source: "controller/identity_controller.js socket.on('identity-record-invite', (payload, cb))",
    }],
    ['identity-record-revoke', {
        schema: identityApi.IdentityRecordRevokeRequest,
        response: identityApi.IdentityRecordRevokeResponse,
        direction: 'in',
        summary: 'agent 在白名单移除成功后请求服务端把 person 标成 revoked',
        source: "controller/identity_controller.js socket.on('identity-record-revoke', (payload, cb))",
    }],
    // federation / event-log 域。
    ['federation:grant-issue', {
        schema: federationApi.FederationGrantIssueRequest,
        response: federationApi.FederationGrantIssueResponse,
        direction: 'in',
        summary: '面板签发访客凭证；token 只允许出现在首次成功回执',
        source: "controller/federation_controller.js fedOn('federation:grant-issue')",
    }],
    ['federation:grant-revoke', {
        schema: federationApi.FederationGrantRevokeRequest,
        response: federationApi.FederationGrantRevokeResponse,
        direction: 'in',
        summary: '面板撤销一条访客凭证',
        source: "controller/federation_controller.js fedOn('federation:grant-revoke')",
    }],
    ['federation:grant-list', {
        schema: federationApi.FederationGrantListRequest,
        response: federationApi.FederationGrantListResponse,
        direction: 'in',
        summary: '面板读取凭证公开视图，不含 token/hash',
        source: "controller/federation_controller.js fedOn('federation:grant-list')",
    }],
    ['federation:card-accept', {
        schema: federationApi.FederationCardAcceptRequest,
        response: federationApi.FederationCardAcceptResponse,
        direction: 'in',
        summary: '面板接收对端名片并执行 TOFU/seq 校验',
        source: "controller/federation_controller.js fedOn('federation:card-accept')",
    }],
    ['federation:card-list', {
        schema: federationApi.FederationCardListRequest,
        response: federationApi.FederationCardListResponse,
        direction: 'in',
        summary: '面板读取已知对端公开视图，不含公钥/card_json',
        source: "controller/federation_controller.js fedOn('federation:card-list')",
    }],
    ['federation:relations-since', {
        schema: federationApi.FederationRelationsSinceRequest,
        response: federationApi.FederationRelationsSinceResponse,
        direction: 'in',
        summary: '面板拉取关系增量；panel sourcePeerId 不触发审计写入',
        source: "controller/federation_controller.js fedOn('federation:relations-since')",
    }],
    ['federation:relations-push', {
        schema: federationApi.FederationRelationsPushRequest,
        response: federationApi.FederationRelationsPushResponse,
        direction: 'in',
        summary: '面板推送关系增量，幂等合并由 logic 保持',
        source: "controller/federation_controller.js fedOn('federation:relations-push')",
    }],
    ['federation-status', {
        schema: federationApi.FederationStatusRequest,
        response: federationApi.FederationStatusResponse,
        direction: 'in',
        summary: '面板读取联邦总览；凭证/对端/白名单均为脱敏公开视图',
        source: "controller/federation_controller.js fedOn('federation-status')",
    }],
    ['events:since', {
        schema: eventLogApi.EventsSinceRequest,
        response: eventLogApi.EventsSinceResponse,
        direction: 'in',
        summary: '面板读取事件时间线；响应不含 sourceIp/payloadOk',
        source: "controller/federation_controller.js fedOn('events:since')",
    }],
    ['events:stats', {
        schema: eventLogApi.EventsStatsRequest,
        response: eventLogApi.EventsStatsResponse,
        direction: 'in',
        summary: '面板读取事件 kind 统计',
        source: "controller/federation_controller.js fedOn('events:stats')",
    }],
]);

/**
 * 生成器（`tools/gen_api_types.mjs`）要 emit 的 schema 清单。
 *
 * ★ 为什么单独列一份（而不是扫 `export`）：不是所有导出都是 schema
 *   （`describeIssues` 是函数、`TerrainBBox` 是内部结构）。清单里的每一条都会变成
 *   `types.gen.ts` 里的一个具名类型，**名字即契约名**，所以名字要稳（改名就是破坏性变更）。
 */
export const SCHEMAS = Object.freeze({
    // agents 域
    Vec3: agentsApi.Vec3,
    FullState: agentsApi.FullState,
    AgentStateEntry: agentsApi.AgentStateEntry,
    StateUpdatePayload: agentsApi.StateUpdatePayload,
    RequestMeta: agentsApi.RequestMeta,
    AgentControlArgs: agentsApi.AgentControlArgs,
    // board 域（读路径）
    BoardState: boardApi.BoardState,
    BoardScope: boardApi.BoardScope,
    BoardJobView: boardApi.BoardJobView,
    BoardAddRequest: boardApi.BoardAddRequest,
    BoardAddResponse: boardApi.BoardAddResponse,
    BoardListRequest: boardApi.BoardListRequest,
    BoardListResponse: boardApi.BoardListResponse,
    BoardGetRequest: boardApi.BoardGetRequest,
    BoardGetResponse: boardApi.BoardGetResponse,
    BoardSetStateRequest: boardApi.BoardSetStateRequest,
    BoardSetStateResponse: boardApi.BoardSetStateResponse,
    // job 域
    JobState: jobsApi.JobState,
    JobFrame: jobsApi.JobFrame,
    JobListRequest: jobsApi.JobListRequest,
    JobListResponse: jobsApi.JobListResponse,
    JobStopRequest: jobsApi.JobStopRequest,
    JobStopResponse: jobsApi.JobStopResponse,
    JobRetryRequest: jobsApi.JobRetryRequest,
    JobRetryResponse: jobsApi.JobRetryResponse,
    JobStateRequest: jobsApi.JobStateRequest,
    JobChangedPayload: jobsApi.JobChangedPayload,
    // terrain 域
    TerrainRequest: terrainApi.TerrainRequest,
    TerrainBBox: terrainApi.TerrainBBox,
    TerrainFailPoint: terrainApi.TerrainFailPoint,
    TerrainSuccess: terrainApi.TerrainSuccess,
    TerrainFailure: terrainApi.TerrainFailure,
    TerrainResponse: terrainApi.TerrainResponse,
    // identity 域
    IdentityStatusRequest: identityApi.IdentityStatusRequest,
    IdentityStatusResponse: identityApi.IdentityStatusResponse,
    IdentityAgentRequest: identityApi.IdentityAgentRequest,
    IdentityBindPlayerRequest: identityApi.IdentityBindPlayerRequest,
    IdentityBindPlayerResponse: identityApi.IdentityBindPlayerResponse,
    IdentityUnbindRequest: identityApi.IdentityUnbindRequest,
    IdentityUnbindResponse: identityApi.IdentityUnbindResponse,
    IdentityIssueCodeResponse: identityApi.IdentityIssueCodeResponse,
    IdentityRecoveryIssueRequest: identityApi.IdentityRecoveryIssueRequest,
    IdentityRecoveryIssueResponse: identityApi.IdentityRecoveryIssueResponse,
    IdentityRecoveryRevokeRequest: identityApi.IdentityRecoveryRevokeRequest,
    IdentityRecoveryRevokeResponse: identityApi.IdentityRecoveryRevokeResponse,
    IdentityAvatarRelinkRequest: identityApi.IdentityAvatarRelinkRequest,
    IdentityAvatarRelinkResponse: identityApi.IdentityAvatarRelinkResponse,
    IdentityFailure: identityApi.IdentityFailure,
    IdentityClaimRequest: identityApi.IdentityClaimRequest,
    IdentityClaimResponse: identityApi.IdentityClaimResponse,
    IdentityRecoverRequest: identityApi.IdentityRecoverRequest,
    IdentityRecoverResponse: identityApi.IdentityRecoverResponse,
    IdentityRecordInviteRequest: identityApi.IdentityRecordInviteRequest,
    IdentityRecordInviteResponse: identityApi.IdentityRecordInviteResponse,
    IdentityRecordRevokeRequest: identityApi.IdentityRecordRevokeRequest,
    IdentityRecordRevokeResponse: identityApi.IdentityRecordRevokeResponse,
    IdentityRpcFailure: identityApi.IdentityRpcFailure,
    // federation 域
    FederationFailure: federationApi.FederationFailure,
    VisitGrantPublic: federationApi.VisitGrantPublic,
    KnownPeerPublic: federationApi.KnownPeerPublic,
    FederationGrantIssueRequest: federationApi.FederationGrantIssueRequest,
    FederationGrantIssueResponse: federationApi.FederationGrantIssueResponse,
    FederationGrantRevokeRequest: federationApi.FederationGrantRevokeRequest,
    FederationGrantRevokeResponse: federationApi.FederationGrantRevokeResponse,
    FederationGrantListRequest: federationApi.FederationGrantListRequest,
    FederationGrantListResponse: federationApi.FederationGrantListResponse,
    FederationCardAcceptRequest: federationApi.FederationCardAcceptRequest,
    FederationCardAcceptResponse: federationApi.FederationCardAcceptResponse,
    FederationCardListRequest: federationApi.FederationCardListRequest,
    FederationCardListResponse: federationApi.FederationCardListResponse,
    FederationRelationsSinceRequest: federationApi.FederationRelationsSinceRequest,
    FederationRelationsSinceResponse: federationApi.FederationRelationsSinceResponse,
    FederationRelationsPushRequest: federationApi.FederationRelationsPushRequest,
    FederationRelationsPushResponse: federationApi.FederationRelationsPushResponse,
    FederationStatusRequest: federationApi.FederationStatusRequest,
    FederationStatusResponse: federationApi.FederationStatusResponse,
    // event log 域
    EventLogCursor: eventLogApi.EventLogCursor,
    EventLogRow: eventLogApi.EventLogRow,
    EventsSinceRequest: eventLogApi.EventsSinceRequest,
    EventsSinceResponse: eventLogApi.EventsSinceResponse,
    EventKindStat: eventLogApi.EventKindStat,
    EventsStatsRequest: eventLogApi.EventsStatsRequest,
    EventsStatsResponse: eventLogApi.EventsStatsResponse,
    // config 是 HTTP 面，不进入 EVENT_SCHEMAS
    ConfigGroup: configApi.ConfigGroup,
    ConfigResponse: configApi.ConfigResponse,
    ConfigUpdateBody: configApi.ConfigUpdateBody,
    ConfigSuccessResponse: configApi.ConfigSuccessResponse,
    ConfigErrorResponse: configApi.ConfigErrorResponse,
    ConfigUpdateResponse: configApi.ConfigUpdateResponse,
});

/**
 * 把 zod issues 压成带字段路径的人读原因。
 *
 * 联合类型校验失败时，zod 顶层只给一个 `invalid_union`；真正的字段问题在
 * `issue.errors[*]` 里。这里递归展开并按路径+消息去重，避免把
 * `jobs.0.id` 这类定位信息吞成一句 `(根): Invalid input`。
 */
function formatIssues(error, max = 5) {
    const lines = [];
    const seen = new Set();
    const visit = (issues) => {
        for (const issue of issues ?? []) {
            if (Array.isArray(issue?.errors) && issue.errors.length) {
                for (const branch of issue.errors) visit(branch);
                continue;
            }
            const path = issue?.path?.length ? issue.path.join('.') : '(根)';
            const line = `${path}: ${issue?.message ?? 'Invalid input'}`;
            if (!seen.has(line)) {
                seen.add(line);
                lines.push(line);
            }
        }
    };
    visit(error?.issues);
    return lines.slice(0, max).join('；') || '(根): Invalid input';
}

/**
 * 按事件名校验一次载荷，返回 `{ok:true,data}` 或 `{ok:false,reason}`。
 *
 * ★ 失败**不抛**：调用方要把"客户端发了脏参数"映射成**协议错误回执**
 *   （`get-terrain` 就是 `{ok:false, reason}`），而不是让异常冒到 socket 层
 *   —— 那种表现是"连接莫名断开"，排障时完全看不出是参数问题。
 * ★ 事件未登记**要抛**：那是**编程错误**（谁加了个 handler 忘了登记契约），
 *   静默放过等于让契约变成摆设。
 *
 * @param {string} event
 * @param {unknown} payload
 * @returns {{ok: true, data: unknown} | {ok: false, reason: string}}
 */
export function parseEvent(event, payload) {
    const entry = EVENT_SCHEMAS.get(event);
    if (!entry) {
        throw new Error(`事件 ${event} 未在 src/api/index.js 登记（先登记契约，再接 handler）`);
    }
    const parsed = entry.schema.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    return { ok: false, reason: `${event} 载荷非法：${formatIssues(parsed.error)}` };
}

/** 已登记的事件名（排序，便于文档/诊断稳定输出）。 */
export function listEventSchemas() {
    return [...EVENT_SCHEMAS.keys()].sort();
}

/**
 * 按事件名校验一次**应答**（socket.io ack 载荷），返回 `{ok:true,data}` / `{ok:false,reason}`。
 *
 * ★ 与 `parseEvent` 的分工：`parseEvent` 管"客户端发来的请求"，本函数管"我们/agent 回出去的应答"。
 *   两者都不抛（失败是数据问题），只有"没登记契约"才抛（那是编程错误）。
 *
 * ★ 什么时候调用：**只在开发模式或显式开关打开时**（见 `mindserver.js` 的接入点注释）。
 *   理由同 `state-update` 出站校验：应答在返回路径上，生产环境全量校验是纯开销。
 *
 * @param {string} event
 * @param {unknown} payload
 * @returns {{ok: true, data: unknown} | {ok: false, reason: string}}
 * @throws {Error} 事件未登记，或登记了但没有声明 `response` 契约
 */
export function parseEventResponse(event, payload) {
    const entry = EVENT_SCHEMAS.get(event);
    if (!entry) {
        throw new Error(`事件 ${event} 未在 src/api/index.js 登记（先登记契约，再接 handler）`);
    }
    if (!entry.response) {
        throw new Error(`事件 ${event} 没有声明 response 契约（单方向的入站事件不该走这个函数）`);
    }
    const parsed = entry.response.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    return { ok: false, reason: `${event} 应答形状非法：${formatIssues(parsed.error)}` };
}

export { agentsApi, terrainApi, boardApi, jobsApi, identityApi, federationApi, eventLogApi, configApi };
export * from './agents.js';
export * from './terrain.js';
export * from './board.js';
export * from './identity.js';
export * from './federation.js';
export * from './event-log.js';
export * from './config.js';
