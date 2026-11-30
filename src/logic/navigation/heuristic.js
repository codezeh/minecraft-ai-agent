/** 旧 planner 的启发式；目标/方向偏好由参数注入，不读取全局状态。 */
export function makeHeuristic({ tx, ty, tz, prefer, start }) {
    return (x, y, z) => {
        if (tx != null) return (Math.hypot(x - tx, z - tz) + Math.abs(y - ty) * 0.25) * 1.3;
        if (prefer) {
            const dx = prefer.x - start.x;
            const dz = prefer.z - start.z;
            const len = Math.hypot(dx, dz) || 1;
            const prog = ((x - start.x) * dx + (z - start.z) * dz) / len;
            return Math.max(0, 60 - prog);
        }
        return 0;
    };
}