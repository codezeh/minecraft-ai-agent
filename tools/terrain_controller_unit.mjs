/** W4a: relay request-terrain only adapts service results to the existing ack shape. */
import assert from 'node:assert/strict';
import { createMapRelayRegistrar } from '../src/controller/relay_controller.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import { terrain } from '../src/service/terrain.js';
import { parseEvent, parseEventResponse } from '../src/api/index.js';
import { ROLE_PANEL } from '../src/mindcraft/auth_gate.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

function harness(results = []) {
    const handlers = new Map();
    const calls = [];
    const socket = { on(event, fn) { handlers.set(event, fn); } };
    const host = {
        CONTROL_CODE: { BAD_REQUEST: 'BAD_REQUEST' },
        RESPONSE_OUTBOUND_VALIDATE: false,
        ROLE_PANEL,
        agent_connections: {},
        parseEvent,
        parseEventResponse,
        socketRole: () => ROLE_PANEL,
    };
    const fake = {
        requestTerrain(input) { calls.push(input); return Promise.resolve(results.shift() ?? { kind: 'ack', ack: { ok: true } }); },
        stat() { throw new Error('not used'); },
    };
    __unregisterForTests(terrain);
    registerService(terrain, fake, { implName: 'terrain/test' });
    const register = createMapRelayRegistrar(host);
    register(socket);
    return { handler: handlers.get('request-terrain'), calls };
}

const validAck = { ok: true, mode: 'around', lod: 1, bbox: { x0: 0, x1: 1, z0: 0, z1: 1, y0: 0, y1: 0 }, origin: [0, 0, 0], dtype: 'int16', count: 0, pos: '', types: '' };

await run('invalid request is rejected before service', () => {
    const h = harness();
    let ack = null;
    h.handler('botA', { radius: 1 }, (x) => { ack = x; });
    assert.equal(ack.code, 'BAD_REQUEST');
    assert.equal(h.calls.length, 0);
});

await run('service ack is forwarded unchanged', async () => {
    const h = harness([{ kind: 'ack', ack: validAck }]);
    let ack = null;
    await h.handler('botA', { mode: 'around' }, (x) => { ack = x; });
    assert.deepStrictEqual(ack, validAck);
    assert.deepStrictEqual(h.calls, [{ agentName: 'botA', opts: { mode: 'around' } }]);
});

await run('offline/unknown/timeout/emit errors keep legacy reasons', async () => {
    for (const [kind, expected] of [
        ['unknown_agent', 'agent_not_in_game'],
        ['agent_offline', 'agent_not_in_game'],
        ['timeout', 'terrain timeout'],
        ['emit_error', 'gone'],
    ]) {
        const h = harness([kind === 'emit_error' ? { kind, detail: 'gone' } : { kind }]);
        let ack = null;
        await h.handler('botA', {}, (x) => { ack = x; });
        assert.deepStrictEqual(ack, { ok: false, reason: expected });
    }
});

await run('unexpected service kind is a stable failure, not a crash', async () => {
    const h = harness([{ kind: 'weird' }]);
    let ack = null;
    await h.handler('botA', {}, (x) => { ack = x; });
    assert.equal(ack.ok, false);
    assert.match(ack.reason, /terrain service returned weird/);
});

__unregisterForTests(terrain);
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);