/** 单轮移动是否应累计为“停滞”；输入沿用 query_stuck.movedEnough 的结果。 */
export function isStalledMove(mvInfo) {
    const stepMoved = mvInfo?.data?.gap ?? 0;
    const minMove = mvInfo?.data?.minMove ?? 2;
    return stepMoved < minMove;
}