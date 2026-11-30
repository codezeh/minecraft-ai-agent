/** W4 pre-req: failure memory uses global x,y,z keys and must affect plan cost. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan3D } from '../src/agent/library/path_3d.js';
import { saveSurfaces, recordFail, readFails, clearFail, closeDb3d, T } from '../src/agent/library/terrain3d.js';

const dir = mkdtempSync(join(tmpdir(), 'path3d-failmem-'));
let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

try {
    const x0 = 100, z0 = 100;
    const cells = [];
    for (let x = x0; x < x0 + 30; x++) cells.push({ x, z: z0, y: 64, t: T.SOLID });
    saveSurfaces(dir, cells);
    const from = { x: x0, y: 65, z: z0 };
    const to = { x: x0 + 20, y: 65, z: z0 };
    const before = plan3D(dir, from, to, { maxNodes: 20000, margin: 4, maxMs: Infinity });
    const mid = { x: x0 + 8, y: 64, z: z0 };

    run('baseline corridor is plannable', () => {
        assert.equal(before.ok, true);
        assert.ok(before.cost > 0);
    });

    run('readFails returns the exact global x,y,z key', () => {
        recordFail(dir, mid.x, mid.y, mid.z);
        recordFail(dir, mid.x, mid.y, mid.z);
        recordFail(dir, mid.x, mid.y, mid.z);
        const fails = readFails(dir);
        assert.equal(fails.get(`${mid.x},${mid.y},${mid.z}`), 3);
    });

    run('failure memory raises the same corridor cost', () => {
        const after = plan3D(dir, from, to, { maxNodes: 20000, margin: 4, maxMs: Infinity });
        assert.equal(after.ok, true);
        assert.ok(after.cost > before.cost, `${before.cost} -> ${after.cost}`);
    });

    run('clearing failure memory restores the baseline cost', () => {
        clearFail(dir, mid.x, mid.y, mid.z);
        const restored = plan3D(dir, from, to, { maxNodes: 20000, margin: 4, maxMs: Infinity });
        assert.equal(restored.ok, true);
        assert.ok(restored.cost <= before.cost + 0.01, `${before.cost} -> ${restored.cost}`);
    });
} finally {
    try { closeDb3d(dir); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);