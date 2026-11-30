/** W2A.4: panel job controller protocol matrix. */
import assert from 'node:assert/strict';
import { handleJobList, handleJobRetry, handleJobState, handleJobStop } from '../src/controller/panel_job_controller.js';

const CODE = Object.freeze({
    PANEL_ONLY: 'PANEL_ONLY', RATE_LIMITED: 'RATE_LIMITED', UNKNOWN_AGENT: 'UNKNOWN_AGENT',
    NOT_IN_GAME: 'NOT_IN_GAME', BAD_REQUEST: 'BAD_REQUEST',
});
const panel = { role: 'panel' };
const agent = { role: 'agent' };
let calls = [];
let service = {
    listJobs(input) { calls.push(['list', input]); return { kind: 'ack', ack: { ok: true, jobs: [{ id: 'job-1' }] } }; },
    stopJob(input) { calls.push(['stop', input]); return { kind: 'ack', ack: { ok: true, state: 'cancelled' } }; },
    retryJob(input) { calls.push(['retry', input]); return { kind: 'ack', ack: { ok: true, jobId: 'job-2' } }; },
    publishState(input) { calls.push(['state', input]); return { kind: 'frame', agentName: 'alpha', frame: { id: 'job-1', state: 'running' } }; },
};
const ctx = (over = {}) => ({
    socket: panel, role: 'panel', ROLE_PANEL: 'panel', CONTROL_CODE: CODE,
    takeToken: () => true, isAgentIdentity: () => false, agentNameOfSocket: () => null,
    jobService: service, ...over,
});
const ackOf = (fn) => new Promise((resolve) => fn((v) => resolve(v)));
let pass = 0, fail = 0;
async function run(name, fn) {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
}

await run('panel list forwards through service and preserves ack', async () => {
    calls = [];
    const ack = await ackOf((cb) => handleJobList(panel, ['botA', { limit: 3 }], cb, ctx()));
    assert.deepStrictEqual(ack, { ok: true, jobs: [{ id: 'job-1' }] });
    assert.deepStrictEqual(calls, [['list', { agentName: 'botA', limit: 3 }]]);
});

await run('non-panel and rate limits happen before service', async () => {
    calls = [];
    let ack = await ackOf((cb) => handleJobList(panel, ['botA', {}], cb, ctx({ role: 'agent' })));
    assert.equal(ack.code, CODE.PANEL_ONLY);
    ack = await ackOf((cb) => handleJobList(panel, ['botA', {}], cb, ctx({ takeToken: () => false })));
    assert.equal(ack.code, CODE.RATE_LIMITED);
    assert.equal(calls.length, 0);
});

await run('stop/retry keep exact missing-id error and rate precedence', async () => {
    calls = [];
    let ack = await ackOf((cb) => handleJobStop(panel, ['botA', ''], cb, ctx()));
    assert.deepStrictEqual(ack, { ok: false, code: CODE.BAD_REQUEST, message: 'job:stop 需要 jobId' });
    ack = await ackOf((cb) => handleJobRetry(panel, ['botA', ''], cb, ctx()));
    assert.deepStrictEqual(ack, { ok: false, code: CODE.BAD_REQUEST, message: 'job:retry 需要 jobId' });
    ack = await ackOf((cb) => handleJobStop(panel, ['botA', ''], cb, ctx({ takeToken: () => false })));
    assert.equal(ack.code, CODE.RATE_LIMITED);
    assert.equal(calls.length, 0);
});

await run('service semantic errors map to stable control codes', async () => {
    const cases = [
        [{ kind: 'unknown_agent' }, CODE.UNKNOWN_AGENT],
        [{ kind: 'agent_offline' }, CODE.NOT_IN_GAME],
        [{ kind: 'timeout', timeoutMs: 7 }, CODE.BAD_REQUEST],
        [{ kind: 'bad_ack' }, CODE.BAD_REQUEST],
        [{ kind: 'emit_error', detail: 'gone' }, CODE.NOT_IN_GAME],
    ];
    for (const [result, code] of cases) {
        service.listJobs = () => result;
        const ack = await ackOf((cb) => handleJobList(panel, ['botA', {}], cb, ctx()));
        assert.equal(ack.ok, false);
        assert.equal(ack.code, code);
    }
});

await run('job state is bound to the server-resolved agent name', async () => {
    calls = [];
    const base = ctx({ isAgentIdentity: () => true, agentNameOfSocket: () => 'alpha', socket: agent });
    assert.deepStrictEqual(handleJobState('alpha', { id: 'job-1' }, base), {
        agentName: 'alpha', frame: { id: 'job-1', state: 'running' },
    });
    assert.equal(handleJobState('beta', { id: 'job-1' }, base), null);
    assert.equal(handleJobState('alpha', { id: 'job-1' }, ctx({ isAgentIdentity: () => false })), null);
    assert.equal(calls.length, 1);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
