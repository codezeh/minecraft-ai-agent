/** W2B.2: agents controller delegates lifecycle actions to agentControl. */
import assert from 'node:assert/strict';
import { registerAgentsController } from '../src/controller/agents_controller.js';

const CODE = Object.freeze({
    PANEL_ONLY: 'PANEL_ONLY', RATE_LIMITED: 'RATE_LIMITED', UNKNOWN_AGENT: 'UNKNOWN_AGENT',
    ALREADY_RUNNING: 'ALREADY_RUNNING', NOT_RUNNING: 'NOT_RUNNING', BAD_REQUEST: 'BAD_REQUEST',
});
const handlers = new Map();
const emitted = [];
const socket = {
    data: { role: 'panel' }, handshake: { address: '127.0.0.1' },
    on(event, fn) { handlers.set(event, fn); },
    emit(event, payload) { emitted.push([event, payload]); },
};
const calls = [];
const agentControl = {
    start(input) { calls.push(['start', input]); return { ok: true, started: true }; },
    stop(input) { calls.push(['stop', input]); return { ok: true }; },
    restart(input) { calls.push(['restart', input]); return { ok: true }; },
    destroy(input) { calls.push(['destroy', input]); return { ok: true, destroyed: true, reason: 'graceful' }; },
};
const deps = {
    CONTROL_CODE: CODE, ROLE_AGENT: 'agent', ackFn: (cb) => (payload) => cb?.(payload),
    addListener: () => {}, agent_connections: { alpha: { socket: {} } }, agent_listeners: [],
    agentControl, agentsStatusUpdate: () => {}, credentialAgent: () => null, forgetAgentConn: () => {},
    idempotentHandler: (_socket, _event, fn) => fn, isStaleAgentConn: () => false,
    knownAgent: (name) => (name === 'alpha' ? 'alpha' : null), mindcraft: {},
    requirePanel: () => true, sanitizeAgentSettings: (x) => x, schemaViolation: () => null,
    settings_spec: {}, socketRole: () => 'panel', takeToken: () => true, tokenFromSocket: () => null,
    validateNameFormat: () => null, validateSettingsShape: () => null,
};
registerAgentsController(socket, deps);
const call = (event, ...args) => new Promise((resolve) => {
    handlers.get(event)(...args, resolve);
});

let pass = 0, fail = 0;
async function run(name, fn) {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
}

await run('start/stop/restart/destroy call agentControl exactly once', async () => {
    calls.length = 0;
    assert.deepStrictEqual(await call('start-agent', 'alpha'), { ok: true, started: true });
    assert.deepStrictEqual(await call('stop-agent', 'alpha'), { ok: true });
    assert.deepStrictEqual(await call('restart-agent', 'alpha'), { ok: true });
    assert.deepStrictEqual(await call('destroy-agent', 'alpha'), { ok: true, destroyed: true });
    assert.deepStrictEqual(calls, [
        ['start', { name: 'alpha' }], ['stop', { name: 'alpha' }],
        ['restart', { name: 'alpha' }], ['destroy', { name: 'alpha' }],
    ]);
});

await run('start failure preserves UNKNOWN_AGENT and failure notification', async () => {
    emitted.length = 0;
    agentControl.start = () => ({ ok: false, code: 'UNKNOWN_AGENT', reason: 'not-found', exited: true });
    const ack = await call('start-agent', 'missing');
    assert.equal(ack.ok, false);
    assert.equal(ack.code, CODE.UNKNOWN_AGENT);
    assert.deepStrictEqual(emitted[0], ['start-agent-failed', { agent: 'missing', reason: 'not-found' }]);
});

await run('destroy failure preserves NOT_RUNNING and does not claim deletion', async () => {
    emitted.length = 0;
    agentControl.destroy = () => ({ ok: false, code: 'NOT_RUNNING', reason: 'timeout' });
    const ack = await call('destroy-agent', 'alpha');
    assert.equal(ack.ok, false);
    assert.equal(ack.code, CODE.NOT_RUNNING);
    assert.deepStrictEqual(emitted[0], ['destroy-agent-failed', { agent: 'alpha', reason: 'timeout' }]);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
