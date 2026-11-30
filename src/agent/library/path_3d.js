/**
 * 3D 体素规划器的兼容 adapter。
 *
 * 真正的纯 A* 核心已迁到 `src/logic/navigation/planner.js`；
 * 本文件只负责从 terrain3d 读取 surface/fail 快照，再调用 `planVoxel`。
 * `from`/`to` 仍是**面位 y**；executor 负责脚位与面位的换算。
 */
import { boxSurfaces, readFails, T } from './terrain3d.js';
import { buildPlanningSnapshot } from '../../logic/navigation/snapshot.js';
import { planVoxel } from '../../logic/navigation/planner.js';
import { describePlan } from '../../logic/navigation/describe.js';

export { C3, stepCost } from '../../logic/navigation/cost.js';
export { DEFAULT_PLAN_MAX_MS, PLAN_BUDGET_CHECK_EVERY } from '../../logic/navigation/budget.js';

/**
 * 兼容旧调用：读 SQLite 快照后交给纯 planner。
 * @param {string} baseDir
 * @param {{x:number,y:number,z:number}} from
 * @param {{x:number,y:number,z:number}|null} to
 * @param {object} opts
 */
export function plan3D(baseDir, from, to, opts = {}) {
    const startedAt = Date.now();
    const snapshot = buildPlanningSnapshot({
        baseDir,
        from,
        to,
        margin: opts.margin ?? 24,
    }, { boxSurfaces, readFails, types: T });
    return planVoxel(snapshot, from, to, opts, { startedAt, clock: Date.now });
}

/** 旧文本摘要入口。 */
export function describe3D(plan) {
    return describePlan(plan);
}