/**
 * board 域 service 门面。
 *
 * 方法清单就是跨层契约：controller 只依赖这里，local/remote 在装配期注入实现。
 * 本单只开放读路径 listJobs/getJob/countJobs；写路径（尤其是 set-state）尚未迁移。
 */

import { defineService } from './registry.js';

/**
 * @typedef {Object} BoardServiceContract
 * @property {(query?: object) => import('../model/dto/board_dto.js').BoardListResultDto} listJobs
 *   列出任务。返回 `{jobs, scope}`，过滤语义由具体实现保持。
 * @property {(id: string) => import('../model/dto/board_dto.js').BoardJobView|null} getJob
 *   按 id 读取一张任务；不存在返回 null（不是异常）。
 * @property {() => import('../model/dto/board_dto.js').BoardCountsDto} countJobs
 *   按状态计数；返回集合必须补齐全部 BOARD_STATES。
 */

/**
 * 方法名清单 = 契约。改动时必须同步 api、local/remote 实现与装配期检查。
 * @type {readonly string[]}
 */
export const BOARD_METHODS = Object.freeze(['listJobs', 'getJob', 'countJobs']);

/** @type {BoardServiceContract} */
export const board = defineService('board', BOARD_METHODS);

export default board;
