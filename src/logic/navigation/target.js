/** 目标归一化；与 nav_core.normalizeDest 的同口径纯函数。 */
function finiteXZ(p) {
    return !!p && Number.isFinite(p.x) && Number.isFinite(p.z);
}

export function normalizeNavigationTarget(target) {
    if (!target || typeof target !== 'object') return null;
    if (target.kind === 'point') {
        const p = target.pos ?? target.posXZ ?? null;
        if (!finiteXZ(p)) return null;
        return { x: p.x, y: Number.isFinite(p.y) ? p.y : null, z: p.z };
    }
    if (!finiteXZ(target)) return null;
    return { x: target.x, y: Number.isFinite(target.y) ? target.y : null, z: target.z };
}
export const normalizeDest = normalizeNavigationTarget;