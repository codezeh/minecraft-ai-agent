/**
 * connection 域的 local 实现（局域网/本机直连形态）。
 *
 * ══ 这里有一个**真正实现了的**方法：describeDeployment ══
 * 它不是业务逻辑，而是"把装配期已经算好的结论如实报出来"（mode/source/reason/warnings）。
 * ★ 为什么值得先把它做真：双形态这套机制最容易失败的形态是「配置写了、实际没生效」。
 *   有了自描述，面板/日志能直接回答"现在到底走哪套实现、这个结论从哪来"，
 *   不必去猜（本仓历史上"我明明设了"的排查成本很高 —— 例如 WSL 下 token 过不了
 *   WSLENV/sudo 三道墙那次）。
 *
 * connect/disconnect 仍是占位：真正的连接要接管 mineflayer 的 client 生命周期，
 * 那是 `src/mindcraft/mindserver.js` 与 agent 代码的领域，本单不许动。
 */

import { NotImplementedError } from '../../model/errors.js';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{describeDeployment: Function, connect: Function, disconnect: Function}}
 */
export function createLocalConnectionImpl(deps) {
    const mode = (deps && deps.mode) || 'local';
    const source = (deps && deps.source) || 'unknown';
    const reason = (deps && deps.reason) || '（装配期未提供 reason）';

    return {
        /**
         * 当前形态自描述（同步、无 I/O、无副作用）。
         * @returns {import('../../model/dto/connection_dto.js').DeploymentInfoDto}
         */
        describeDeployment() {
            return {
                mode,
                source,
                reason,
                warnings: [],
                impl: 'connection/local',
            };
        },

        /**
         * 发起连接（骨架期未实现）。
         * @param {import('../../model/dto/connection_dto.js').ConnectionTargetDto} target
         * @returns {Promise<import('../../model/dto/connection_dto.js').ConnectionResultDto>}
         * @throws {NotImplementedError} 骨架期恒抛
         */
        connect(target) {
            throw new NotImplementedError(
                'connection/local.connect',
                '连接会接管 mineflayer client 的生命周期，现役实现在 src/mindcraft/mindserver.js 与 agent 代码里；'
                + '本单（t32）只建骨架、不许改那些文件。迁移时先抽 client 生命周期接口，再搬进来。'
                + `本次目标：${JSON.stringify(target ?? {})}`
            );
        },

        /**
         * 断开（骨架期未实现；落地时必须**幂等**：没连过也不报错）。
         * @returns {Promise<void>}
         * @throws {NotImplementedError} 骨架期恒抛
         */
        disconnect() {
            throw new NotImplementedError(
                'connection/local.disconnect',
                '同上：client 生命周期还在 mindserver 里。实现时注意 shutdown 路径要求幂等。'
            );
        },
    };
}

export default createLocalConnectionImpl;
