/**
 * Navigation W4 行为指纹：固定合成地形上的路径、动作、代价、失败码和预算。
 * 该文件是迁移前后的等价性护栏，不依赖真实地图或服务器。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb3d, recordFail, saveSurfaces, T } from '../src/agent/library/terrain3d.js';
import { plan3D } from '../src/agent/library/path_3d.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};
const dirs = [];
const makeDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'nav-fp-'));
    dirs.push(d);
    return d;
};
const actionPath = (plan) => plan.path.map((p) => `${p.x},${p.y},${p.z}:${p.action}`);

// ── flat ────────────────────────────────────────────────────────────────
{
    const dir = makeDir();
    const cells = [];
    for (let x = 0; x <= 5; x++) cells.push({ x, z: 0, y: 64, t: T.SOLID });
    saveSurfaces(dir, cells);
    const p = plan3D(dir, { x: 0, y: 65, z: 0 }, { x: 5, y: 65, z: 0 }, {
        maxNodes: 1000, margin: 2, maxMs: Infinity,
    });
    check('flat: ok/cost/nodes/surfaces', p.ok === true && p.cost === 5 && p.nodes === 6 && p.surfaces === 6,
        JSON.stringify({ ok: p.ok, cost: p.cost, nodes: p.nodes, surfaces: p.surfaces }));
    check('flat: exact action path', JSON.stringify(actionPath(p)) === JSON.stringify([
        '0,64,0:start', '1,64,0:walk', '2,64,0:walk', '3,64,0:walk', '4,64,0:walk', '5,64,0:walk',
    ]), actionPath(p).join(' | '));
}

// ── tunnel ──────────────────────────────────────────────────────────────
{
    const dir = makeDir();
    const cells = [];
    for (let x = 0; x < 40; x++) {
        for (let z = 0; z < 6; z++) {
            if (x >= 20 && x <= 21) cells.push({ x, z, y: 66, t: T.SOLID });
            else if (x >= 22) cells.push({ x, z, y: 61, t: T.SOLID });
            else cells.push({ x, z, y: 62, t: T.SOLID });
        }
    }
    saveSurfaces(dir, cells);
    const p = plan3D(dir, { x: 18, y: 63, z: 3 }, { x: 25, y: 63, z: 3 }, {
        maxNodes: 60000, margin: 8, maxMs: Infinity,
    });
    check('tunnel: ok/cost/nodes/surfaces', p.ok === true && p.cost === 37.3 && p.nodes === 88 && p.surfaces === 144,
        JSON.stringify({ ok: p.ok, cost: p.cost, nodes: p.nodes, surfaces: p.surfaces }));
    check('tunnel: exact action path', JSON.stringify(actionPath(p)) === JSON.stringify([
        '18,62,3:start', '19,62,3:walk', '20,62,3:dig', '21,62,3:dig',
        '22,61,3:down', '23,61,3:walk', '24,61,3:walk', '25,61,3:walk',
    ]), actionPath(p).join(' | '));
}

// ── failure memory ──────────────────────────────────────────────────────
{
    const dir = makeDir();
    const cells = [];
    for (let x = 0; x < 30; x++) cells.push({ x, z: 0, y: 64, t: T.SOLID });
    saveSurfaces(dir, cells);
    const from = { x: 0, y: 65, z: 0 };
    const to = { x: 20, y: 65, z: 0 };
    const before = plan3D(dir, from, to, { maxNodes: 20000, margin: 4, maxMs: Infinity });
    for (let i = 0; i < 3; i++) recordFail(dir, 8, 64, 0);
    const after = plan3D(dir, from, to, { maxNodes: 20000, margin: 4, maxMs: Infinity });
    check('failure memory: global x,y,z key increases cost',
        before.ok && after.ok && after.cost > before.cost,
        `${before.cost} -> ${after.cost}`);
}

// ── budget / missing data ───────────────────────────────────────────────
{
    const dir = makeDir();
    const cells = [];
    for (let x = 0; x < 100; x++) for (let z = 0; z < 10; z++) cells.push({ x, z, y: 64, t: T.SOLID });
    saveSurfaces(dir, cells);
    const p = plan3D(dir, { x: 0, y: 65, z: 0 }, { x: 99, y: 65, z: 9 }, {
        maxNodes: 1, margin: 5, maxMs: Infinity,
    });
    check('budget: node limit returns BUDGET with diagnostics',
        p.ok === false && p.code === 'BUDGET' && p.budget.kind === 'nodes'
        && p.budget.maxNodes === 1 && p.budget.nodes === 1,
        JSON.stringify(p));
}

{
    const dir = makeDir();
    const p = plan3D(dir, { x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 0 }, {
        maxNodes: 100, margin: 2, maxMs: Infinity,
    });
    check('missing data: NO_DATA and empty path', p.ok === false && p.code === 'NO_DATA'
        && Array.isArray(p.path) && p.path.length === 0, JSON.stringify(p));
}

for (const d of dirs) closeDb3d(d);
for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);