/** W2B.1: agent control service contract. */
import assert from 'node:assert/strict';
import { createLocalAgentControlImpl } from '../src/logic/agent_control/local.js';
import { agentControl, AGENT_CONTROL_METHODS } from '../src/service/agent_control.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};
const calls = [];
const status = [];
const connections = { alpha: { socket: { emit: (event) => calls.push([event]) } }, offline: {} };
const supervisor = {
    startAgent(name) { calls.push(['start', name]); return { started: true }; },
    stopAgent(name) { calls.push(['stop', name]); return true; },
    destroyAgent(name) { calls.push(['destroy', name]); return { ok: true, reason: 'graceful', escalated: false }; },
};
const impl = createLocalAgentControlImpl({
    supervisor,
    connections,
    forgetAgentConn: (name) => calls.push(['forget', name]),
    statusUpdate: () => status.push('update'),
    codes: { UNKNOWN_AGENT: 'UNKNOWN_AGENT', ALREADY_RUNNING: 'ALREADY_RUNNING', NOT_RUNNING: 'NOT_RUNNING' },
});

await run('service facade exposes four lifecycle methods', () => {
    assert.deepStrictEqual([...AGENT_CONTROL_METHODS], ['start', 'stop', 'restart', 'destroy']);
    assert.deepStrictEqual(Object.keys(agentControl), [...AGENT_CONTROL_METHODS]);
});

await run('start preserves success and maps not-found/already-running', async () => {
    calls.length = 0;
    assert.deepStrictEqual(await impl.start({ name: 'alpha' }), { ok: true, started: true, changed: true });
    supervisor.startAgent = () => ({ started: false, reason: 'not-found', exited: true });
    assert.deepStrictEqual(await impl.start({ name: 'missing' }), { ok: false, code: 'UNKNOWN_AGENT', reason: 'not-found', exited: true });
    supervisor.startAgent = () => ({ started: false, reason: 'already', exited: false });
    assert.deepStrictEqual(await impl.start({ name: 'alpha' }), { ok: false, code: 'ALREADY_RUNNING', reason: 'already', exited: false });
});

await run('stop calls supervisor and status update', async () => {
    calls.length = 0; status.length = 0;
    assert.deepStrictEqual(impl.stop({ name: 'alpha' }), { ok: true, changed: true });
    assert.deepStrictEqual(calls, [['stop', 'alpha']]);
    assert.deepStrictEqual(status, ['update']);
});

await run('restart requires a live socket and emits one restart event', () => {
    calls.length = 0;
    assert.deepStrictEqual(impl.restart({ name: 'offline' }), { ok: false, code: 'NOT_RUNNING' });
    assert.deepStrictEqual(impl.restart({ name: 'alpha' }), { ok: true });
    assert.deepStrictEqual(calls, [['restart-agent']]);
});

await run('destroy does not forget when supervisor fails', async () => {
    calls.length = 0;
    supervisor.destroyAgent = (name) => { calls.push(['destroy', name]); return { ok: false, reason: 'timeout' }; };
    assert.deepStrictEqual(await impl.destroy({ name: 'alpha' }), { ok: false, code: 'NOT_RUNNING', reason: 'timeout' });
    assert.deepStrictEqual(calls, [['destroy', 'alpha']]);
});

await run('confirmed destroy clears connection and updates status', async () => {
    calls.length = 0; status.length = 0;
    supervisor.destroyAgent = (name) => { calls.push(['destroy', name]); return { ok: true, reason: 'graceful', escalated: true }; };
    assert.deepStrictEqual(await impl.destroy({ name: 'alpha' }), {
        ok: true, destroyed: true, reason: 'graceful', escalated: true,
    });
    assert.deepStrictEqual(calls, [['destroy', 'alpha'], ['forget', 'alpha']]);
    assert.deepStrictEqual(status, ['update']);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
