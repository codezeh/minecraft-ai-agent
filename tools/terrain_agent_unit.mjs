/** W4b: agent terrain view assembly is pure enough to test without socket.io/base64. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTerrainView } from '../src/logic/terrain/agent.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

const pos = new Int16Array([0, 1, 2, 3, 4, 5]);
const types = new Uint8Array([1, 2]);
const grid = {
    ok: true, lod: 2, lodEscalated: true,
    bbox: { x0: 2, x1: 18, z0: -10, z1: 6, y0: 60, y1: 70 },
    origin: [2, 60, -10], dtype: 'int16', count: 2, pos, types,
};

await run('missing bot entity is bot_not_spawned', async () => {
    assert.deepStrictEqual(await buildTerrainView({ bot: null, opts: {} }, {}), { ok: false, reason: 'bot_not_spawned' });
});

await run('around clamps radius/lod and reads bbox-scoped fails', async () => {
    const calls = { mkdir: [], surf: [], fails: [] };
    const times = [100, 117];
    const out = await buildTerrainView({ bot: { entity: { position: { x: 10.9, y: 64, z: -2.2 } } }, opts: { mode: 'around', radius: 1, lod: 99 } }, {
        mapDirOf: () => '/map',
        mkdirSync: (dir) => calls.mkdir.push(dir),
        surfGrid: (dir, args) => { calls.surf.push({ dir, args }); return grid; },
        readFailsInBox: (dir, args) => { calls.fails.push({ dir, args }); return [{ x: 1, y: 2, z: 3, hits: 1 }]; },
        now: () => times.shift(),
    });
    assert.equal(out.ok, true);
    assert.deepStrictEqual(calls.mkdir, ['/map']);
    assert.deepStrictEqual(calls.surf, [{ dir: '/map', args: { x0: 2, x1: 18, z0: -11, z1: 5, lod: 8 } }]);
    assert.deepStrictEqual(calls.fails[0].args, {
        x0: 2, x1: 18, z0: -10, z1: 6, ttlMs: 30 * 60 * 1000, limit: 3000,
    });
    assert.equal(out.pos, pos);
    assert.equal(out.types, types);
    assert.equal(out.ms, 17);
    assert.equal(out.lodEscalated, true);
});

await run('full mode uses the existing wide bbox', async () => {
    let args = null;
    await buildTerrainView({ bot: { entity: { position: { x: 0, y: 64, z: 0 } } }, opts: { mode: 'full' } }, {
        mapDirOf: () => '/map', mkdirSync: () => {},
        surfGrid: (_d, a) => { args = a; return grid; },
        readFailsInBox: () => [],
    });
    assert.deepStrictEqual(args, { x0: -30000, z0: -30000, x1: 30000, z1: 30000, lod: 1 });
});

await run('surfGrid failure propagates reason and skips fails read', async () => {
    let failsRead = 0;
    const out = await buildTerrainView({ bot: { entity: { position: { x: 0, y: 64, z: 0 } } }, opts: {} }, {
        mapDirOf: () => '/map', mkdirSync: () => {},
        surfGrid: () => ({ ok: false, reason: 'no_terrain_data' }),
        readFailsInBox: () => { failsRead++; return []; },
    });
    assert.deepStrictEqual(out, { ok: false, reason: 'no_terrain_data' });
    assert.equal(failsRead, 0);
});

await run('fails read failure degrades to empty list without failing terrain', async () => {
    const out = await buildTerrainView({ bot: { entity: { position: { x: 0, y: 64, z: 0 } } }, opts: {} }, {
        mapDirOf: () => '/map', mkdirSync: () => {},
        surfGrid: () => grid,
        readFailsInBox: () => { throw new Error('fail db broken'); },
    });
    assert.equal(out.ok, true);
    assert.deepStrictEqual(out.fails, []);
});

await run('proxy delegates view assembly and keeps only base64 wire adaptation', () => {
    const src = readFileSync(new URL('../src/agent/mindserver_proxy.js', import.meta.url), 'utf8');
    assert.match(src, /buildTerrainView\(\{ bot: this\.agent\?\.bot, opts \}/);
    assert.match(src, /Buffer\.from\(view\.pos\.buffer/);
    assert.doesNotMatch(src, /const grid = await t3\.surfGrid/);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);