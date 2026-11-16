/**
 * terrain 域 service 门面（地形库：`bots/<bot>/worlds/<worldId>/overworld/map/terrain3d.db`）。
 *
 * @typedef {Object} TerrainServiceContract
 * @property {(q: import('../api/terrain.js').TerrainStatQuery) => Promise<import('../api/terrain.js').TerrainStat>} stat
 *   取地形库概况（chunks 与 scannedAt 要能区分"没扫过"和"扫过但为空"）。
 *   @throws {ServiceNotRegisteredError} 未装配时
 */

import { defineService } from './registry.js';

/** 方法名清单 = 契约（见 service/board.js 里同样的说明）。 */
export const TERRAIN_METHODS = Object.freeze(['stat']);

/** @type {TerrainServiceContract} */
export const terrain = defineService('terrain', TERRAIN_METHODS);

export default terrain;
