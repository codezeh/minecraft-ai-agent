/** W4a: request-terrain forwards through terrain service without changing wire semantics. */
import assert from 'node:assert/strict';
import { createLocalTerrainImpl } from '../src/logic/terrain/local.js';
import { createRemoteTerrainImpl } from '../src/logic/terrain/remote.js';
import { bindTerrainRuntime, unbindTerrainRuntime } from '../src/logic/terrain/runtime.js';
import { terrain, TERRAIN_METHODS } from '../src/service/terrain.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

unbindTerrainRuntime();
await run('service facade exposes requestTerrain + stat', () => {
    assert.deepStrictEqual([...TERRAIN_METHODS], ['requestTerrain', 'stat']);
    assert.deepStrictEqual(Object.keys(terrain), ['requestTerrain', 'stat']);
});

await run('runtime binds once and rejects a second object', () => {
    const rt = { connections: {}, knownAgent: () => null, timeoutMs: 20 };
    bindTerrainRuntime(rt);
    bindTerrainRuntime(rt);
    assert.throws(() => bindTerrainRuntime({ ...rt }), /另一个对象/);
    unbindTerrainRuntime();
});

const local = createLocalTerrainImpl({ mode: 'local' });
await run('unknown agent and offline agent are explicit', async () => {
    bindTerrainRuntime({ connections: {}, knownAgent: () => null, timeoutMs: 20 });
    assert.deepStrictEqual(await local.requestTerrain({ agentName: 'x', opts: {} }), { kind: 'unknown_agent' });
    unbindTerrainRuntime();
    bindTerrainRuntime({ connections: { bot: { in_game: false } }, knownAgent: () => 'bot', timeoutMs: 20 });
    assert.deepStrictEqual(await local.requestTerrain({ agentName: 'bot', opts: {} }), { kind: 'agent_offline' });
    unbindTerrainRuntime();
});

await run('live agent ack is forwarded unchanged', async () => {
    const seen = [];
    const ack = { ok: true, count: 2 };
    bindTerrainRuntime({
        connections: { bot: { in_game: true, socket: { emit(event, payload, cb) { seen.push({ event, payload }); cb(ack); } } } },
        knownAgent: (name) => (name === 'bot' ? 'bot' : null),
        timeoutMs: 20,
    });
    assert.deepStrictEqual(await local.requestTerrain({ agentName: 'bot', opts: { mode: 'around', radius: 8 } }),
        { kind: 'ack', ack });
    assert.deepStrictEqual(seen, [{ event: 'get-terrain', payload: { mode: 'around', radius: 8 } }]);
    unbindTerrainRuntime();
});

await run('timeout and emit errors are semantic, not thrown', async () => {
    bindTerrainRuntime({
        connections: { bot: { in_game: true, socket: { emit() {} } } },
        knownAgent: () => 'bot',
        timeoutMs: 5,
    });
    const keepAlive = setTimeout(() => {}, 50);
    try {
        assert.deepStrictEqual(await local.requestTerrain({ agentName: 'bot', opts: {} }), { kind: 'timeout', timeoutMs: 5 });
    } finally { clearTimeout(keepAlive); }
    unbindTerrainRuntime();
    bindTerrainRuntime({
        connections: { bot: { in_game: true, socket: { emit() { throw new Error('gone'); } } } },
        knownAgent: () => 'bot',
        timeoutMs: 20,
    });
    assert.deepStrictEqual(await local.requestTerrain({ agentName: 'bot', opts: {} }), { kind: 'emit_error', detail: 'gone' });
});

await run('remote fails explicitly and stat still documents DAO gap', () => {
    const remote = createRemoteTerrainImpl({ mode: 'remote' });
    assert.throws(() => remote.requestTerrain(), /远程地形库/);
    assert.throws(() => local.stat({ bot: 'bot' }), /DAO 收口/);
});

unbindTerrainRuntime();
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);