/**
 * terrain 生命周期边界：关闭 DAO 连接并同步清掉 logic 层缓存。
 *
 * DAO 只负责 SQLite 连接；列缓存和失败点缓存属于 logic，不能反向 import。
 * 兼容入口和组合根必须通过这里关库，避免同一路径重开/替换数据库后命中旧缓存。
 */

import { closeDb3d } from '../../dao/terrain.js';
import { clearColumnCache } from './read.js';
import { invalidateFailCache } from './fail.js';

export function closeTerrain(baseDir) {
    closeDb3d(baseDir);
    clearColumnCache();
    invalidateFailCache(baseDir);
}