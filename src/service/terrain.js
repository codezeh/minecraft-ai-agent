/**
 * terrain 域 service 门面。
 *
 * 方法清单就是跨层契约：controller 只依赖这里，local/remote 在装配期注入实现。
 * W4a 先收口面板 request-terrain；stat 仍保留给后续 DAO 迁移。
 */

import { defineService } from './registry.js';

export const TERRAIN_METHODS = Object.freeze(['requestTerrain', 'stat']);

export const terrain = defineService('terrain', TERRAIN_METHODS);

export default terrain;