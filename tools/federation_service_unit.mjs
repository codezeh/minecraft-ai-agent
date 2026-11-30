/**
 * federation service/logic 壳测试：只读参数、公开视图和写方法委托。
 */
import * as F from '../src/api/federation.js';
import { federation } from '../src/service/federation.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import { createLocalFederationImpl } from '../src/logic/federation/local.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

const calls = [];
const readers = {
    previewVisitGrants(opts) { calls.push(['previewVisitGrants', opts]); return [{ grantId: 'g', token: 'leak', token_sha256: 'hash' }]; },
    listKnownPeers(opts) { calls.push(['listKnownPeers', opts]); return [{ peerId: 'p', pubkey: 'leak', card_json: 'x', lastAddr: null, firstSeen: 1, lastSeen: 2, cardSeq: 3 }]; },
    listAllowedPeers(opts) { calls.push(['listAllowedPeers', opts]); return [{ peerId: 'p', addedAt: 1, note: null }]; },
    exportRelationDelta(opts) { calls.push(['exportRelationDelta', opts]); return { cursor: 9, rows: [{ from: 'a', to: 'b', affinity: 1, tags: ['x'], updatedAt: 9 }] }; },
};
const legacyCalls = [];
const legacy = {
    issueGrant(input, context) { legacyCalls.push(['issueGrant', input, context]); return { ok: true, kind: 'issue' }; },
    revokeGrant(input, context) { legacyCalls.push(['revokeGrant', input, context]); return { ok: true, kind: 'revoke' }; },
    acceptCard(input, context) { legacyCalls.push(['acceptCard', input, context]); return { ok: true, kind: 'card' }; },
    pushRelations(input, context) { legacyCalls.push(['pushRelations', input, context]); return { ok: true, kind: 'relations' }; },
};
const impl = createLocalFederationImpl({ readers, legacy });

check('listGrants returns Strict public rows', (() => {
    const r = impl.listGrants({ hostId: 'h' });
    return r.ok === true && r.count === 1 && r.grants[0].token === undefined
        && r.grants[0].token_sha256 === undefined && F.FederationGrantListResponse.safeParse(r).success;
})());
check('listGrants forces readOnly', calls[0][0] === 'previewVisitGrants' && calls[0][1].readOnly === true);
check('listCards strips pubkey/card_json', (() => {
    const r = impl.listCards({ limit: 3 });
    return r.peers[0].pubkey === undefined && r.peers[0].card_json === undefined
        && F.FederationCardListResponse.safeParse(r).success;
})());
check('listCards forces readOnly', calls[1][0] === 'listKnownPeers' && calls[1][1].readOnly === true);
check('relationsSince ignores panel sourcePeerId and forces readOnly', (() => {
    const r = impl.relationsSince({ since: 1, sourcePeerId: 'spoof' });
    return r.ok === true && r.cursor === 9 && r.rows[0].from === 'a'
        && calls[2][1].readOnly === true && !Object.hasOwn(calls[2][1], 'sourcePeerId');
})());
check('status returns the three public views and visitorWired=false', (() => {
    calls.length = 0;
    const r = impl.status();
    return r.ok === true && r.grants.length === 1 && r.knownPeers.length === 1
        && r.allowedPeers.length === 1 && r.visitorWired === false
        && F.FederationStatusResponse.safeParse(r).success
        && calls.every(([, opts]) => opts.readOnly === true);
})());
check('write methods delegate to legacy without rewriting', (() => {
    const ctx = { sourceIp: '127.0.0.1' };
    impl.issueGrant({ hostId: 'h' }, ctx);
    impl.revokeGrant('g', ctx);
    impl.acceptCard({ peerId: 'p' }, ctx);
    impl.pushRelations({ rows: [] }, ctx);
    return legacyCalls.length === 4
        && legacyCalls[0][2] === ctx && legacyCalls[1][2] === ctx
        && legacyCalls[2][2] === ctx && legacyCalls[3][2] === ctx;
})());

registerService(federation, impl, { implName: 'federation/local-test' });
try {
    const out = federation.listGrants({});
    check('service facade forwards read method', out.ok === true && out.count === 1);
} finally {
    __unregisterForTests(federation);
}

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);