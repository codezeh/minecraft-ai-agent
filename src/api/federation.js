/**
 * federation 域的 socket 契约（wire 形状）。
 *
 * 这里只描述协议形状与公开视图，不实现凭证、TOFU、关系合并或 SQL。
 * 请求 schema 在第一阶段保持宽松：现有 handler 的语义错误码/错误顺序由
 * service/logic 继续负责；响应 schema 对公开视图使用 strict object，确保
 * token / token_sha256 / pubkey / card_json / sig 不能作为“额外字段”漏出。
 */

import { z } from 'zod';

/** 与 federation.js 的公开范围保持同数；真正值域仍由 logic 判定。 */
export const FEDERATION_LIMITS = Object.freeze({
    DEFAULT_GRANT_TTL_MS: 10 * 60_000,
    MAX_GRANT_TTL_MS: 24 * 60 * 60_000,
    MAX_GRANT_USES: 32,
    MAX_PEER_ID_LEN: 64,
});

const UnknownOptional = z.unknown().optional();

/** 失败回执的公共形状；detail 只用于排障，不应包含凭据。 */
export const FederationFailure = z.strictObject({
    ok: z.literal(false),
    reason: z.string().min(1),
    peerId: z.string().nullable().optional(),
    detail: z.string().optional(),
});

/** 凭证预览行：白名单字段，绝不包含 token / token_sha256。 */
export const VisitGrantPublic = z.strictObject({
    grantId: z.string().min(1),
    hostId: z.string().optional(),
    guestId: z.string().optional(),
    issuedAt: z.number().int().optional(),
    expiresAt: z.number().int().optional(),
    maxUses: z.number().int().optional(),
    usedCount: z.number().int().optional(),
    usedAt: z.number().int().nullable().optional(),
    revokedAt: z.number().int().nullable().optional(),
    note: z.string().nullable().optional(),
});

/** 已知对端行：公钥/card_json 只在 logic 内部使用，不进入 wire。 */
export const KnownPeerPublic = z.strictObject({
    peerId: z.string().min(1),
    lastAddr: z.string().nullable(),
    firstSeen: z.number().int(),
    lastSeen: z.number().int(),
    cardSeq: z.number().int(),
});

/** 凭证签发时唯一允许出现 token 的回执。 */
export const FederationGrantIssueRequest = z.looseObject({
    hostId: UnknownOptional,
    guestId: UnknownOptional,
    ttlMs: UnknownOptional,
    maxUses: UnknownOptional,
    note: UnknownOptional,
});

export const FederationGrantIssueSuccess = z.strictObject({
    ok: z.literal(true),
    grantId: z.string().min(1),
    token: z.string().min(1).nullable(),
    idempotent: z.boolean(),
    expiresAt: z.number().int(),
    maxUses: z.number().int(),
    usedCount: z.number().int().optional(),
});

export const FederationGrantIssueResponse = z.union([
    FederationGrantIssueSuccess,
    FederationFailure,
]);

/** revoke 兼容旧的裸字符串与 {grantId} 两种形状。 */
export const FederationGrantRevokeRequest = z.union([
    z.string(),
    z.looseObject({ grantId: UnknownOptional }),
]);

export const FederationGrantRevokeSuccess = z.strictObject({
    ok: z.literal(true),
    grantId: z.string().min(1),
    alreadyRevoked: z.boolean(),
});

export const FederationGrantRevokeResponse = z.union([
    FederationGrantRevokeSuccess,
    FederationFailure,
]);

export const FederationGrantListRequest = z.looseObject({
    hostId: UnknownOptional,
    guestId: UnknownOptional,
    limit: UnknownOptional,
});

export const FederationGrantListSuccess = z.strictObject({
    ok: z.literal(true),
    grants: z.array(VisitGrantPublic),
    count: z.number().int().nonnegative(),
});

export const FederationGrantListResponse = z.union([
    FederationGrantListSuccess,
    FederationFailure,
]);

/** card 的字段验证（version/signature/TOFU）仍由 logic/federation 负责。 */
export const FederationCardAcceptRequest = z.looseObject({
    v: UnknownOptional,
    peerId: UnknownOptional,
    pubkey: UnknownOptional,
    addr: UnknownOptional,
    caps: UnknownOptional,
    seq: UnknownOptional,
    at: UnknownOptional,
    sig: UnknownOptional,
});

