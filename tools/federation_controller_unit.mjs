/**
 * federation controller 读写分流测试：只读走 service，写事件保持旧注入接口。
 */
import { registerFederationController } from '../src/controller/federation_controller.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

function harness(overrides = {}) {
    const handlers = {};
    const calls = [];
    const socket = {
        on(event, fn) { handlers[event] = fn; },
        emit() {},
    };
    const deps = {
        socket,
        normalizeEmitArgs(payload, callback) { return { payload, callback }; },
        requirePanel(event, cb) { calls.push(['panel', event]); return true; },
        takeToken(_socket, event) { calls.push(['token', event]); return true; },
        safeFederationCall(label, fn) { try { return fn(); } catch (e) { return { ok: false, reason: 'internal', detail: String(e?.message ?? e) }; } },
        sourceIpOf() { return '127.0.0.1'; },
        federationIssueGrant(payload, ctx) { calls.push(['write', 'grant-issue', payload, ctx]); return { ok: true, grantId: 'g', token: 'once', idempotent: false, expiresAt: 1, maxUses: 1 }; },
        federationRevokeGrant(payload, ctx) { calls.push(['write', 'grant-revoke', payload, ctx]); return { ok: true, grantId: 'g', alreadyRevoked: false }; },
        federationAcceptCard(payload, ctx) { calls.push(['write', 'card-accept', payload, ctx]); return { ok: true, peerId: 'p', seq: 1, firstSeen: 1, lastSeen: 1, newPeer: true }; },
        federationRelationsPush(payload, ctx) { calls.push(['write', 'relations-push', payload, ctx]); return { ok: true, inserted: 0, updated: 0, identical: 0, older: 0, conflicts: 0, rejected: [], cursor: 0 }; },
        federationListGrants(payload) { calls.push(['legacy-read', 'grant-list', payload]); return { ok: true, grants: [], count: 0 }; },
        federationListCards(payload) { calls.push(['legacy-read', 'card-list', payload]); return { ok: true, peers: [], count: 0 }; },
        federationRelationsSince(payload) { calls.push(['legacy-read', 'relations-since', payload]); return { ok: true, cursor: 0, rows: [], count: 0 }; },
        federationStatus() { calls.push(['legacy-read', 'status']); return { ok: true, grants: [], knownPeers: [], allowedPeers: [], visitorWired: false }; },
        readEventsSince(payload) { calls.push(['legacy-read', 'events:since', payload]); return { ok: true, events: [], count: 0, limit: 200 }; },
        readEventsStats(payload) { calls.push(['legacy-read', 'events:stats', payload]); return { ok: true, kinds: [] }; },
        ...overrides,
    };
    registerFederationController(socket, deps);
    return { handlers, calls, socket };
}

const serviceCalls = [];
const federationService = {
    listGrants(payload, ctx) { serviceCalls.push(['listGrants', payload, ctx]); return { ok: true, grants: [], count: 0 }; },
    listCards(payload, ctx) { serviceCalls.push(['listCards', payload, ctx]); return { ok: true, peers: [], count: 0 }; },
    relationsSince(payload, ctx) { serviceCalls.push(['relationsSince', payload, ctx]); return { ok: true, cursor: 0, rows: [], count: 0 }; },
    status(payload, ctx) { serviceCalls.push(['status', payload, ctx]); return { ok: true, grants: [], knownPeers: [], allowedPeers: [], visitorWired: false }; },
};
const eventsService = {
    since(payload, ctx) { serviceCalls.push(['since', payload, ctx]); return { ok: true, events: [], count: 0, limit: 200 }; },
    stats(payload, ctx) { serviceCalls.push(['stats', payload, ctx]); return { ok: true, kinds: [] }; },
};
const h = harness({ federationService, eventsService });
const ack = (event, payload) => new Promise((resolve) => {
    h.handlers[event](payload, resolve);
});

for (const [event, payload] of [
    ['federation:grant-list', { hostId: 'h' }],
    ['federation:card-list', { limit: 2 }],
    ['federation:relations-since', { since: 0 }],
    ['federation-status', {}],
    ['events:since', { since: 0 }],
    ['events:stats', {}],
]) {
    await ack(event, payload);
}

check('all ten events are registered', Object.keys(h.handlers).length === 10);
check('read events call service', serviceCalls.map((x) => x[0]).join(',') === 'listGrants,listCards,relationsSince,status,since,stats');
check('read events pass trusted sourceIp context', serviceCalls.every((x) => x[2]?.sourceIp === '127.0.0.1'));
check('read events do not call legacy read fallback', !h.calls.some((x) => x[0] === 'legacy-read'));

const writeCases = [
    ['federation:grant-issue', { hostId: 'h', guestId: 'g' }, 'grant-issue'],
    ['federation:grant-revoke', 'g', 'grant-revoke'],
    ['federation:card-accept', { peerId: 'p' }, 'card-accept'],
    ['federation:relations-push', { rows: [] }, 'relations-push'],
];
for (const [event, payload] of writeCases) await ack(event, payload);
check('write events still call injected legacy interface', writeCases.every(([, , name]) => h.calls.some((x) => x[0] === 'write' && x[1] === name)));
check('write events do not call the new read service', !serviceCalls.some((x) => ['issueGrant', 'revokeGrant', 'acceptCard', 'pushRelations'].includes(x[0])));

const fallback = harness();
const fallbackAck = await new Promise((resolve) => fallback.handlers['federation:grant-list']({ hostId: 'h' }, resolve));
check('without service, read path keeps legacy fallback', fallback.calls.some((x) => x[0] === 'legacy-read' && x[1] === 'grant-list' && fallbackAck.ok === true));

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);