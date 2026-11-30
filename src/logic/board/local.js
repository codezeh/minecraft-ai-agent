/**
 * board 域的 local 实现（局域网/本机直连形态）。
 *
 * 读路径在 listJobs/getJob/countJobs；set-state 也在这里执行状态机，
 * 由 board_store 以兼容 facade 继续暴露旧签名。其余旧写路径仍留在
 * board_store.js，后续按计划逐个迁入，不能在这里复制第二套实现。
 */

import { BOARD_STATES } from '../../api/board.js';
import { BAD_REQUEST } from '../../api/protocol_codes.js';
import {
    attemptGuard,
    countJobsByState,
    queryJobRows,
    selectJobById,
    setJobStateRow,
} from '../../dao/board.js';
import { LayerError } from '../../model/errors.js';
import { BOARD_RESULT_CODES } from '../../model/entity/board_job.js';
import { mapBoardRow } from './mapper.js';
import { ALL_STATES, canTransition, clearsLeaseOnState } from './state.js';
import { getBoardHandle } from './runtime.js';

const VALID_SCOPES = new Set(['mine', 'claimable', 'all']);

/**
 * 把 API 读请求归一化成 DAO 过滤条件。
 *
 * 语义与 board_server 现役读路径保持一致：
 * - scope 默认 mine；
 * - state 优先于 states；
 * - claimable = assignee 为空或 mine，并强制 openOnly。
 *
 * @param {object|null|undefined} query
 * @returns {{scope: 'mine'|'claimable'|'all', normalizedQuery: object}}
 */
function normalizeListQuery(query) {
    const input = query && typeof query === 'object' ? query : {};
    const scope = input.scope ?? 'mine';
    if (!VALID_SCOPES.has(scope)) {
        throw new LayerError(`未知 scope「${scope}」（只能是 mine / claimable / all）`, BAD_REQUEST);
    }

    const states = input.state ? [input.state] : (Array.isArray(input.states) ? input.states : []);
    const normalizedQuery = {
        states,
        skill: input.skill ?? null,
        openOnly: input.openOnly === true || scope === 'claimable',
        limit: input.limit,
    };

    if (scope === 'mine') {
        normalizedQuery.assignee = input.mine ?? null;
    } else if (scope === 'claimable') {
        if (!input.mine) {
            throw new LayerError("scope='claimable' 需要 mine（bot 名）", BAD_REQUEST);
        }
        normalizedQuery.claimableFor = input.mine;
    }

    return { scope, normalizedQuery };
}

function readJob(handle, id) {
    return mapBoardRow(selectJobById(handle.db, id));
}

/**
 * 执行一次 set-state（cancel / pause / resume / 被抢占退回）。
 *
 * 这是新旧两个入口共用的唯一业务实现：
 * - controller/service 走 runtime handle；
 * - board_store.setState(db, ...) 作为兼容 facade，传 { db } 进来。
 *
 * attemptSeq 只作为 SQL 条件参与归属校验；旧客户端不传时保持旧行为。
 *
 * @param {{db: object}} handle
 * @param {{id: string, state: string, attemptSeq?: number|null}} input
 * @param {{now?: number}} [opts]
 * @returns {{ok: true, job: object} | {ok: false, code: string, message?: string}}
 */
export function applyBoardSetState(handle, input = {}, opts = {}) {
    const id = String(input?.id ?? '');
    const state = input?.state;
    const now = opts.now ?? input?.now ?? Date.now();
    const attemptSeq = input?.attemptSeq ?? opts.attemptSeq ?? null;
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

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{listJobs: Function, getJob: Function, setState: Function, countJobs: Function}}
 */
export function createLocalBoardImpl(deps) {
    void deps;

    return {
        /**
         * 列出任务。
         * @param {object} [query]
         * @returns {import('../../model/dto/board_dto.js').BoardListResultDto}
         */
        listJobs(query) {
            const { scope, normalizedQuery } = normalizeListQuery(query);
            const rows = queryJobRows(getBoardHandle(), normalizedQuery);
            return { jobs: rows.map(mapBoardRow), scope };
        },

        /**
         * 按 id 读取任务。
         * @param {string} id
         * @returns {import('../../model/dto/board_dto.js').BoardJobView|null}
         */
        getJob(id) {
            return readJob(getBoardHandle(), id);
        },

        /**
         * 修改状态；状态机和尝试守卫都在 logic 层。
         * @param {{id: string, state: string, attemptSeq?: number|null}} input
         * @returns {{ok: true, job: import('../../model/dto/board_dto.js').BoardJobView}
         *          | {ok: false, code: string, message?: string}}
         */
        setState(input) {
            return applyBoardSetState(getBoardHandle(), input);
        },

        /**
         * 各状态任务计数，补齐全部 BOARD_STATES 的 0 值。
         * @returns {import('../../model/dto/board_dto.js').BoardCountsDto}
         */
        countJobs() {
            const counted = countJobsByState(getBoardHandle());
            const result = {};
            for (const state of BOARD_STATES) {
                result[state] = Number(counted[state] ?? 0);
            }
            return result;
        },
    };
}

export default createLocalBoardImpl;
