import assert from 'node:assert/strict';
import { BoardClient } from '../src/agent/library/board_client.js';

const job = { skill: 'obtain', args: { item: 'diamond', count: 1 }, source: 'player', why: 'request', assignee: 'Alice', state: 'pending' };
const timeout = { ok: false, code: 'TIMEOUT', message: 'ack missing' };
let failures = 0;
async function test(name, run) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${error.message}`); }
}

await test('a timeout cannot recover a similar cached task with different arguments', async () => {
    const client = new BoardClient({ name: 'Alice' });
    client._byId.set('old', { ...job, id: 'old', state: 'ready', args: { item: 'oak_log', count: 8 } });
    client._call = () => Promise.resolve(timeout);
    assert.equal((await client.add(job)).ok, false);
});

await test('a timed out pending task is looked up by its generated id', async () => {
    const client = new BoardClient({ name: 'Alice' });
    let payload;
    client._call = (event, input) => {
        if (event === 'board:add') { payload = input; return Promise.resolve(timeout); }
        assert.equal(event, 'board:get');
        assert.equal(input.id, payload.id);
        return Promise.resolve({ ok: true, data: { job: { ...payload, createdAt: 1 } } });
    };
    const result = await client.add(job);
    assert.equal(typeof payload.id, 'string');
    assert.equal(job.id, undefined, 'caller objects must remain unchanged');
    assert.equal(result.ok, true);
    assert.equal(result.data.id, payload.id);
    assert.equal(result.data.recoveredFromTimeout, true);
});

await test('even a matching id must not accept a different task payload', async () => {
    const client = new BoardClient({ name: 'Alice' });
    let payload;
    client._call = (event, input) => {
        if (event === 'board:add') { payload = input; return Promise.resolve(timeout); }
        return Promise.resolve({ ok: true, data: { job: { ...payload, args: { item: 'oak_log' } } } });
    };
    assert.equal((await client.add(job)).ok, false);
});

await test('terminal cache retention is bounded while active jobs remain available', async () => {
    const client = new BoardClient({ name: 'Alice', terminalCacheMax: 3 });
    let rows = [];
    client._call = () => Promise.resolve({ ok: true, data: { jobs: rows } });
    rows = [{ id: 'active', state: 'running' }, { id: 'pending', state: 'pending' }];
    await client.refresh();
    for (let i = 0; i < 20; i++) {
        rows = [{ id: `done-${i}`, state: 'done' }];
        await client.refresh();
    }
    assert.equal(client.list().length, 5);
    assert.ok(client.get('active'));
    assert.ok(client.get('pending'));
    assert.equal(client.get('done-0'), null);
    assert.ok(client.get('done-19'));
});

await test('terminal eviction releases attempt and dirty bookkeeping', async () => {
    const client = new BoardClient({ terminalCacheMax: 1 });
    client._rememberAttempt({ id: 'first', state: 'running', checkpoint: { attemptSeq: 1 } });
    client._dirty.add('first');
    client.markJobStopped('first', 'cancelled');
    client._call = () => Promise.resolve({ ok: true, data: { jobs: [{ id: 'first', state: 'done' }, { id: 'second', state: 'done' }] } });
    await client.refresh();
    assert.equal(client.get('first'), null);
    assert.equal(client._attempts.has('first'), false);
    assert.equal(client._dirty.has('first'), false);
    assert.equal(client._stoppedJobs.has('first'), false);
});

await test('zero terminal retention does not recreate attempt bookkeeping for evicted results', () => {
    const client = new BoardClient({ terminalCacheMax: 0 });
    client._rememberAttempt({ id: 'done', state: 'done', checkpoint: { attemptSeq: 2 } });
    assert.equal(client.get('done'), null);
    assert.equal(client._attempts.has('done'), false);
});

process.exitCode = failures ? 1 : 0;
