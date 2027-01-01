import assert from 'node:assert/strict';
import { idempotentHandler, resetIdempotentAcks } from '../src/mindcraft/mindserver.js';

const panel = (token = 'test-panel') => ({
    id: token, data: { role: 'panel' }, handshake: { auth: { token } }, emit() {},
});
const invoke = (handler, name, requestId) => new Promise((resolve) => {
    if (requestId === undefined) handler(name, resolve);
    else handler(name, { requestId }, resolve);
});
let failed = 0;
async function test(name, run) {
    resetIdempotentAcks();
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name} ${error.message}`); }
}

await test('concurrent retries wait for one execution and one result', async () => {
    let executions = 0;
    let finish;
    const handler = idempotentHandler(panel(), 'start-agent', async (name, ack) => {
        executions++;
        await new Promise((resolve) => { finish = resolve; });
        ack({ ok: true, started: name });
    });
    const first = invoke(handler, 'Alice', 'same-request');
    const second = invoke(handler, 'Alice', 'same-request');
    assert.equal(executions, 1);
    finish();
    assert.deepEqual(await first, await second);
});

await test('same request id cannot turn a stop into a successful destroy', async () => {
    const socket = panel();
    const stop = idempotentHandler(socket, 'stop-agent', (name, ack) => ack({ ok: true, stopped: name }));
    let executions = 0;
    const destroy = idempotentHandler(socket, 'destroy-agent', (_name, ack) => { executions++; ack({ ok: true }); });
    await invoke(stop, 'Alice', 'same-request');
    const result = await invoke(destroy, 'Bob', 'same-request');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
    assert.equal(executions, 0);
});

await test('a reused id cannot silently target another agent', async () => {
    const handler = idempotentHandler(panel(), 'stop-agent', (name, ack) => ack({ ok: true, stopped: name }));
    await invoke(handler, 'Alice', 'same-request');
    assert.equal((await invoke(handler, 'Bob', 'same-request')).code, 'BAD_REQUEST');
});

await test('different credentials may independently use the same request id', async () => {
    let executions = 0;
    const run = (_name, ack) => { executions++; ack({ ok: true }); };
    await invoke(idempotentHandler(panel('first'), 'stop-agent', run), 'Alice', 'same-request');
    await invoke(idempotentHandler(panel('second'), 'stop-agent', run), 'Alice', 'same-request');
    assert.equal(executions, 2);
});

await test('cached success does not bypass the current connection role', async () => {
    const socket = panel();
    const handler = idempotentHandler(socket, 'stop-agent', (_name, ack) => ack({ ok: true }));
    await invoke(handler, 'Alice', 'same-request');
    socket.data.revoked = true;
    assert.equal((await invoke(handler, 'Alice', 'same-request')).code, 'PANEL_ONLY');
});

await test('legacy calls without a request id contain rejected promises', async () => {
    const handler = idempotentHandler(panel(), 'start-agent', () => Promise.reject(new Error('controlled failure')));
    const result = await invoke(handler, 'Alice');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
});

resetIdempotentAcks();
process.exitCode = failed ? 1 : 0;
