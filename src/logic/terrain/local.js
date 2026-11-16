/**
 * terrain 域的 local 实现（占位）。
 *
 * 现役实现在 `src/agent/library/` 的地形相关模块与 `bots/<bot>/worlds/<worldId>/overworld/map/terrain3d.db`。
 * 迁移前置：地形库的 SQL 要先进 `dao/`（现在散在调用方），否则 logic 会直接摸文件/库，
 * 又变成"SQL 不止一个出口"。
 */

import { NotImplementedError } from '../../model/errors.js';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{stat: Function}}
 */
export function createLocalTerrainImpl(deps) {
    return {
        /**
         * 地形库概况。
         * @param {import('../../api/terrain.js').TerrainStatQuery} q
         * @returns {Promise<import('../../api/terrain.js').TerrainStat>}
         * @throws {NotImplementedError} 骨架期恒抛
         */
        stat(q) {
            throw new NotImplementedError(
                'terrain/local.stat',
                '现役读取路径在 src/agent/library/ 的地形模块（terrain3d.db 直读）。'
                + '迁移前置：把该库的 SQL/查询抽到 src/dao/ 下的 terrain DAO，再搬到这里。'
                + `本次入参：${JSON.stringify(q ?? {})}（形态：${deps && deps.mode}）`
            );
        },
    };
}

export default createLocalTerrainImpl;
