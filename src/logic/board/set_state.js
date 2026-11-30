/**
 * board set-state 的唯一业务实现（纯 logic，不依赖 socket/controller）。
 *
 * - `logic/board/local.js` 通过 service 调用它；
 * - `agent/library/board_store.js` 的旧 `setState(db, ...)` 通过兼容 facade 调用它；
 * - 未来 remote/其他 adapter 也应复用这里的状态机与 attempt 守卫。
 */

import {
    attemptGuard,
    selectJobById,
    setJobStateRow,
} from '../../dao/board.js';
import { BOARD_RESULT_CODES } from '../../model/entity/board_job.js';
import { mapBoardRow } from './mapper.js';
import { ALL_STATES, canTransition, clearsLeaseOnState } from './state.js';

function readJob(handle, id) {
    return mapBoardRow(selectJobById(handle.db, id));
}

/**
 * @param {{db: object}} handle
 * @param {{id: string, state: string, attemptSeq?: number|null}} input
 * @param {{now?: number}} [opts] `now` 必须由可信 adapter/装配点传入，不接受 payload 自报
 * @returns {{ok: true, job: object} | {ok: false, code: string, message?: string}}
 */
export function applyBoardSetState(handle, input = {}, opts = {}) {
    const id = String(input?.id ?? '');
    const state = input?.state;
    const now = opts.now ?? Date.now();
    const attemptSeq = input?.attemptSeq ?? null;
    const job = readJob(handle, id);

    if (!job) return { ok: false, code: 'NO_TARGET' };
    if (!ALL_STATES.has(state)) {
        return { ok: false, code: 'INTERNAL', message: `未知状态 ${state}` };
    }
    if (!canTransition(job.state, state)) {
        return { ok: false, code: 'INTERNAL', message: `非法转移 ${job.state} → ${state}` };
    }

    const updated = setJobStateRow(handle.db, {
        state,
        now,
        id,
        fromState: job.state,
        clearLease: clearsLeaseOnState(state),
        guard: attemptGuard(attemptSeq),
    });

    if (updated.changes === 0) {
        return {
            ok: false,
            code: BOARD_RESULT_CODES.LEASE_STALE,
            message: '这不是当前尝试（attemptSeq 不匹配）：本次改状态一个字段都没落库',
        };
    }

    return { ok: true, job: readJob(handle, id) };
}

export default applyBoardSetState;
