/** 纯导航代价模型（与旧 path_3d 保持同值）。 */
export const C3 = Object.freeze({
    flat: 1,
    up1: 2.5,
    up2: 8.5,
    upBase: 8.5,
    upPerExtra: 12,
    downBase: 1,
    downPer: 0.3,
    digPer: 5,
    climbPer: 1.5,
    placePer: 3,
    forbidden: Infinity,
});

export function stepCost(dy) {
    if (dy === 0) return C3.flat;
    if (dy > 0) {
        if (dy === 1) return C3.up1;
        if (dy === 2) return C3.up2;
        return C3.upBase + C3.upPerExtra * (dy - 2);
    }
    const d = -dy;
    return C3.downBase + C3.downPer * d;
}