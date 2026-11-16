/**
 * connection 域 service 门面 —— **双形态的核心**（局域网联机 / 远程联机）。
 *
 * 调用方只依赖这三个方法，不依赖"怎么连"：
 *   · local 实现：本机/局域网直连；
 *   · remote 实现：远程通路（本轮只有占位，见 logic/connection/remote.js）。
 *
 * @typedef {Object} ConnectionServiceContract
 * @property {(q?: import('../api/connection.js').DescribeDeploymentQuery) => import('../model/dto/connection_dto.js').DeploymentInfoDto} describeDeployment
 *   返回当前生效形态的**自描述**（mode / source / reason / warnings / impl）。
 *   ★ 同步返回（纯读装配期状态，没有 I/O）；调用方不必 await。
 *   @throws {ServiceNotRegisteredError} 未装配时
 * @property {(target: import('../model/dto/connection_dto.js').ConnectionTargetDto) => Promise<import('../model/dto/connection_dto.js').ConnectionResultDto>} connect
 *   发起一次连接。local 形态下 host 通常就是本机地址。
 *   @throws {NotImplementedError} 骨架期（local 的连接语义尚未迁入）
 *   @throws {ServiceNotRegisteredError} 未装配时
 * @property {() => Promise<void>} disconnect
 *   断开当前连接（幂等：没连过时调用不应报错 —— 关机流程里不区分"连过没有"）。
 *   @throws {NotImplementedError} 骨架期
 */

import { defineService } from './registry.js';

/** 方法名清单 = 契约（见 service/board.js 里同样的说明）。 */
export const CONNECTION_METHODS = Object.freeze(['describeDeployment', 'connect', 'disconnect']);

/** @type {ConnectionServiceContract} */
export const connection = defineService('connection', CONNECTION_METHODS);

export default connection;
