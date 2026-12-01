/** W4 纯导航核心单元测试：不读 SQLite、不启动 bot。 */
import { C3, stepCost } from '../src/logic/navigation/cost.js';
import { Heap } from '../src/logic/navigation/heap.js';
import { makeVoxelKeyCodec } from '../src/logic/navigation/key_codec.js';
import { createPlanBudget, DEFAULT_PLAN_MAX_MS, PLAN_BUDGET_CHECK_EVERY } from '../src/logic/navigation/budget.js';
import { describePlan } from '../src/logic/navigation/describe.js';
import { normalizeNavigationTarget } from '../src/logic/navigation/target.js';
import { ARRIVAL, arrivalStatus, feetYToSurfaceY, mapPlanFailure, surfaceYToFeetY } from '../src/logic/navigation/policy.js';
import { isStalledMove } from '../src/logic/navigation/stall.js';
import { buildPlanningSnapshot } from '../src/logic/navigation/snapshot.js';
import { planVoxel } from '../src/logic/navigation/planner.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};
const T = { SOLID: 0, WATER: 1, LAVA: 2, BUILT: 3, LEAVES: 4, CLIMBABLE: 5, SUBMERGED: 6 };

check('cost constants match the frozen planner', C3.flat === 1 && C3.up1 === 2.5
    && stepCost(0) === 1 && stepCost(1) === 2.5 && stepCost(2) === 8.5
    && stepCost(3) === 20.5 && stepCost(-1) === 1.3);

const heap = new Heap();
for (const f of [3, 1, 2]) heap.push({ f });
const order = [heap.pop().f, heap.pop().f, heap.pop().f, heap.pop()];
check('heap pops smallest f first', JSON.stringify(order) === JSON.stringify([1, 2, 3, null]), JSON.stringify(order));

const codec = makeVoxelKeyCodec({ x0: 10, x1: 12, z0: 20, z1: 22, yLo: 60, yHi: 62 });
const k = codec.key(11, 61, 21);
check('key codec round-trips local coordinates', k >= 0
    && JSON.stringify(codec.decode(k)) === JSON.stringify({ x: 11, y: 61, z: 21 }));
check('key codec returns -1 outside bbox', codec.key(9, 61, 21) === -1 && codec.key(11, 63, 21) === -1);

let now = 100;
const budget = createPlanBudget({ maxMs: 10, startedAt: 100, clock: () => now });
now = 109;
const beforeDeadline = budget.timeExpired(PLAN_BUDGET_CHECK_EVERY);
now = 110;
const atDeadline = budget.timeExpired(PLAN_BUDGET_CHECK_EVERY);
const offCheck = budget.timeExpired(PLAN_BUDGET_CHECK_EVERY - 1);
check('budget uses fake clock and checks at fixed interval', beforeDeadline === false
    && atDeadline === true && offCheck === false && DEFAULT_PLAN_MAX_MS === 200 && PLAN_BUDGET_CHECK_EVERY === 256);

check('target normalization preserves optional y', JSON.stringify(normalizeNavigationTarget({ x: 1, z: 2 }))
    === JSON.stringify({ x: 1, y: null, z: 2 })
    && normalizeNavigationTarget({ x: NaN, z: 2 }) === null);
check('surface/feet conversion is explicit', surfaceYToFeetY(64) === 65
    && feetYToSurfaceY(65.9) === 64);
check('arrival policy distinguishes height miss', arrivalStatus({ remain: 0, vertRemain: 56, arriveTol: 5, arriveYTol: 1 })
    === ARRIVAL.HEIGHT_MISS && arrivalStatus({ remain: 5, vertRemain: 1, arriveTol: 5, arriveYTol: 1 }) === ARRIVAL.ARRIVED
    && arrivalStatus({ remain: 6, vertRemain: 0, arriveTol: 5, arriveYTol: 1 }) === ARRIVAL.CONTINUE);
check('plan failure mapping stays stable', (() => {
    const a = mapPlanFailure({ code: 'BUDGET', budget: { kind: 'time' } });
    const b = mapPlanFailure({ code: 'NO_START' });
    const c = mapPlanFailure(null);
    return a.sourceCode === 'BUDGET' && a.code === 'NO_PATH' && a.budget.kind === 'time'
        && b.code === 'NO_START' && c.sourceCode === 'THREW' && c.code === 'NO_DATA';
})());
check('stall policy uses movedEnough data', isStalledMove({ data: { gap: 0.2, minMove: 0.5 } }) === true
    && isStalledMove({ data: { gap: 2, minMove: 0.5 } }) === false);

