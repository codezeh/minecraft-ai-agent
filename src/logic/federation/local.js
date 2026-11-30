/**
 * federation 本地实现壳。
 *
 * 本轮只把“读视图”和 service 接缝放进 logic；凭证签名/核销、名片验签、
 * TOFU 和关系合并仍委托旧的注入接口（legacy）。不在这里重写密码学或 SQL。
 */

export const VISITOR_JUDGEMENT_WIRED = false;

const GRANT_PUBLIC_FIELDS = Object.freeze([
    'grantId', 'hostId', 'guestId', 'issuedAt', 'expiresAt', 'maxUses',
    'usedCount', 'usedAt', 'revokedAt', 'note',
]);

export function projectGrantRow(row) {
    const out = {};
    if (!row || typeof row !== 'object') return out;
    for (const key of GRANT_PUBLIC_FIELDS) {
        if (row[key] !== undefined) out[key] = row[key];
    }
    return out;
}

export function projectKnownPeerRow(row) {
    if (!row || typeof row !== 'object') return {};
    return {
        peerId: row.peerId,
        lastAddr: row.lastAddr ?? null,
        firstSeen: row.firstSeen,
        lastSeen: row.lastSeen,
        cardSeq: row.cardSeq,
    };
}

export function projectAllowedPeerRow(row) {
    if (!row || typeof row !== 'object') return {};
    return {
        peerId: row.peerId,
        addedAt: row.addedAt,
        note: row.note ?? null,
    };
}

function readersOf(deps) {
    return deps.readers && typeof deps.readers === 'object' ? deps.readers : deps;
}

function legacyOf(deps) {
    return deps.legacy && typeof deps.legacy === 'object' ? deps.legacy : deps;
}

function requireReader(deps, name) {
    const fn = readersOf(deps)[name];
    if (typeof fn !== 'function') throw new Error(`federation/local 需要注入 readers.${name}()`);
    return fn;
}

function requireLegacy(deps, name, alias) {
    const legacy = legacyOf(deps);
    const fn = legacy[name] ?? (alias ? legacy[alias] : null);
    if (typeof fn !== 'function') throw new Error(`federation/local 需要注入 legacy.${name}()`);
    return fn;
}

function relationRows(out) {
    const rows = Array.isArray(out?.rows) ? out.rows : [];
    return rows.map((r) => ({
        from: r.from,
        to: r.to,
        affinity: r.affinity,
        tags: Array.isArray(r.tags) ? r.tags : [],
        updatedAt: r.updatedAt,
    }));
}

/**
 * @param {{readers?: object, legacy?: object}} deps
 */
export function createLocalFederationImpl(deps = {}) {
    return {
        /** 写方法委托旧注入接口；返回/日志/错误码保持调用方原样。 */
        issueGrant(input, context) {
            return requireLegacy(deps, 'issueGrant', 'federationIssueGrant')(input, context);
        },

        revokeGrant(input, context) {
            return requireLegacy(deps, 'revokeGrant', 'federationRevokeGrant')(input, context);
        },

        acceptCard(input, context) {
            return requireLegacy(deps, 'acceptCard', 'federationAcceptCard')(input, context);
        },

        pushRelations(input, context) {
            return requireLegacy(deps, 'pushRelations', 'federationRelationsPush')(input, context);
        },

        /** 读方法强制向注入的 reader 请求 readOnly:true。 */
        listGrants(input = {}) {
            const p = input && typeof input === 'object' ? input : {};
            const rows = requireReader(deps, 'previewVisitGrants')({
                hostId: p.hostId,
                guestId: p.guestId,
                limit: p.limit,
                readOnly: true,
            }) ?? [];
            const grants = rows.map(projectGrantRow);
            return { ok: true, grants, count: grants.length };
        },

        listCards(input = {}) {
            const p = input && typeof input === 'object' ? input : {};
            const rows = requireReader(deps, 'listKnownPeers')({
                limit: p.limit,
                readOnly: true,
            }) ?? [];
            const peers = rows.map(projectKnownPeerRow);
            return { ok: true, peers, count: peers.length };
        },

        /**
         * 面板查询不把 sourcePeerId 传给 reader：该字段只能由可信 peer
         * transport 在未来的写/审计上下文里提供，不能让 panel 触发审计写入。
         */
        relationsSince(input = {}) {
            const p = input && typeof input === 'object' ? input : {};
            const out = requireReader(deps, 'exportRelationDelta')({
                since: p.since ?? 0,
                limit: p.limit,
                readOnly: true,
            });
            const rows = relationRows(out);
            const cursor = out?.cursor == null ? null
                : Number.isFinite(Number(out.cursor)) ? Number(out.cursor) : null;
            return {
                ok: true,
                cursor,
                rows,
                count: rows.length,
            };
        },

        status() {
            const grants = (requireReader(deps, 'previewVisitGrants')({
                limit: 200,
                readOnly: true,
            }) ?? []).map(projectGrantRow);
            const knownPeers = (requireReader(deps, 'listKnownPeers')({
                limit: 200,
                readOnly: true,
            }) ?? []).map(projectKnownPeerRow);
            const allowedPeers = (requireReader(deps, 'listAllowedPeers')({
                readOnly: true,
            }) ?? []).map(projectAllowedPeerRow);
            return {
                ok: true,
                grants,
                knownPeers,
                allowedPeers,
                visitorWired: VISITOR_JUDGEMENT_WIRED,
            };
        },
    };
}

export default createLocalFederationImpl;