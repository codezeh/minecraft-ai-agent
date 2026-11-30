/**
 * identity 域 socket 契约。
 *
 * 事实来源：identity_controller 的位置参数、identity/local.js 的返回，
 * 以及 identity_store / people_store 的公开 preview 形状。
 *
 * 安全边界：
 *   - status.pendingCodes 是严格对象，**没有 code 字段**；
 *   - 绑定码明文只允许出现在 issueBindingCode 的成功回执；
 *   - 恢复码明文只允许出现在 issueRecoveryCode 的成功回执；
 *   - people/recoveries 视图不包含私钥、恢复码 hash。
 */

import { z } from 'zod';

export const IDENTITY_LEVELS = Object.freeze(['owner', 'trusted']);

/** `(agentName, callback)` 中的请求部分。 */
export const IdentityStatusRequest = z.tuple([z.string().min(1)]);
export const IdentityAgentRequest = z.tuple([z.string().min(1)]);

const BindPlayerInput = z.looseObject({
    name: z.unknown().optional(),
    uuid: z.unknown().nullable().optional(),
    level: z.unknown().optional(),
});

/** 兼容 `(agentName, who, cb)` 与 `(agentName, cb)` 两种调用。 */
export const IdentityBindPlayerRequest = z.union([
    z.tuple([z.string().min(1)]),
    z.tuple([z.string().min(1), BindPlayerInput]),
]);

const UnbindInput = z.looseObject({
    uuid: z.unknown().nullable().optional(),
    name: z.unknown().nullable().optional(),
});

export const IdentityUnbindRequest = z.union([
    z.tuple([z.string().min(1)]),
    z.tuple([z.string().min(1), UnbindInput]),
]);

export const IdentityRecoveryIssueRequest = z.tuple([z.string().min(1)]);
export const IdentityRecoveryRevokeRequest = z.tuple([z.string().min(1)]);

/** 兼容 `(agentName, personId, cb)` 与 `(agentName, cb)`。 */
export const IdentityAvatarRelinkRequest = z.union([
    z.tuple([z.string().min(1)]),
    z.tuple([z.string().min(1), z.string()]),
]);

const IdentityModeView = z.strictObject({
    onlineMode: z.boolean().nullable(),
    source: z.string(),
    effective: z.string(),
    uuidTrusted: z.boolean(),
    sessionMinutes: z.number(),
    reason: z.string(),
});

const IdentityBindingView = z.strictObject({
    uuid: z.string(),
    name: z.string(),
    level: z.string(),
    boundAt: z.number().int(),
    expiresAt: z.number().int(),
    expired: z.boolean(),
    weak: z.boolean(),
});

const IdentityPersonView = z.strictObject({
    id: z.string(),
    name: z.string(),
    aliases: z.array(z.string()),
    state: z.string(),
    avatars: z.array(z.string()),
    retired_avatars: z.array(z.string()),
    invited_by: z.string().nullable(),
    invited_at: z.number(),
    revoked_by: z.string().nullable(),
    revoked_at: z.number(),
});

const IdentityRecoveryView = z.strictObject({
    id: z.string(),
    person_id: z.string(),
    created_at: z.number(),
    expires_at: z.number(),
    created_by: z.string().nullable(),
});

/** 只含元数据；strictObject 把意外新增的 code 字段挡在契约外。 */
const IdentityPendingCodeView = z.strictObject({
    expiresAt: z.number().int(),
    sessionId: z.string().nullable(),
});

const IdentityThisBotPersonView = z.strictObject({
    id: z.string(),
    name: z.string(),
    state: z.string(),
});

export const IdentityStatusSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string(),
    mode: IdentityModeView.nullable(),
    modeError: z.string().nullable(),
    corrupt: z.boolean(),
    backup: z.string().nullable(),
    codesCorrupt: z.boolean(),
    codesBackup: z.string().nullable(),
    pendingCodes: z.array(IdentityPendingCodeView),
    bindings: z.array(IdentityBindingView),
    people: z.array(IdentityPersonView),
    peopleTotal: z.number().int(),
    peopleCorrupt: z.boolean(),
    peopleBackup: z.string().nullable(),
    recoveries: z.array(IdentityRecoveryView),
    thisBotPerson: IdentityThisBotPersonView.nullable(),
});

export const IdentityFailure = z.strictObject({
    ok: z.literal(false),
    reason: z.string().min(1),
});

export const IdentityStatusResponse = z.union([IdentityStatusSuccess, IdentityFailure]);

export const IdentityIssueCodeSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string(),
    code: z.string().min(1),
    expiresAt: z.number().int(),
    ttlMs: z.number().int(),
});
export const IdentityIssueCodeResponse = z.union([IdentityIssueCodeSuccess, IdentityFailure]);

export const IdentityBindPlayerSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string(),
    name: z.string(),
    level: z.string(),
    weak: z.boolean(),
});
export const IdentityBindPlayerResponse = z.union([IdentityBindPlayerSuccess, IdentityFailure]);

