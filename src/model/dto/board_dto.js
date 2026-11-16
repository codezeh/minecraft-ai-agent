/**
 * board 域的**传输结构**（DTO）—— 跨层传输用，不是数据库行。
 *
 * 与 `model/entity/board_job.js` 的分工（这是本层的核心纪律）：
 *   · `entity/` = **库里长什么样**（列名、NOT NULL、TEXT/INTEGER），改它要跟着改 DDL/DAO；
 *   · `dto/`    = **层间/进程间长什么样**（驼峰、已解析的 JSON、只暴露该暴露的字段）。
 *   两者故意不共用一套字段名：数据库列名是历史资产（改名要迁移），而对外形状应对客户端友好。
 *   现在两份都还只是声明（骨架期没有真正的读取路径），但**从第一天就分开**，
 *   否则"顺手把 row 直接返给前端"会变成事实上的契约，以后再也拆不开。
 */

/**
 * 任务条目（返回给 controller / 面板）。
 * @typedef {Object} BoardJobDto
 * @property {string} id
 * @property {string} kind
 * @property {string} title 空标题归一成 `''`（DTO 层不做"null 还是空串"的摇摆）
 * @property {string|null} skill
 * @property {string} state
 * @property {number} priority
 * @property {number} attempts
 * @property {number} maxAttempts
 * @property {number|null} leaseUntil epoch ms；未租则为 null
 * @property {Record<string, unknown>} args 已 **JSON.parse** 的参数（解析失败时应由 logic 决定怎么兜，不要静默丢）
 * @property {number} createdAt epoch ms
 * @property {number} updatedAt epoch ms
 */

/**
 * 各状态的任务计数（面板顶栏/看板列头用）。
 * 键是 state 名，值是行数；**没有任何过滤条件时也要返回全部已知状态**（值为 0 也要在），
 * 否则前端列头会随数据"忽隐忽现"。
 *
 * @typedef {Record<string, number>} BoardCountsDto
 */

/**
 * 列表查询的**结果信封**：数据 + 被截断的信息。
 *
 * ★ 为什么不直接返回数组：分页/上限一旦存在，"你看到的是不是全部"就必须显式告诉调用方。
 *   只返回数组时，前端无法区分"就这些"与"被 limit 截断了"。
 *
 * @typedef {Object} BoardListResultDto
 * @property {BoardJobDto[]} items
 * @property {number} total 满足过滤条件的总行数（不受 limit 影响）
 * @property {boolean} truncated 是否因为 limit 被截断（`items.length < total`）
 */

export default {};
