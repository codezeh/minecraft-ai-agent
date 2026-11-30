/** 一条给人/模型看的路径摘要；与旧 describe3D 文本保持同口径。 */
export function describePlan(plan) {
    if (!plan.ok) {
        const b = plan.budget;
        const budgetNote = b
            ? `，**预算用尽**（${b.kind === 'time' ? '时间' : '节点'}：已扩展 ${b.nodes} 节点 / 用时 ${b.ms}ms`
                + ` / 预算 ${b.kind === 'time' ? `${b.maxMs}ms` : `${b.maxNodes} 节点`}）`
            : '';
        return `3D 规划失败（${plan.code}，看了 ${plan.surfaces} 个面、${plan.nodes} 节点${budgetNote}）`;
    }
    const digs = plan.path.filter((p) => p.action === 'dig').length;
    const ups = plan.path.filter((p) => p.action === 'jump').length;
    const downs = plan.path.filter((p) => p.action === 'down').length;
    const dy = plan.path[plan.path.length - 1].y - plan.path[0].y;
    return `${plan.path.length} 步，代价 ${plan.cost.toFixed(1)}，高差 ${dy >= 0 ? '+' : ''}${dy}`
        + (digs ? `，挖 ${digs} 处` : '') + (ups ? `，跳上 ${ups}` : '') + (downs ? `，下落 ${downs}` : '')
        + `（${plan.nodes} 节点 / ${plan.surfaces} 面）`;
}