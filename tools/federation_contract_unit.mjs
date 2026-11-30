/**
 * federation 契约单元测试：公开视图必须拒绝凭据/内部字段。
 */
import assert from 'node:assert/strict';
import * as F from '../src/api/federation.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

const grant = {
    grantId: 'vg-1', hostId: 'host', guestId: 'guest', issuedAt: 1,
    expiresAt: 2, maxUses: 1, usedCount: 0, usedAt: null, revokedAt: null, note: 'n',
};
const peer = { peerId: 'peer-1', lastAddr: '127.0.0.1', firstSeen: 1, lastSeen: 2, cardSeq: 3 };
const allowed = { peerId: 'peer-1', addedAt: 1, note: null };

check('VisitGrantPublic accepts only the public grant fields', F.VisitGrantPublic.safeParse(grant).success);
check('VisitGrantPublic rejects token', !F.VisitGrantPublic.safeParse({ ...grant, token: 'secret' }).success);
check('VisitGrantPublic rejects token_sha256', !F.VisitGrantPublic.safeParse({ ...grant, token_sha256: 'hash' }).success);
check('KnownPeerPublic rejects pubkey', !F.KnownPeerPublic.safeParse({ ...peer, pubkey: 'pem' }).success);
check('KnownPeerPublic rejects card_json', !F.KnownPeerPublic.safeParse({ ...peer, card_json: '{}' }).success);
check('KnownPeerPublic rejects sig', !F.KnownPeerPublic.safeParse({ ...peer, sig: 'sig' }).success);

const issueOk = { ok: true, grantId: 'vg-1', token: 'once', idempotent: false, expiresAt: 2, maxUses: 1 };
check('GrantIssue accepts the one-time token response', F.FederationGrantIssueResponse.safeParse(issueOk).success);
check('GrantIssue rejects token_sha256', !F.FederationGrantIssueResponse.safeParse({ ...issueOk, token_sha256: 'hash' }).success);
check('GrantList accepts public rows', F.FederationGrantListResponse.safeParse({ ok: true, grants: [grant], count: 1 }).success);
check('GrantList rejects a leaked token in a row', !F.FederationGrantListResponse.safeParse({
    ok: true, grants: [{ ...grant, token: 'leak' }], count: 1,
}).success);
check('Status accepts public views', F.FederationStatusResponse.safeParse({
    ok: true, grants: [grant], knownPeers: [peer], allowedPeers: [allowed], visitorWired: false,
}).success);
check('Status rejects leaked pubkey', !F.FederationStatusResponse.safeParse({
    ok: true, grants: [grant], knownPeers: [{ ...peer, pubkey: 'pem' }], allowedPeers: [allowed], visitorWired: false,
}).success);
check('RelationsSince accepts public rows', F.FederationRelationsSinceResponse.safeParse({
    ok: true, cursor: 10, rows: [{ from: 'a', to: 'b', affinity: 1, tags: [], updatedAt: 10 }], count: 1,
}).success);
check('RelationsPush accepts current result shape', F.FederationRelationsPushResponse.safeParse({
    ok: true, inserted: 1, updated: 0, identical: 0, older: 0, conflicts: 0, rejected: [], cursor: 10,
}).success);
check('RelationsPush accepts rejected-only failure without reason', F.FederationRelationsPushResponse.safeParse({ ok: false, rejected: [{ index: 0, reason: 'delta-invalid' }] }).success);
check('Failure shape remains roomy for reason/detail', F.FederationFailure.safeParse({ ok: false, reason: 'bad-token', detail: 'x' }).success);

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);