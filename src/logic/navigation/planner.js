/**
 * W4 纯 3D 体素规划核心。
 *
 * 这是 path_3d.plan3D 的算法核心搬迁：输入已经是内存中的 surface/fail 快照，
 * 不读 SQLite、不碰 bot；数据库加载留在 snapshot/path_3d adapter。
 * 迁移目标是行为等价，不是重写 A*。
 */
import { C3, stepCost } from './cost.js';
import { Heap } from './heap.js';
import { makeVoxelKeyCodec } from './key_codec.js';
import { makeHeuristic } from './heuristic.js';
import { reconstructPath } from './reconstruct.js';
import { createPlanBudget, DEFAULT_PLAN_MAX_MS } from './budget.js';

/**
 * @param {{surfaces:Map<number,*>, fails:Map<string,number>, bounds?:object, codec?:object, types:object}} snapshot
 * @param {{x:number,y:number,z:number}} from
 * @param {{x:number,y:number,z:number}|null} to
 * @param {object} opts
 * @param {{startedAt?:number, clock?:Function}} runtime
 */
export function planVoxel(snapshot, from, to, opts = {}, runtime = {}) {
    const surf = snapshot?.surfaces instanceof Map ? snapshot.surfaces : new Map();
    const fails = snapshot?.fails instanceof Map ? snapshot.fails : new Map();
    const types = snapshot?.types ?? {};
    const bounds = snapshot?.bounds;
    const codec = snapshot?.codec ?? makeVoxelKeyCodec(bounds);
    const K = codec.key;
    const dec = codec.decode;

    const {
        maxNodes = 120000,
        maxMs = DEFAULT_PLAN_MAX_MS,
        maxDrop = 4,
        maxClimb = 3,
        prefer = null,
        diag = true,
    } = opts;

    const budget = createPlanBudget({
        maxMs, maxNodes,
        startedAt: runtime.startedAt,
        clock: runtime.clock ?? Date.now,
    });

    const sx = Math.floor(from.x), sy = Math.floor(from.y), sz = Math.floor(from.z);
    const tx = to ? Math.floor(to.x) : null;
    const ty = to ? Math.floor(to.y) : null;
    const tz = to ? Math.floor(to.z) : null;

    if (!surf.size) {
        return { ok: false, code: 'NO_DATA', path: [], nodes: 0, cost: Infinity, surfaces: 0 };
    }

    let start = null;
    {
        let bestD = Infinity;
        for (const d of [0, 1, -1, 2, -2, -3]) {
            const yy = sy + d;
            if (!surf.has(K(sx, yy, sz))) continue;
            if (Math.abs(d) < bestD) { bestD = Math.abs(d); start = { x: sx, y: yy, z: sz }; }
        }
    }
    if (!start) {
        let best = null, bestD = Infinity;
        for (const k of surf.keys()) {
            const q = dec(k);
            if (q.x !== sx || q.z !== sz) continue;
            const d = Math.abs(q.y - sy);
            if (d <= 2 && d < bestD) { bestD = d; best = { x: q.x, y: q.y, z: q.z }; }
        }
        start = best;
    }
    if (!start) {
        return { ok: false, code: 'NO_START', path: [], nodes: 0, cost: Infinity, surfaces: surf.size };
    }

    let goalKey = null;
    let goalPos = null;
    if (to) {
        if (surf.has(K(tx, ty, tz))) {
            goalKey = K(tx, ty, tz);
            goalPos = { x: tx, y: ty, z: tz };
        } else {
            let bestD = Infinity;
            for (const k of surf.keys()) {
                const q = dec(k);
                const dh = Math.hypot(q.x - tx, q.z - tz);
                if (dh > 4) continue;
                const dv = Math.abs(q.y - ty);
                const d = dh * 2 + dv;
                if (d < bestD) { bestD = d; goalKey = k; goalPos = { x: q.x, y: q.y, z: q.z }; }
            }
        }
    }

    const h = makeHeuristic({ tx, ty, tz, prefer, start });
    const open = new Heap();
    const seen = new Map();
    const came = new Map();
    const startK = K(start.x, start.y, start.z);
    seen.set(startK, 0);
    came.set(startK, { parent: null, action: 'start' });
    open.push({ x: start.x, y: start.y, z: start.z, g: 0, f: h(start.x, start.y, start.z) });

    let nodes = 0, found = null;
    let budgetKind = null;

    while (open.size && nodes < maxNodes) {
        const cur = open.pop();
        if (!cur) break;
        nodes++;
        if (budget.timeExpired(nodes)) { budgetKind = 'time'; break; }

        const ck = K(cur.x, cur.y, cur.z);
        if (cur.g > (seen.get(ck) ?? Infinity)) continue;
        if (goalKey !== null && ck === goalKey) { found = cur; break; }

        if (goalKey === null && tx == null) {
            let n6 = 0;
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                if (surf.has(K(cur.x + dx, cur.y, cur.z + dz))) n6++;
                if (surf.has(K(cur.x + dx * 2, cur.y, cur.z + dz * 2))) n6++;
            }
            if (n6 >= 6) {
                if (prefer) {
                    const dx = prefer.x - start.x;
                    const dz = prefer.z - start.z;
                    const len = Math.hypot(dx, dz) || 1;
                    const prog = ((cur.x - start.x) * dx + (cur.z - start.z) * dz) / len;
                    if (prog < 3) continue;
                }
                if (cur.y < start.y - 6) continue;
                found = cur; break;
            }
        }

        const DIRS = diag ? [
            [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
            [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
        ] : [
            [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
        ];
        const cand = [];
        for (const [dx, dz, mult] of DIRS) {
            const isDiag = dx !== 0 && dz !== 0;
            if (isDiag) {
                const sideA = surf.has(K(cur.x + dx, cur.y, cur.z));
                const sideB = surf.has(K(cur.x, cur.y, cur.z + dz));
                if (!sideA || !sideB) continue;
            }
            for (let dy = -maxDrop; dy <= maxClimb; dy++) {
                const ny = cur.y + dy;
                const k = K(cur.x + dx, ny, cur.z + dz);
                if (!surf.has(k)) continue;
                const t = surf.get(k);
                if (!Number.isInteger(t)) continue;
                if (t === types.LAVA) continue;
                const above = surf.get(K(cur.x + dx, ny + 1, cur.z + dz));
                const submerged = above === types.WATER;
                const curAbove = surf.get(K(cur.x, cur.y + 1, cur.z));
                const iAmSubmerged = curAbove === types.WATER;
                // 水下地面不是正常落点；保留可达性但用极高代价压到只有无路时才走。
                let underwaterFloor = false;
                if (t === types.SOLID) {
                    for (let yy = ny + 1; yy <= ny + 8; yy++) {
                        if (surf.get(K(cur.x + dx, yy, cur.z + dz)) === types.WATER) { underwaterFloor = true; break; }
                    }
                }
                if (submerged && !iAmSubmerged) continue;
                if (Math.abs(dy) > 1) {
                    const lo = Math.min(ny, cur.y), hi = Math.max(ny, cur.y);
                    let blocked = false;
                    for (let yy = lo + 1; yy < hi; yy++) {
                        const tb = surf.get(K(cur.x + dx, yy, cur.z + dz));
                        if (tb !== undefined && tb !== types.LAVA && tb !== types.WATER && tb !== types.CLIMBABLE) {
                            blocked = true;
                            break;
                        }
                    }
                    if (blocked) continue;
                }
                if (isDiag && Math.abs(dy) > 1) continue;
                let c = stepCost(dy) * mult;
                if (t === types.CLIMBABLE) continue;
                if (surf.get(K(cur.x + dx, ny + 1, cur.z + dz)) === types.LAVA) continue;
                if (t === types.WATER) c += C3.water;
                if (t === types.SUBMERGED || underwaterFloor) c += 1000;
                if (t === types.BUILT) c += 4;
                if (t === types.SUBMERGED) c += 40;
                const fh = fails.get(`${cur.x + dx},${ny},${cur.z + dz}`);
                if (fh) c *= (1 + Math.min(fh, 5));
                const action = (t === types.WATER) ? 'swim'
                    : dy > 1 ? 'jump' : dy < 0 ? 'down' : 'walk';
                cand.push({ x: cur.x + dx, y: ny, z: cur.z + dz, cost: c, action });
            }
        }

        for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const kx = cur.x + dx, kz = cur.z + dz;
            for (let dy = maxClimb + 1; dy <= 40; dy++) {
                const k = K(kx, cur.y + dy, kz);
                if (!surf.has(k)) continue;
                const t = surf.get(k);
                if (t === types.LAVA || t === types.WATER || t === types.SUBMERGED) continue;
                const curT = surf.get(K(cur.x, cur.y, cur.z));
                // 只有已知的实体/树叶/攀爬面才允许 dig。水面、水下和**未知类型**
                // 都不能作为 dig 落点：未知类型会让执行器看到实际水方块后反复 DIG_FAIL。
                const diggableType = t === types.SOLID || t === types.BUILT
                    || t === types.LEAVES || t === types.CLIMBABLE;
                if (!diggableType || curT === types.WATER || curT === types.SUBMERGED) continue;
                const targetHead = surf.get(K(kx, cur.y + dy + 1, kz));
                if (targetHead === types.WATER || targetHead === types.SUBMERGED) continue;
                const inWaterish = curT === types.WATER || t === types.WATER;
                if (inWaterish && dy > 6) continue;
                const digCells = dy + (dx || dz ? 1 : 0);
                cand.push({ x: kx, y: cur.y + dy, z: kz, cost: digCells * C3.digPer, action: 'dig' });
                if (dx || dz) {
                    cand.push({ x: kx, y: cur.y, z: kz, cost: 2 * C3.digPer + 6, action: 'dig', tunnel: true });
                }
                break;
            }
        }

        {
            if (surf.get(K(cur.x, cur.y, cur.z)) === types.CLIMBABLE) {
                let upY = cur.y;
                for (let d = 1; d <= 40; d++) {
                    const t2 = surf.get(K(cur.x, cur.y + d, cur.z));
                    if (t2 !== types.CLIMBABLE) break;
                    upY = cur.y + d;
                }
                if (upY > cur.y) cand.push({ x: cur.x, y: upY, z: cur.z, cost: (upY - cur.y) * C3.climbPer, action: 'climb' });
                let downY = cur.y;
                for (let d = 1; d <= 40; d++) {
                    const tv = surf.get(K(cur.x, cur.y - d, cur.z));
                    if (tv !== types.CLIMBABLE) break;
                    downY = cur.y - d;
                }
                if (downY < cur.y) cand.push({ x: cur.x, y: downY, z: cur.z, cost: (cur.y - downY) * C3.climbPer * 0.7, action: 'climb' });
            } else {
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    const kx = cur.x + dx, kz = cur.z + dz;
                    let grabY = null;
                    if (surf.get(K(kx, cur.y, kz)) === types.CLIMBABLE) grabY = cur.y;
                    else if (surf.get(K(kx, cur.y - 1, kz)) === types.CLIMBABLE) grabY = cur.y - 1;
                    if (grabY === null) continue;
                    let botY = grabY;
                    for (let d = 1; d <= 40; d++) {
                        if (surf.get(K(kx, botY - 1, kz)) !== types.CLIMBABLE) break;
                        botY--;
                    }
                    const under = surf.get(K(kx, botY - 1, kz));
                    if (under !== types.SOLID && under !== types.BUILT) continue;
                    if (botY > cur.y + 3) continue;
                    let upY = grabY;
                    for (let d = 1; d <= 40; d++) {
                        const t2 = surf.get(K(kx, grabY + d, kz));
                        if (t2 !== types.CLIMBABLE) break;
                        upY = grabY + d;
                    }
                    if (upY > grabY) cand.push({ x: kx, y: upY, z: kz, cost: C3.flat + (upY - grabY) * C3.climbPer, action: 'climb' });
                    if (botY < cur.y) cand.push({ x: kx, y: botY, z: kz, cost: C3.flat + (cur.y - botY) * C3.climbPer * 0.7, action: 'climb' });
                }
            }
        }

        for (const nb of cand) {
            const nk = K(nb.x, nb.y, nb.z);
            const ng = cur.g + nb.cost;
            if (ng >= (seen.get(nk) ?? Infinity)) continue;
            seen.set(nk, ng);
            came.set(nk, { parent: ck, action: nb.action });
            open.push({ x: nb.x, y: nb.y, z: nb.z, g: ng, f: ng + h(nb.x, nb.y, nb.z) + ng * 1e-6 });
        }
    }

    if (!budgetKind && nodes >= maxNodes) budgetKind = 'nodes';
    const budgetInfo = () => budget.info(budgetKind, nodes);

    if (!found && tx != null) {
        let best = null, bestD = Infinity;
        for (const [k, g] of seen) {
            const q = dec(k);
            const d = Math.hypot(q.x - tx, q.z - tz);
            if (d < bestD) { bestD = d; best = { x: q.x, y: q.y, z: q.z, g }; }
        }
        if (best && bestD < Math.hypot(sx - tx, sz - tz) - 2) {
            found = { x: best.x, y: best.y, z: best.z, g: best.g };
        }
    }

    if (!found) {
        return {
            ok: false,
            code: budgetKind ? 'BUDGET' : 'NO_PATH',
            path: [], nodes, cost: Infinity, surfaces: surf.size,
            ...(budgetKind ? { budget: budgetInfo() } : {}),
        };
    }

    const path = reconstructPath({ found: { key: K(found.x, found.y, found.z) }, came, decode: dec });
    return {
        ok: true, path, nodes,
        cost: found.g,
        surfaces: surf.size,
        start, goal: { x: found.x, y: found.y, z: found.z },
        ...(budgetKind ? { budget: budgetInfo() } : {}),
    };
}

export default planVoxel;