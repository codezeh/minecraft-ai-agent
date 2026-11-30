/**
 * board 域的 **remote 实现骨架**（远程联机形态）。
 *
 * ══ 本轮（P3）到底做了什么、没做什么 ══
 * 做了：**接口形状 + 明确的未实现分支**。方法名与 local 实现逐一对齐（由 service 门面
 *      的方法清单强制），调用任意一个都抛 `NotImplementedError`，错误消息里**列出缺哪些协议**。
 * 没做：不写任何 HTTP/WS 调用、不猜端点参数、不返回空数组/空计数。
 *
 * ★ 为什么不返回"空板"（`{items: [], total: 0}` / `{pending: 0, ...}`）：
 *   那会让 controller/面板"看起来能跑"，把"远程协议还没接上"伪装成"板是空的"——
 *   上层拿到 0 会据此做出真实决策（例如"没活可干，收工"）。本仓历史上最贵的一类
 *   假修复就是这种"把没接上装成没数据"。宁可抛，让人一眼看到未实现。
 *
 * ★ 为什么不"先编一套协议顶上"：
 *   "远程 board" 意味着**面板/逻辑**与**任务板数据**不在同一台机器上，必须先定死：
 *   传输（HTTP? WebSocket? RPC?）、鉴权（谁能读别人的板）、跨机租约时钟语义、
 *   断线后任务归属。这四件事都还没有决策记录。编出来的协议会变成事实标准，
 *   等真正的协议定下来时要么兼容它、要么破坏性迁移 —— 比现在没有更糟。
 *
 * ⇒ 所以本文件是**一份"缺什么"的清单 + 会炸的桩**。等协议决策落地（ADR-0002 §远程形态）
 *   再来实现，届时把决策写进 `MISSING_PROTOCOL` 对应条目的位置。
 */

import { NotImplementedError } from '../../model/errors.js';

/**
 * 远程 board 要能用，**至少**需要下面这些协议能力（当前一条都没有定）。
 *
 * ★ 这里写的是**需求**，不是已经存在的接口约定 —— 每一条都标注了"为什么非它不可"，
 *   免得下一个人以为它已经在别处实现了。写成清单而不是散文，是为了让错误消息能
 *   逐条列出来：看到 `NotImplementedError` 的人应当立刻知道"缺的是这六件事"。
 *
 * @type {readonly {id: string, need: string, why: string}[]}
 */
export const MISSING_PROTOCOL = Object.freeze([
    {
        id: 'list',
        need: '列表查询端点（按 state/assignee 过滤 + 分页游标）',
        why: '本机实现是一次 SQL，远程必须一次往返拿到同一批数据；没有分页游标就只能全量拉，'
            + '多机共用一块板时全量拉会随板增长变成瓶颈',
    },
    {
        id: 'get',
        need: '单条读取端点（按 job id）',
        why: '续租/完成前要用服务端的最新状态校验归属；只靠列表快照会拿旧状态做决策',
    },
    {
        id: 'counts',
        need: '按状态计数端点（与列表同一快照）',
        why: '面板的数字必须和列表对得上；两次独立请求在并发领活时会给出互相矛盾的画面',
    },
    {
        id: 'subscribe',
        need: '变更订阅通道（WebSocket/SSE 推送 board:changed）',
        why: '本机实现是进程内事件；跨机器没有订阅就只能轮询 —— 轮询间隔既决定延迟上限，'
            + '又会随机器数线性放大服务端负载',
    },
    {
        id: 'lease-clock',
        need: '租约的**服务端时钟**语义（lease_until 由谁判、按谁的表）',
        why: '本机实现用本地时钟判"谁先抢到"；跨机器后客户端时钟偏移会让结果取决于谁的钟快，'
            + '这必须由协议定死，不能留给实现',
    },
    {
        id: 'auth',
        need: '鉴权与身份（谁能读写哪块板）',
        why: 'local 形态"同机=同一个人"的隐含假设在远程不成立；没有这一条，'
            + '任何能连上共享服务的人都能改别人的板',
    },
    {
        id: 'offline',
        need: '断线语义（连接中断后任务归属：保持租约到过期？立即释放？）',
        why: '本地形态断线=进程没了，问题不存在；远程断线后任务归谁必须有明确规则，'
            + '否则会出现"两头都以为自己在做同一张单"',
    },
]);

