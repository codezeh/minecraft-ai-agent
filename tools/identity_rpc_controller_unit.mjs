/** W3b: identity claim/recover RPC is agent-only and derives agentName from credentials. */
import assert from 'node:assert/strict';
import { registerIdentityController } from '../src/controller/identity_controller.js';

let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

function harness(overrides = {}) {
    const handlers = new Map();
    const calls = [];
    const tokens = [];
    const socket = { id: 'socket-1', handshake: { address: '127.0.0.1' }, conn: { remoteAddress: '127.0.0.1' }, on(ev, fn) { handlers.set(ev, fn); } };
    const deps = {
        isAgentIdentity: () => true,
        agentNameOfSocket: () => 'botA',
        credentialAgent: () => 'botA',
        tokenFromSocket: () => 'agent-token',
        knownAgent: (name) => (name === 'botA' ? 'botA' : null),
        isPanelConnection: () => false,
        sourceIpOf: () => '127.0.0.1',
        takeToken: (_socket, label, capacity, windowMs) => { tokens.push({ label, capacity, windowMs }); return true; },
        identityService: {
            claim(input) { calls.push(['claim', input]); return { ok: true, marker: 'claim', ...input }; },
            recover(input) { calls.push(['recover', input]); return { ok: true, marker: 'recover', ...input }; },
            recordInvite(input) { calls.push(['recordInvite', input]); return { ok: true, marker: 'recordInvite', ...input }; },
            recordRevoke(input) { calls.push(['recordRevoke', input]); return { ok: true, marker: 'recordRevoke', ...input }; },
        },
        ...overrides,
    };
    registerIdentityController(socket, deps);
    return { handlers, calls, tokens };
}

const claimPayload = { code: ' AAAA-BBBB ', playerName: ' Zed ', uuid: 'uuid-zed' };

run('claim derives agentName from the active credential and ignores payload agentName', () => {
    const h = harness();
    let ack = null;
    h.handlers.get('identity-claim')({ ...claimPayload, agentName: 'victim' }, (x) => { ack = x; });
    assert.deepStrictEqual(h.calls, [['claim', { agentName: 'botA', code: 'AAAA-BBBB', playerName: 'Zed', uuid: 'uuid-zed' }]]);
    assert.equal(ack.marker, 'claim');
    assert.equal(ack.agentName, 'botA');
    assert.deepStrictEqual(h.tokens, [{ label: 'identity-claim', capacity: 10, windowMs: 60000 }]);
});

run('credential/channel mismatch is agent_only and never reaches the service', () => {
    let ack = null;
    const h = harness({ credentialAgent: () => 'otherBot' });
    h.handlers.get('identity-claim')(claimPayload, (x) => { ack = x; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'agent_only' });
    assert.equal(h.calls.length, 0);
    assert.equal(h.tokens.length, 0);
});

run('non-agent role is rejected before rate limiting', () => {
    let ack = null;
    let tokenCalls = 0;
    const h = harness({ isAgentIdentity: () => false, takeToken: () => { tokenCalls++; return false; } });
    h.handlers.get('identity-recover')({ code: 'x', playerName: 'Zed', uuid: null }, (x) => { ack = x; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'agent_only' });
    assert.equal(tokenCalls, 0);
    assert.equal(h.calls.length, 0);
});

run('rate limit wins before payload validation/service', () => {
    let ack = null;
    const h = harness({ takeToken: () => false });
    h.handlers.get('identity-claim')({}, (x) => { ack = x; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'rate_limited' });
    assert.equal(h.calls.length, 0);
});

run('recover validates payload and calls service with the trusted agent name', () => {
    let bad = null;
    const h = harness();
    h.handlers.get('identity-recover')(null, (x) => { bad = x; });
    assert.deepStrictEqual(bad, { ok: false, reason: 'bad_payload' });
    let ack = null;
    h.handlers.get('identity-recover')({ code: ' REC-CODE ', playerName: 'Zed', uuid: null }, (x) => { ack = x; });
    assert.deepStrictEqual(h.calls.at(-1), ['recover', { agentName: 'botA', code: 'REC-CODE', playerName: 'Zed', uuid: null }]);
    assert.equal(ack.marker, 'recover');
});

run('invite/revoke records derive agentName and pass actor context', () => {
    const h = harness();
    let inviteAck = null;
    let revokeAck = null;
    h.handlers.get('identity-record-invite')({ playerName: ' Bob ', actorName: ' Zed ', uuid: 'uuid-zed' }, (x) => { inviteAck = x; });
    h.handlers.get('identity-record-revoke')({ playerName: 'Bob', actorName: 'Zed', uuid: 'uuid-zed' }, (x) => { revokeAck = x; });
    assert.deepStrictEqual(h.calls, [
        ['recordInvite', { agentName: 'botA', playerName: 'Bob', actorName: 'Zed', uuid: 'uuid-zed' }],
        ['recordRevoke', { agentName: 'botA', playerName: 'Bob', actorName: 'Zed', uuid: 'uuid-zed' }],
    ]);
    assert.equal(inviteAck.marker, 'recordInvite');
    assert.equal(revokeAck.marker, 'recordRevoke');
});

run('service exception maps to stable internal failure', () => {
    let ack = null;
    const h = harness({ identityService: { claim() { throw new Error('boom'); }, recover() { throw new Error('boom'); } } });
    h.handlers.get('identity-claim')(claimPayload, (x) => { ack = x; });
    assert.equal(ack.ok, false);
    assert.equal(ack.reason, 'internal');
    assert.match(ack.detail, /boom/);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);