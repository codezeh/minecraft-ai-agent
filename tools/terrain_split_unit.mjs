/** W4d split boundary: DAO, scan, read and fail modules preserve public behavior. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb3d, colKey, decodeColKey } from '../src/agent/library/terrain3d.js';
import { scanSphere, T, scanOutcome } from '../src/logic/terrain/scan.js';
import { columnSurfaces, columnSurfacesCached, surfGrid, stats3d } from '../src/logic/terrain/read.js';
import { readFails, readFailsInBox, recordFail, pruneFails } from '../src/logic/terrain/fail.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

const dir = mkdtempSync(join(tmpdir(), 'terrain-split-'));
try {
    await run('DAO/scan/read/fail split preserves the public path', async () => {
        const bot = { blockAt: (p) => (Math.floor(p.y) === 0 ? { name: 'stone' } : { name: 'air' }) };
        const scan = scanSphere(bot, dir, { x: 0, y: 1, z: 0 }, 2);
        assert.equal(scanOutcome(scan).ok, true);
        assert.equal(scan.cells > 0, true);
        assert.equal(columnSurfaces(dir, 0, 0).some((row) => row.y === 0), true);
        assert.equal(stats3d(dir).cells > 0, true);

        const grid = await surfGrid(dir, { x0: -2, x1: 2, z0: -2, z1: 2, lod: 1, maxRows: 10000 });
        assert.equal(grid.ok, true);
        assert.equal(grid.count > 0, true);
        assert.equal(grid.dtype, 'int16');

        const now = 1000;
        recordFail(dir, 1, 64, 2, { now });
        const live = readFails(dir, { now, ttlMs: 10000, cacheTtlMs: 0 });
        assert.equal(live.get('1,64,2'), 1);
        assert.deepEqual(readFailsInBox(dir, { x0: 0, x1: 2, z0: 0, z1: 2, now, ttlMs: 10000, limit: 10 }), [
            { x: 1, y: 64, z: 2, hits: 1 },
        ]);
        assert.equal(pruneFails(dir, { now: now + 20000, ttlMs: 10000, maxRows: 10 }), 1);

        assert.equal(decodeColKey(colKey(7, -9)).x, 7);
        assert.equal(decodeColKey(colKey(7, -9)).z, -9);
        assert.equal(T.SOLID, 0);
    });
    await run('compat close clears column and fail caches before reopening the same path', async () => {
        const cacheDir = mkdtempSync(join(tmpdir(), 'terrain-close-'));
        try {
            const bot = { blockAt: (p) => (Math.floor(p.y) === 0 ? { name: 'stone' } : { name: 'air' }) };
            scanSphere(bot, cacheDir, { x: 0, y: 1, z: 0 }, 2);
            assert.equal(columnSurfacesCached(cacheDir, 0, 0).length > 0, true);

            recordFail(cacheDir, 1, 64, 2, { now: Date.now() });
            assert.equal(readFails(cacheDir, { ttlMs: 10 * 60 * 1000 }).size, 1);

            closeDb3d(cacheDir);
            rmSync(join(cacheDir, 'terrain3d.db'), { force: true });

            assert.deepEqual(columnSurfacesCached(cacheDir, 0, 0), []);
            assert.equal(readFails(cacheDir, { ttlMs: 10 * 60 * 1000 }).size, 0);
        } finally {
            closeDb3d(cacheDir);
            rmSync(cacheDir, { recursive: true, force: true });
        }
    });
} finally {
    closeDb3d(dir);
    rmSync(dir, { recursive: true, force: true });
}

console.log(`${pass}/${pass + fail} 个用例通过`);
process.exit(fail === 0 ? 0 : 1);