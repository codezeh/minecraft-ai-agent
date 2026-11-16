/**
 * board 域 service 门面。
 *
 * ★ 这一层**只有签名**：方法名在此声明，实现由装配点注入（`logic/assemble.js`）。
 *   调用方 `import { board } from '.../service/board.js'` 后直接 `board.listJobs(...)`，
 *   不需要知道当前是 local 还是 remote 实现 —— 这就是双形态可替换的前提。
 *
 * @typedef {Object} BoardServiceContract
 * @property {(q?: import('../api/board.js').ListJobsQuery) => Promise<import('../model/dto/board_dto.js').BoardListResultDto>} listJobs
 *   列出任务（可按 state/assignee 过滤、limit 封顶）。
 *   @throws {ServiceNotRegisteredError} 未装配时
 *   @throws {Error} 实现内部错误（DAO 失败等，错误语义由实现定义）
 * @property {(q?: import('../api/board.js').CountJobsQuery) => Promise<import('../model/dto/board_dto.js').BoardCountsDto>} countJobs
 *   各状态任务计数（**所有已知状态都应在返回里**，值为 0 也要在）。
 *   @throws {ServiceNotRegisteredError} 未装配时
 */

import { defineService } from './registry.js';

/**
 * 方法名清单 = 契约。改这里必须同时改：`api/board.js`（入参/出参）、
 * `logic/board/local.js` 与 `logic/board/remote.js`（两套实现），否则装配期报 ServiceContractError。
 * @type {readonly string[]}
 */
export const BOARD_METHODS = Object.freeze(['listJobs', 'countJobs']);

/** @type {BoardServiceContract} */
export const board = defineService('board', BOARD_METHODS);

export default board;
