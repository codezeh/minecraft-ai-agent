/** executor 的纯决策策略；不读 bot、不碰方块。 */
export const ARRIVAL = Object.freeze({
    CONTINUE: 'continue',
    ARRIVED: 'arrived',
    HEIGHT_MISS: 'height_missing',
});

export function surfaceYToFeetY(surfaceY) {
    return surfaceY + 1;
}

export function feetYToSurfaceY(feetY) {
    return Math.floor(feetY) - 1;
}

export function arrivalStatus({ remain, vertRemain, arriveTol, arriveYTol }) {
    if (!(remain <= arriveTol)) return ARRIVAL.CONTINUE;
    return vertRemain > arriveYTol ? ARRIVAL.HEIGHT_MISS : ARRIVAL.ARRIVED;
}

export function mapPlanFailure(plan) {
    const sourceCode = plan?.code ?? 'THREW';
    const code = (sourceCode === 'NO_PATH' || sourceCode === 'BUDGET')
        ? 'NO_PATH'
        : sourceCode === 'NO_START' ? 'NO_START' : 'NO_DATA';
    return { sourceCode, code, budget: plan?.budget ?? null };
}