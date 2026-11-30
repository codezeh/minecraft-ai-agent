/**
 * board 域的 local 实现（局域网/本机直连形态）。
 *
 * 读路径在 listJobs/getJob/countJobs；set-state 委托给 logic/board/set_state.js，
 * 由 board_store 以兼容 facade 继续暴露旧签名。其余旧写路径仍留在
 * board_store.js，后续按计划逐个迁入，不能在这里复制第二套实现。
 */

import { BOARD_STATES } from '../../api/board.js';
import { BAD_REQUEST } from '../../api/protocol_codes.js';
import {
    countJobsByState,
    queryJobRows,
    selectJobById,
} from '../../dao/board.js';
import { LayerError } from '../../model/errors.js';
import { mapBoardRow } from './mapper.js';
import { applyBoardAdd } from './add.js';
import { applyBoardSetState } from './set_state.js';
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
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{listJobs: Function, getJob: Function, addJob: Function, setState: Function, countJobs: Function}}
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
         * 落一张已校验的任务。
         * @param {object} input
         * @param {{now?: number}} [context]
         * @returns {import('../../model/dto/board_dto.js').BoardJobView}
         */
        addJob(input, context = {}) {
            return applyBoardAdd(getBoardHandle(), input, { now: context?.now });
        },

        /**
         * 修改状态；状态机和尝试守卫都在 logic 层。
         * @param {{id: string, state: string, attemptSeq?: number|null}} input
         * @param {{now?: number}} [context] 可信 adapter/装配点注入的时钟
         * @returns {{ok: true, job: import('../../model/dto/board_dto.js').BoardJobView}
         *          | {ok: false, code: string, message?: string}}
         */
        setState(input, context = {}) {
            return applyBoardSetState(getBoardHandle(), input, { now: context?.now });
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
