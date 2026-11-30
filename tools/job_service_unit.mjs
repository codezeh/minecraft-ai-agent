/** W2A.3: stateless job service/runtime/forward tests. */
import assert from 'node:assert/strict';
import { createLocalJobImpl } from '../src/logic/job/local.js';
import { bindJobRuntime, unbindJobRuntime, getJobRuntime } from '../src/logic/job/runtime.js';
import { jobWireFrame } from '../src/logic/job/wire.js';
import { job, JOB_METHODS } from '../src/service/job.js';

let pass = 0;
let fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

const sent = [];
let reply = (request, cb) => cb({ ok: true, jobs: [{ id: 'job-1', state: 'running' }] });
const socket = {
    emit(event, payload, cb) {
        sent.push({ event, payload });
        reply({ event, payload }, cb);
    },
};
const target = { socket };

unbindJobRuntime();
await run('runtime rejects reads before bind and is idempotent on same object', () => {
    assert.throws(() => getJobRuntime(), /尚未绑定/);
    const runtime = { connections: { bot: target }, knownAgent: () => 'bot', requestTimeoutMs: 20, io: { emit() {} } };
    bindJobRuntime(runtime);
    bindJobRuntime(runtime);
    assert.strictEqual(getJobRuntime(), runtime);
    assert.throws(
        () => bindJobRuntime({ ...runtime }),
        /不同对象/,
    );
});

const local = createLocalJobImpl();

await run('listJobs resolves target and forwards only limit', async () => {
    sent.length = 0;
    const result = await local.listJobs({ agentName: 'bot', limit: 3 });
    assert.deepStrictEqual(result, { kind: 'ack', ack: { ok: true, jobs: [{ id: 'job-1', state: 'running' }] } });
    assert.deepStrictEqual(sent, [{ event: 'job:list', payload: { limit: 3 } }]);
});

await run('stop/retry forward only jobId', async () => {
    sent.length = 0;
    reply = (request, cb) => cb({ ok: true });
    assert.equal((await local.stopJob({ agentName: 'bot', jobId: 'job-1' })).kind, 'ack');
    assert.equal((await local.retryJob({ agentName: 'bot', jobId: 'job-2' })).kind, 'ack');
    assert.deepStrictEqual(sent, [
        { event: 'job:stop', payload: { jobId: 'job-1' } },
        { event: 'job:retry', payload: { jobId: 'job-2' } },
    ]);
});

await run('unknown agent/offline target are explicit semantics', async () => {
    const rt = getJobRuntime();
    rt.knownAgent = () => null;
    assert.deepStrictEqual(await local.listJobs({ agentName: 'nobody' }), { kind: 'unknown_agent' });
    rt.knownAgent = () => 'bot';
    rt.connections = { bot: { socket: null } };
    assert.deepStrictEqual(await local.listJobs({ agentName: 'bot' }), { kind: 'agent_offline' });
});

await run('non-object ack and emit error become semantic kinds', async () => {
    const rt = getJobRuntime();
    rt.connections = { bot: target };
    reply = (request, cb) => cb(null);
    assert.equal((await local.listJobs({ agentName: 'bot' })).kind, 'bad_ack');
    target.socket.emit = () => { throw new Error('gone'); };
    assert.equal((await local.stopJob({ agentName: 'bot', jobId: 'job-1' })).kind, 'emit_error');
});

await run('timeout returns semantic timeout and late callback is ignored', async () => {
    target.socket.emit = () => {};
    const keepAlive = setTimeout(() => {}, 100);
    try {
        const result = await local.retryJob({ agentName: 'bot', jobId: 'job-1' });
        assert.deepStrictEqual(result, { kind: 'timeout', event: 'job:retry', timeoutMs: 20 });
    } finally {
        clearTimeout(keepAlive);
    }
});

await run('wireFrame keeps only known fields and rejects id-less frames', () => {
    const frame = jobWireFrame({ id: 'job-1', state: 'running', evil: true, executed: true });
    assert.deepStrictEqual(frame, { id: 'job-1', state: 'running', executed: true });
    assert.equal(jobWireFrame({ state: 'running' }), null);
});

await run('publishState resolves bound agent and returns a frame', () => {
    const result = local.publishState({ agentName: 'bot', view: { id: 'job-1', state: 'failed', evil: true } });
    assert.deepStrictEqual(result, { kind: 'frame', agentName: 'bot', frame: { id: 'job-1', state: 'failed' } });
});

await run('service facade exposes the declared methods', () => {
    assert.deepStrictEqual([...JOB_METHODS], ['listJobs', 'stopJob', 'retryJob', 'publishState']);
    assert.deepStrictEqual(Object.keys(job), [...JOB_METHODS]);
});

unbindJobRuntime();
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
