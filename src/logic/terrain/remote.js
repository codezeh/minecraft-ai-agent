/** terrain 域的 remote 占位实现。 */

import { NotImplementedError } from '../../model/errors.js';

export function createRemoteTerrainImpl(deps) {
    const why = (method) => `远程地形库尚未定义传输/鉴权/按区拉取策略（${method}；形态：${deps?.mode ?? 'unknown'}）`;
    return {
        requestTerrain() { throw new NotImplementedError('terrain/remote.requestTerrain', why('requestTerrain')); },
        stat() { throw new NotImplementedError('terrain/remote.stat', why('stat')); },
    };
}

export default createRemoteTerrainImpl;