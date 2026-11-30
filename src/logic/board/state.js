/**
 * board 状态机：状态集合与合法转移的唯一定义。
 *
 * 这里只放纯数据/纯函数，不碰数据库。`agent/library/board_store.js` 以兼容导出
 * 继续暴露旧名字，`logic/board/local.js` 用同一份定义执行 set-state，
 * 避免“旧 store 一套、新 service 一套”的状态机漂移。
 */

export const JOB_STATE = Object.freeze({
    PENDING: 'pending',
    READY: 'ready',
    CLAIMED: 'claimed',
    RUNNING: 'running',
    PAUSED: 'paused',
    BLOCKED: 'blocked',
    DONE: 'done',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
});

/** 全部合法状态。 */
export const ALL_STATES = new Set(Object.values(JOB_STATE));

/**
 * 合法状态转移表（06 §4/§6）。
 * 只列业务上真的会发生的边；不在表里的转移一律拒绝。
 */
export const TRANSITIONS = Object.freeze({
    pending: Object.freeze(['ready', 'cancelled']),
    ready: Object.freeze(['claimed', 'paused', 'cancelled', 'blocked', 'done']),
    claimed: Object.freeze(['running', 'ready', 'paused', 'cancelled', 'blocked', 'failed', 'done']),
    running: Object.freeze(['ready', 'paused', 'blocked', 'done', 'failed', 'cancelled']),
    paused: Object.freeze(['ready', 'cancelled', 'blocked', 'failed']),
    blocked: Object.freeze(['ready', 'cancelled']),
    done: Object.freeze([]),
    failed: Object.freeze([]),
    cancelled: Object.freeze([]),
});

/** 进入这些状态时必须释放租约，避免旧持有者继续占着单。 */
export const LEASE_CLEARING_STATES = Object.freeze([
    JOB_STATE.READY,
    JOB_STATE.PAUSED,
    JOB_STATE.CANCELLED,
    JOB_STATE.BLOCKED,
]);

/** 该状态是不是终态（终态不许再动）。 */
export function isTerminal(state) {
    return (TRANSITIONS[state] ?? []).length === 0;
}

/** 转移是否合法。 */
export function canTransition(from, to) {
    if (!ALL_STATES.has(from) || !ALL_STATES.has(to)) return false;
    return (TRANSITIONS[from] ?? []).includes(to);
}

/** 目标状态是否要清掉当前租约。 */
export function clearsLeaseOnState(state) {
    return LEASE_CLEARING_STATES.includes(state);
}

export default {
    JOB_STATE,
    ALL_STATES,
    TRANSITIONS,
    LEASE_CLEARING_STATES,
    isTerminal,
    canTransition,
    clearsLeaseOnState,
};
