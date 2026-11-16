/**
 * board 域的 **local 实现**（局域网/本机直连形态）。
 *
 * ══ 现状：占位，但不是"空文件" ══
 * 现役实现还在 `src/agent/library/board_store.js`（SQL 与状态机都在那儿），
 * 本单（t32）只建骨架、**不搬业务代码**。所以这里的每个方法都是**显式未实现**：
 * 抛 `NotImplementedError`，并写清"该从哪搬、缺什么前置条件"。
 *
 * ★ 为什么不返回假数据（例如 `[]` / `{pending: 0}`）：
 *   假数据会让 controller / 面板"看起来能跑"，把"没装好"伪装成"没有数据"——
 *   这正是本仓历史上最贵的一类假修复（例如 `keep=0` 被当成不清理）。
 *   宁可抛错，让人一眼看到"还没接上"。
 *
 * ══ 迁入时的顺序（写在这里，免得下次重新想）══
 *   1. 先把 SQL 抽到 `dao/board.js`（dao 是 SQL 唯一出口；board_store.js 里那份已删，P2 完成）；
 *   2. 再把状态机/事务边界搬进本文件（logic 层）；
 *   3. 最后把 `board_store.js` 的对外函数改成本 service 的调用方，或直接删掉旧路径；
 *      在那之前**旧路径是唯一真相**，别让两套实现同时活着（ADR-0002「迁移边界」）。
 */

import { NotImplementedError } from '../../model/errors.js';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 *        装配期注入的依赖（形态信息）。骨架期用不到，但保持签名一致，
 *        迁入后需要 db 句柄/路径时也从这里来（而不是 import 具体路径）。
 * @returns {{listJobs: Function, countJobs: Function}} 实现对象（必须覆盖 service/board.js 的方法清单）
 */
export function createLocalBoardImpl(deps) {
    const modeNote = deps && deps.mode ? `（本次形态：${deps.mode}）` : '';

    return {
        /**
         * 列出任务。
         * @param {import('../../api/board.js').ListJobsQuery} [q]
         * @returns {Promise<import('../../model/dto/board_dto.js').BoardListResultDto>}
         * @throws {NotImplementedError} 骨架期恒抛
         */
        listJobs(q) {
            throw new NotImplementedError(
                'board/local.listJobs',
                '现役实现在 src/agent/library/board_store.js 的查询路径。迁移前置：先把其中的 SQL 抽到 '
                + 'src/dao/board.js（dao 是 SQL 唯一出口，见 ADR-0002；P2 已迁完 SQL），再把状态机搬到这里。'
                + `本单（t32）只建骨架，不搬业务代码。本次入参：${JSON.stringify(q ?? {})}${modeNote}`
            );
        },

        /**
         * 各状态计数。
         * @param {import('../../api/board.js').CountJobsQuery} [q]
         * @returns {Promise<import('../../model/dto/board_dto.js').BoardCountsDto>}
         * @throws {NotImplementedError} 骨架期恒抛
         */
        countJobs(q) {
            throw new NotImplementedError(
                'board/local.countJobs',
                '现役计数在 board_store.js（jobs 表按 state 分组）与面板统计路径。迁移前置同上'
                + `（dao/board.js 已在 P2 落地）。本次入参：${JSON.stringify(q ?? {})}`
            );
        },
    };
}

export default createLocalBoardImpl;
