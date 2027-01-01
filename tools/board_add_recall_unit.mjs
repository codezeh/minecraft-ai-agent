import assert from 'node:assert/strict';
import { BoardClient } from '../src/agent/library/board_client.js';

for (const state of ['pending', 'ready', 'running', 'done']) {
    const stored = new Map();
    const client = new BoardClient({ name: 'Alice', timeoutMs: 5, socket: {
        on() {},
        emit(event, input, ack) {
            if (event === 'board:add') stored.set(input.id, { ...input, state });
            else if (event === 'board:get') ack({ ok: true, job: stored.get(input.id) ?? null });
        },
    } });
    const result = await client.add({ skill: 'obtain', args: { item: 'oak_log', count: 8 }, assignee: 'Alice', state: 'pending' });
    assert.equal(result.ok, true);
    assert.equal(result.data.recoveredFromTimeout, true);
    assert.equal(result.data.job.state, state);
    assert.equal(stored.size, 1);
    console.log(`PASS a lost creation acknowledgment recovers the exact stored task in state ${state}`);
}

{
    let reads = 0;
    const client = new BoardClient({ socket: { on() {}, emit(_event, _input, ack) { ack({ ok: false, code: 'NO_PERMISSION' }); } } });
    client.getAsync = () => { reads++; return Promise.resolve({ ok: false }); };
    assert.equal((await client.add({ skill: 'obtain' })).ok, false);
    assert.equal(reads, 0);
    console.log('PASS explicit creation rejection never uses timeout recovery');
}
