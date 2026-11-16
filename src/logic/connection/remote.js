/**
 * connection 域的 remote 实现占位（远程联机形态）。
 *
 * ══ 为什么只留占位（本任务明确要求：不要编造协议）══
 * 「远程联机」至少要定四件事，而现在一件都没定：
 *   1. **通路形态**：直连对方公网地址？经中转（relay）？还是走现成的 ViaProxy 实例
 *      （仓里已有 `services/viaproxy`，但它是"协议版本转换"，不是"网络可达"）；
 *   2. **身份**：远端服务端凭什么相信这台机器（token？证书？谁签发、怎么轮换）；
 *   3. **可达性**：NAT/防火墙/动态 IP —— 没有 relay 时"能连上"是运气；
 *   4. **失败语义**：超时/半连接/被踢 各自的退避与告警口径。
 * 没有这四条就实现，只会产出一个"在本机测试能通、换网络就碎"的实现，
 * 然后被人当成契约 —— 比没有更糟。
 *
 * ★ 即便如此，describeDeployment 也要能答（它不是协议，只是自描述）——
 *   否则切到 remote 后，诊断入口先坏了，反而更难查。
 */

import { NotImplementedError } from '../../model/errors.js';

const WHY = '远程联机缺通路形态/身份/可达性/失败语义四项决策（见 ADR-0002 §远程形态）；'
    + '决策落地前不实现，避免产出一个"本机能通、换网络就碎"的假实现。';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{describeDeployment: Function, connect: Function, disconnect: Function}}
 */
export function createRemoteConnectionImpl(deps) {
    const mode = (deps && deps.mode) || 'remote';
    const source = (deps && deps.source) || 'unknown';
    const reason = (deps && deps.reason) || '（装配期未提供 reason）';

    return {
        /**
         * 当前形态自描述（同步、无 I/O）。
         * @returns {import('../../model/dto/connection_dto.js').DeploymentInfoDto}
         */
        describeDeployment() {
            return {
                mode,
                source,
                reason,
                warnings: ['remote 形态的实现是占位：connect/disconnect 会抛 NotImplementedError'],
                impl: 'connection/remote',
            };
        },

        /**
         * @throws {NotImplementedError} 恒抛
         */
        connect() {
            throw new NotImplementedError('connection/remote.connect', WHY);
        },

        /**
         * @throws {NotImplementedError} 恒抛
         */
        disconnect() {
            throw new NotImplementedError('connection/remote.disconnect', WHY);
        },
    };
}

export default createRemoteConnectionImpl;
