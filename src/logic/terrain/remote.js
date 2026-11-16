/**
 * terrain 域的 remote 实现占位。
 *
 * 为什么不实现：远程地形库意味着"地形数据在别的机器上"，与 board 一样缺协议/鉴权/一致性决策；
 * 而且地形数据的体积（terrain3d.db 可能是几十 MB）会让"直接远程读"变成一个传输设计问题
 * （全量同步？按区拉取？压缩？），这些都必须先定。
 */

import { NotImplementedError } from '../../model/errors.js';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{stat: Function}}
 */
export function createRemoteTerrainImpl(deps) {
    return {
        /**
         * @throws {NotImplementedError} 恒抛
         */
        stat() {
            throw new NotImplementedError(
                'terrain/remote.stat',
                '远程地形库需要先定传输/鉴权/按区拉取策略（terrain3d.db 体积不小），'
                + `见 ADR-0002 §远程形态；决策落地前不实现（形态：${deps && deps.mode}）`
            );
        },
    };
}

export default createRemoteTerrainImpl;
