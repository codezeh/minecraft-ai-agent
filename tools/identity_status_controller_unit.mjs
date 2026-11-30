/** W3.1: identity-status controller must call the injected service, not read stores. */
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
    const socket = {
        handshake: { address: '127.0.0.1' },
        conn: { remoteAddress: '127.0.0.1' },
        on(event, fn) { handlers.set(event, fn); },
    };
    const deps = {
        identityService: {
            status(input) {
                calls.push(input);
                return { ok: true, agent: input.agentName, marker: 'from-service' };
            },
        },
        isPanelConnection: () => true,
        knownAgent: (name) => (String(name) === 'botA' ? 'botA' : null),
        takeToken: (_socket, label, capacity, windowMs) => {
            tokens.push({ label, capacity, windowMs });
            return true;
        },
        ...overrides,
    };
    registerIdentityController(socket, deps);
    return { handlers, calls, tokens, handler: handlers.get('identity-status') };
}

run('panel + known agent + rate token => exact service result', () => {
    const h = harness();
    let ack = null;
    h.handler('botA', (value) => { ack = value; });
    assert.deepStrictEqual(h.calls, [{ agentName: 'botA' }]);
    assert.deepStrictEqual(h.tokens, [{ label: 'identity-status', capacity: 30, windowMs: 60000 }]);
    assert.deepStrictEqual(ack, { ok: true, agent: 'botA', marker: 'from-service' });
});

run('agent channel is rejected before any service call or token consumption', () => {
    const h = harness({ isPanelConnection: () => false });
    let ack = null;
    h.handler('botA', (value) => { ack = value; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'panel_only' });
    assert.equal(h.calls.length, 0);
    assert.equal(h.tokens.length, 0);
});

run('unknown agent wins before rate limiting', () => {
    let tokenCalls = 0;
    const h = harness({ takeToken: () => { tokenCalls++; return false; } });
    let ack = null;
    h.handler('missing', (value) => { ack = value; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'unknown_agent' });
    assert.equal(tokenCalls, 0);
    assert.equal(h.calls.length, 0);
});

run('rate limit wins before service call', () => {
    const h = harness({ takeToken: () => false });
    let ack = null;
    h.handler('botA', (value) => { ack = value; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'rate_limited' });
    assert.equal(h.calls.length, 0);
});

run('service exception maps to the legacy {ok:false,reason} wire', () => {
    const h = harness({ identityService: { status() { throw new Error('store exploded'); } } });
    let ack = null;
    h.handler('botA', (value) => { ack = value; });
    assert.deepStrictEqual(ack, { ok: false, reason: 'store exploded' });
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);