/**
 * 把缺失协议清单拼成人读文本（错误消息/诊断面板共用一份，避免两处措辞漂移）。
 * @param {string} [title] 前缀（例如方法名）
 * @returns {string}
 */
export function describeMissingProtocol(title = '远程 board') {
    const lines = MISSING_PROTOCOL.map((p, i) => `  ${i + 1}. [${p.id}] ${p.need} —— ${p.why}`);
    return `${title} 缺少以下协议能力（**均未定义，不得凭空编造**）：\n${lines.join('\n')}`;
}

/**
 * 统一的未实现原因（每个方法都带上完整清单：看到错误的人不必去翻别的方法）。
 * @param {string} method 方法名
 * @param {unknown} [args] 本次入参（拼进消息，便于判断调用方期望的形状）
 * @param {string} [modeNote]
 * @returns {string}
 */
function whyNotImplemented(method, args, modeNote = '') {
    return `${describeMissingProtocol(`board/remote.${method}`)}\n`
        + '决策落地前不实现，以免编出的协议变成事实标准（见 ADR-0002 §远程形态）。'
        + `本次入参：${JSON.stringify(args ?? {})}${modeNote}`;
}

/**
 * @param {{mode: 'local'|'remote', source: string, reason: string, networkConfig: object|null}} deps
 *        装配期注入的依赖（形态信息）。远程实现真正落地时需要从 `deps.networkConfig`
 *        取对端地址/凭据 —— 那些字段**现在还不存在**，也正是本文件缺协议的一部分。
 * @returns {{listJobs: Function, getJob: Function, addJob: Function, setState: Function, countJobs: Function}} 实现对象（方法清单由 service/board.js 约束）
 */
export function createRemoteBoardImpl(deps) {
    const modeNote = deps && deps.mode ? `（本次形态：${deps.mode}）` : '';

    return {
        /**
         * 列出任务。
         * @param {import('../../api/board.js').BoardListRequest} [q]
         * @returns {Promise<import('../../model/dto/board_dto.js').BoardListResultDto>} **不会正常返回**
         * @throws {NotImplementedError} 恒抛（含缺失协议清单）
         */
        listJobs(q) {
            throw new NotImplementedError('board/remote.listJobs', whyNotImplemented('listJobs', q, modeNote));
        },

        /**
         * 各状态任务计数。
         * @param {object} [q]
         * @returns {Promise<import('../../model/dto/board_dto.js').BoardCountsDto>} **不会正常返回**
         * @throws {NotImplementedError} 恒抛（含缺失协议清单）
         */
        countJobs(q) {
            throw new NotImplementedError('board/remote.countJobs', whyNotImplemented('countJobs', q, modeNote));
        },

        /**
         * 读取一张任务单。
         * @param {string} id
         * @returns {Promise<import('../../model/dto/board_dto.js').BoardJobView|null>} **不会正常返回**
         * @throws {NotImplementedError} 恒抛（含缺失协议清单）
         */
        getJob(id) {
            throw new NotImplementedError('board/remote.getJob', whyNotImplemented('getJob', id, modeNote));
        },

        /**
         * 新增任务（远程形态仍缺写入协议，调用即抛）。
         * @param {object} input
         * @returns {Promise<never>} **不会正常返回**
         */
        addJob(input) {
            throw new NotImplementedError('board/remote.addJob', whyNotImplemented('addJob', input, modeNote));
        },

        /**
         * 修改状态（远程形态仍缺写入协议，调用即抛）。
         * @param {{id: string, state: string, reason?: string, attemptSeq?: number|null}} input
         * @returns {Promise<never>} **不会正常返回**
         */
        setState(input) {
            throw new NotImplementedError('board/remote.setState', whyNotImplemented('setState', input, modeNote));
        },
    };
}

export default createRemoteBoardImpl;
