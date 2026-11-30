/** 规划预算：时间预算与节点预算的纯状态机。 */
export const DEFAULT_PLAN_MAX_MS = 200;
export const PLAN_BUDGET_CHECK_EVERY = 256;
const BUDGET_CHECK_MASK = PLAN_BUDGET_CHECK_EVERY - 1;

export function resolvePlanTimeBudget(maxMs) {
    if (maxMs === Infinity) return Infinity;
    if (Number.isFinite(maxMs) && maxMs > 0) return Math.floor(maxMs);
    return DEFAULT_PLAN_MAX_MS;
}

export function createPlanBudget({
    maxMs = DEFAULT_PLAN_MAX_MS,
    maxNodes = 120000,
    startedAt = undefined,
    clock = Date.now,
} = {}) {
    const started = Number.isFinite(startedAt) ? startedAt : clock();
    const budgetMs = resolvePlanTimeBudget(maxMs);
    const deadline = budgetMs === Infinity ? Infinity : started + budgetMs;
    return {
        startedAt: started,
        maxMs: budgetMs,
        maxNodes,
        timeExpired(nodes) {
            return deadline !== Infinity
                && (nodes & BUDGET_CHECK_MASK) === 0
                && clock() >= deadline;
        },
        info(kind, nodes) {
            return {
                kind,
                nodes,
                ms: clock() - started,
                maxMs: Number.isFinite(budgetMs) ? budgetMs : null,
                maxNodes,
            };
        },
    };
}