export const FederationCardAcceptSuccess = z.strictObject({
    ok: z.literal(true),
    peerId: z.string().min(1),
    seq: z.number().int(),
    firstSeen: z.number().int(),
    lastSeen: z.number().int(),
    newPeer: z.boolean(),
});

export const FederationCardAcceptResponse = z.union([
    FederationCardAcceptSuccess,
    FederationFailure,
]);

export const FederationCardListRequest = z.looseObject({
    limit: UnknownOptional,
});

export const FederationCardListSuccess = z.strictObject({
    ok: z.literal(true),
    peers: z.array(KnownPeerPublic),
    count: z.number().int().nonnegative(),
});

export const FederationCardListResponse = z.union([
    FederationCardListSuccess,
    FederationFailure,
]);

export const FederationRelationsSinceRequest = z.looseObject({
    since: UnknownOptional,
    limit: UnknownOptional,
    // 兼容旧客户端字段，但 panel 查询不得用它触发审计写入。
    sourcePeerId: UnknownOptional,
});

export const FederationRelationRow = z.strictObject({
    from: z.string().min(1),
    to: z.string().min(1),
    affinity: z.number().int(),
    tags: z.array(z.string()),
    updatedAt: z.number().int(),
});

export const FederationRelationsSinceSuccess = z.strictObject({
    ok: z.literal(true),
    cursor: z.number().int().nullable(),
    rows: z.array(FederationRelationRow),
    count: z.number().int().nonnegative(),
});

export const FederationRelationsSinceResponse = z.union([
    FederationRelationsSinceSuccess,
    FederationFailure,
]);

export const FederationRelationsPushRequest = z.looseObject({
    rows: UnknownOptional,
    sourcePeerId: UnknownOptional,
});

const RejectedRelationRow = z.strictObject({
    index: z.number().int().nonnegative(),
    reason: z.string().min(1),
});

export const FederationRelationsPushSuccess = z.strictObject({
    ok: z.literal(true),
    inserted: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    identical: z.number().int().nonnegative(),
    older: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    rejected: z.array(RejectedRelationRow),
    cursor: z.number().int().nonnegative(),
});

export const FederationRelationsPushFailure = z.strictObject({
    ok: z.literal(false),
    // global_store 在“全部行被拒绝”时会返回 ok:false + rejected，但没有 reason。
    reason: z.string().min(1).optional(),
    inserted: z.number().int().nonnegative().optional(),
    updated: z.number().int().nonnegative().optional(),
    identical: z.number().int().nonnegative().optional(),
    older: z.number().int().nonnegative().optional(),
    conflicts: z.number().int().nonnegative().optional(),
    rejected: z.array(RejectedRelationRow).optional(),
    cursor: z.number().int().nonnegative().optional(),
    detail: z.string().optional(),
});

export const FederationRelationsPushResponse = z.union([
    FederationRelationsPushSuccess,
    FederationRelationsPushFailure,
]);

export const FederationStatusRequest = z.looseObject({});

export const FederationStatusSuccess = z.strictObject({
    ok: z.literal(true),
    grants: z.array(VisitGrantPublic),
    knownPeers: z.array(KnownPeerPublic),
    allowedPeers: z.array(z.strictObject({
        peerId: z.string().min(1),
        addedAt: z.number().int(),
        note: z.string().nullable(),
    })),
    visitorWired: z.boolean(),
});

export const FederationStatusResponse = z.union([
    FederationStatusSuccess,
    FederationFailure,
]);

export default {
    FEDERATION_LIMITS,
    FederationFailure,
    VisitGrantPublic,
    KnownPeerPublic,
    FederationGrantIssueRequest,
    FederationGrantIssueResponse,
    FederationGrantIssueSuccess,
    FederationGrantRevokeRequest,
    FederationGrantRevokeResponse,
    FederationGrantRevokeSuccess,
    FederationGrantListRequest,
    FederationGrantListResponse,
    FederationGrantListSuccess,
    FederationCardAcceptRequest,
    FederationCardAcceptResponse,
    FederationCardAcceptSuccess,
    FederationCardListRequest,
    FederationCardListResponse,
    FederationCardListSuccess,
    FederationRelationsSinceRequest,
    FederationRelationsSinceResponse,
    FederationRelationsSinceSuccess,
    FederationRelationsPushRequest,
    FederationRelationsPushResponse,
    FederationRelationsPushSuccess,
    FederationRelationsPushFailure,
    FederationRelationRow,
    FederationStatusRequest,
    FederationStatusResponse,
    FederationStatusSuccess,
};