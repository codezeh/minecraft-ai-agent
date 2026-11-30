/**
 * board 域的 local 实现（局域网/本机直连形态）。
 *
 * 本单只迁读路径：listJobs/getJob/countJobs。写路径与状态机仍在 board_store.js，
 * 不得在这里复制第二套实现。
 */

import { BOARD_STATES } from '../../api/board.js';
import { BAD_REQUEST } from '../../api/protocol_codes.js';
import { countJobsByState, queryJobRows, selectJobById } from '../../dao/board.js';
import { LayerError } from '../../model/errors.js';
import { mapBoardRow } from './mapper.js';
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

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{listJobs: Function, getJob: Function, countJobs: Function}}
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
            return mapBoardRow(selectJobById(getBoardHandle().db, id));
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