export const IdentityUnbindSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string(),
    removed: z.number().int().nonnegative(),
});
export const IdentityUnbindResponse = z.union([IdentityUnbindSuccess, IdentityFailure]);

export const IdentityRecoveryIssueSuccess = z.strictObject({
    ok: z.literal(true),
    personId: z.string(),
    code: z.string().min(1),
    expiresAt: z.number().int(),
    ttlMs: z.number().int(),
});
export const IdentityRecoveryIssueResponse = z.union([IdentityRecoveryIssueSuccess, IdentityFailure]);

export const IdentityRecoveryRevokeSuccess = z.strictObject({
    ok: z.literal(true),
    personId: z.string(),
    removed: z.number().int().nonnegative(),
});
export const IdentityRecoveryRevokeResponse = z.union([IdentityRecoveryRevokeSuccess, IdentityFailure]);

export const IdentityAvatarRelinkSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string(),
    person: z.string(),
    retired: z.number().int().nonnegative(),
});
export const IdentityAvatarRelinkResponse = z.union([IdentityAvatarRelinkSuccess, IdentityFailure]);

/** agent → mindserver：游戏内 !claim。agentName 不由 payload 提供。 */
export const IdentityClaimRequest = z.strictObject({
    code: z.string().min(1).max(64),
    playerName: z.string().min(1).max(64),
    uuid: z.string().min(1).max(128).nullable(),
});

export const IdentityRecoverRequest = z.strictObject({
    code: z.string().min(1).max(128),
    playerName: z.string().min(1).max(64),
    uuid: z.string().min(1).max(128).nullable(),
});

const IdentityRpcPerson = z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
});

export const IdentityClaimSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string().min(1),
    name: z.string().min(1),
    uuid: z.string().nullable(),
    level: z.string().min(1),
    weak: z.boolean(),
    sessionId: z.string().nullable(),
});

export const IdentityRecoverSuccess = z.strictObject({
    ok: z.literal(true),
    agent: z.string().min(1),
    name: z.string().min(1),
    uuid: z.string().nullable(),
    level: z.string().min(1),
    person: IdentityRpcPerson,
    retired: z.number().int().nonnegative(),
});

/** RPC 失败的 reason 保留 domain 语义；detail/ownerName 等只用于生成既有话术。 */
export const IdentityRpcFailure = z.strictObject({
    ok: z.literal(false),
    reason: z.string().min(1),
    detail: z.string().optional(),
    ownerName: z.string().nullable().optional(),
    diagnostic: z.string().nullable().optional(),
    consumed: z.boolean().optional(),
    person: IdentityRpcPerson.nullable().optional(),
    level: z.string().optional(),
    retired: z.number().int().nonnegative().optional(),
});

export const IdentityClaimResponse = z.union([IdentityClaimSuccess, IdentityRpcFailure]);
export const IdentityRecoverResponse = z.union([IdentityRecoverSuccess, IdentityRpcFailure]);

export const IdentityRecordInviteRequest = z.strictObject({
    playerName: z.string().min(1).max(64),
    actorName: z.string().min(1).max(64),
    uuid: z.string().min(1).max(128).nullable(),
});

export const IdentityRecordRevokeRequest = z.strictObject({
    playerName: z.string().min(1).max(64),
    actorName: z.string().min(1).max(64),
    uuid: z.string().min(1).max(128).nullable(),
});

export const IdentityRecordInviteSuccess = z.strictObject({
    ok: z.literal(true),
    player: IdentityRpcPerson,
    created: z.boolean(),
});

export const IdentityRecordRevokeSuccess = z.strictObject({
    ok: z.literal(true),
    changed: z.boolean(),
    person: IdentityRpcPerson.nullable(),
});

export const IdentityRecordInviteResponse = z.union([IdentityRecordInviteSuccess, IdentityRpcFailure]);
export const IdentityRecordRevokeResponse = z.union([IdentityRecordRevokeSuccess, IdentityRpcFailure]);

export default {
    IDENTITY_LEVELS,
    IdentityStatusRequest,
    IdentityStatusSuccess,
    IdentityStatusResponse,
    IdentityAgentRequest,
    IdentityBindPlayerRequest,
    IdentityBindPlayerResponse,
    IdentityUnbindRequest,
    IdentityUnbindResponse,
    IdentityIssueCodeResponse,
    IdentityRecoveryIssueRequest,
    IdentityRecoveryIssueResponse,
    IdentityRecoveryRevokeRequest,
    IdentityRecoveryRevokeResponse,
    IdentityAvatarRelinkRequest,
    IdentityAvatarRelinkResponse,
    IdentityFailure,
    IdentityClaimRequest,
    IdentityClaimResponse,
    IdentityRecoverRequest,
    IdentityRecoverResponse,
    IdentityRecordInviteRequest,
    IdentityRecordInviteResponse,
    IdentityRecordRevokeRequest,
    IdentityRecordRevokeResponse,
    IdentityRpcFailure,
};