const bounds = { x0: 0, x1: 8, z0: 0, z1: 0, yLo: 63, yHi: 66 };
const snapshot = buildPlanningSnapshot({
    baseDir: 'fake', from: { x: 0, y: 65, z: 0 }, to: { x: 5, y: 65, z: 0 }, margin: 2,
}, {
    boxSurfaces: () => Array.from({ length: 6 }, (_, x) => ({ x, y: 64, z: 0, t: T.SOLID })),
    readFails: () => new Map([['8,64,0', 3]]),
    types: T,
});
check('snapshot builder makes local surface keys and preserves global fail keys',
    snapshot.surfaces.size === 6 && snapshot.fails.get('8,64,0') === 3
    && snapshot.codec.key(0, 64, 0) >= 0);
const pure = planVoxel(snapshot, { x: 0, y: 65, z: 0 }, { x: 5, y: 65, z: 0 }, { maxMs: Infinity, maxNodes: 1000 });
const waterCodec = makeVoxelKeyCodec({ x0: 0, x1: 5, z0: 0, z1: 0, yLo: 64, yHi: 65 });
const waterSurfaces = new Map();
for (let x = 0; x <= 5; x++) waterSurfaces.set(waterCodec.key(x, 64, 0), x === 0 ? T.SOLID : T.WATER);
const waterPlan = planVoxel({
    surfaces: waterSurfaces, fails: new Map(), bounds: { x0: 0, x1: 5, z0: 0, z1: 0, yLo: 64, yHi: 65 },
    codec: waterCodec, types: T,
}, { x: 0, y: 65, z: 0 }, { x: 5, y: 65, z: 0 }, { maxMs: Infinity, maxNodes: 200, maxDrop: 1, maxClimb: 1 });
check('water surface excludes impossible dig actions', waterPlan.ok === true
    && waterPlan.path.some((p) => p.action === 'swim')
    && !waterPlan.path.some((p) => p.action === 'dig'), JSON.stringify(waterPlan.path));
const wetHeadSurfaces = new Map();
const wetHeadCodec = makeVoxelKeyCodec({ x0: 0, x1: 2, z0: 0, z1: 0, yLo: 64, yHi: 65 });
wetHeadSurfaces.set(wetHeadCodec.key(0, 64, 0), T.SOLID);
wetHeadSurfaces.set(wetHeadCodec.key(1, 64, 0), T.SOLID);
wetHeadSurfaces.set(wetHeadCodec.key(1, 65, 0), T.WATER);
const wetHeadPlan = planVoxel({
    surfaces: wetHeadSurfaces, fails: new Map(), bounds: { x0: 0, x1: 2, z0: 0, z1: 0, yLo: 64, yHi: 65 },
    codec: wetHeadCodec, types: T,
}, { x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 0 }, { maxMs: Infinity, maxNodes: 200, maxDrop: 1, maxClimb: 1 });
check('dig never enters a column whose head is water', !wetHeadPlan.path.some((p) => p.action === 'dig'), JSON.stringify(wetHeadPlan.path));
const unknownSurfaces = new Map();
const unknownCodec = makeVoxelKeyCodec({ x0: 0, x1: 1, z0: 0, z1: 0, yLo: 64, yHi: 65 });
unknownSurfaces.set(unknownCodec.key(0, 64, 0), T.SOLID);
unknownSurfaces.set(unknownCodec.key(1, 64, 0), undefined);
const unknownPlan = planVoxel({
    surfaces: unknownSurfaces, fails: new Map(), bounds: { x0: 0, x1: 1, z0: 0, z1: 0, yLo: 64, yHi: 65 },
    codec: unknownCodec, types: T,
}, { x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 0 }, { maxMs: Infinity, maxNodes: 100, maxDrop: 1, maxClimb: 1 });
check('unknown surface type cannot become a walkable or diggable step', !unknownPlan.path.some((p) => p.action === 'dig' || p.action === 'walk'), JSON.stringify(unknownPlan));
check('planVoxel returns the frozen flat path without SQLite', pure.ok === true && pure.cost === 5
    && pure.path.map((p) => p.action).join(',') === 'start,walk,walk,walk,walk,walk');
check('describePlan is the compatibility summary', describePlan(pure).includes('6 步') && describePlan(pure).includes('代价 5.0'));

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);