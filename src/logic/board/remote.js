/**
 * board 域的 **remote 实现占位**（远程联机形态）。
 *
 * ══ 为什么不实现（这一条要能说服未来的自己）══
 * "远程 board" 意味着**面板/逻辑**与**任务板数据**不在同一台机器上，那就必须先定死：
 *   1. 传输协议（HTTP？WebSocket 帧？还是直接复用某个 RPC 框架）；
 *   2. 鉴权（谁能读别人的任务板 —— 这不是 local 形态里"同一台机器就是同一个人"能类比的）；
 *   3. 一致性与并发（租约 `lease_until` 是**本地时钟**判的；跨机器后时钟偏移会让"谁先抢到"
 *      取决于谁的钟快，这必须由协议解决，不是实现细节）；
 *   4. 离线/断线语义（本地形态断线=进程没了；远程形态断线后任务状态归谁）。
 * 这四件事都还没有决策记录。**编一套协议出来**是最坏的选择：它会变成事实标准，
 * 等真正的协议定下来时要么兼容它、要么破坏性迁移。
 *
 * ⇒ 所以这里只有占位：每个方法抛 `NotImplementedError`，消息里写清缺哪些决策。
 *   等 ADR-0002 补上协议与鉴权决策后，再来实现本文件（届时把那段决策写进消息里）。
 */

import { NotImplementedError } from '../../model/errors.js';

const WHY = '远程 board 需要先定协议/鉴权/跨机租约时钟/断线语义四项决策（见 ADR-0002 §远程形态）；'
    + '在决策落地前不实现，以免编出的协议变成事实标准。';

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 * @returns {{listJobs: Function, countJobs: Function}}
 */
export function createRemoteBoardImpl(deps) {
    const modeNote = deps && deps.mode ? `（本次形态：${deps.mode}）` : '';

    return {
        /** @throws {NotImplementedError} 恒抛 */
        listJobs() {
            throw new NotImplementedError('board/remote.listJobs', WHY + modeNote);
        },
        /** @throws {NotImplementedError} 恒抛 */
        countJobs() {
            throw new NotImplementedError('board/remote.countJobs', WHY);
        },
    };
}

export default createRemoteBoardImpl;
