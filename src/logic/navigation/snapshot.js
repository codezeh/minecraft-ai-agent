/**
 * 把 terrain 查询适配成纯规划输入。
 *
 * logic 不直接 import 历史 terrain3d；boxSurfaces/readFails/types 由 composition
 * root 注入，这样快照边界明确，也能在不碰 SQLite 的情况下单测 planner。
 */
import { makeVoxelKeyCodec } from './key_codec.js';

export function buildPlanningSnapshot({
    baseDir,
    from,
    to,
    margin = 24,
}, deps = {}) {
    const { boxSurfaces, readFails, types } = deps;
    if (typeof boxSurfaces !== 'function') throw new Error('buildPlanningSnapshot 需要注入 boxSurfaces()');
    if (typeof readFails !== 'function') throw new Error('buildPlanningSnapshot 需要注入 readFails()');

    const sx = Math.floor(from.x);
    const sy = Math.floor(from.y);
    const sz = Math.floor(from.z);
    const tx = to ? Math.floor(to.x) : null;
    const ty = to ? Math.floor(to.y) : null;
    const tz = to ? Math.floor(to.z) : null;

    const x0 = Math.min(sx, tx ?? sx) - margin;
    const x1 = Math.max(sx, tx ?? sx) + margin;
    const z0 = Math.min(sz, tz ?? sz) - margin;
    const z1 = Math.max(sz, tz ?? sz) + margin;
    const yLo = Math.min(sy, ty ?? sy) - 40;
    const yHi = Math.max(sy, ty ?? sy) + 40;
    const bounds = { x0, x1, z0, z1, yLo, yHi };
    const codec = makeVoxelKeyCodec(bounds);

    const rows = boxSurfaces(baseDir, x0, z0, x1, z1, yLo, yHi);
    const surfaces = new Map();
    for (const row of rows) surfaces.set(codec.key(row.x, row.y, row.z), row.t);

    let fails = new Map();
    // 失败记忆是旁路；读不到时不阻断规划，保持旧行为。
    try { fails = readFails(baseDir); } catch { /* no failure memory */ }

    return { surfaces, fails, bounds, codec, types, surfaceCount: surfaces.size };
}

export default buildPlanningSnapshot;