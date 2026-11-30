/**
 * `jobs` 表的行结构 —— **JSDoc 版的 DDL**，不是第二份真相。
 *
 * 事实来源：`src/agent/library/board_store.js:111-128` 的 `CREATE TABLE jobs (...)`。
 * ★ 现状（P2 dao 收口后）：DDL 已搬进 `src/dao/board.js` 的 `BOARD_SCHEMA`，
 *   本文件的列清单与 typedef 是**行的形状**的唯一文字描述；DDL 若改列，**必须同步改这里**
 *   （否则两边漂移，与 OPS-01 那类"注释说一套、代码做一套"的坑同源）。
 *   `BOARD_DEFAULT_MAX_ATTEMPTS` 同时供 DDL 的 `DEFAULT` 与业务判耗尽使用（一处定义、两处引用）。
 *
 * 为什么先写这个文件：`dao/` 只允许 import `model/`。DAO 要拼 SELECT 的列名时，
 * 有这份清单就能"列名从 model 来、SQL 从 dao 出"，避免在 dao 里手打字符串拼错列名。
 */

/**
 * `jobs` 表的列名（顺序与 DDL 一致）。
 * @type {readonly string[]}
 */
export const BOARD_JOB_COLUMNS = Object.freeze([
    'id',
    'kind',
    'parentId',
    'title',
    'skill',
    'args',
    'why',
    'priority',
    'source',
    'assignee',
    'requires',
    'claims',
    'state',
    'attempts',
    'maxAttempts',
    'lease_owner',
    'lease_until',
    'progress',
    'checkpoint',
    'result',
    'interrupted',
    'notBefore',
    'repeat_ms',
    'dependsOn',
    'createdAt',
    'updatedAt',
]);

/**
 * `jobs.maxAttempts` 的**默认值**（DDL 里的 `DEFAULT 3` 与业务常量必须同源）。
 *
 * ★ 为什么放在 `model/`（P2 dao 收口时才提出来的）：DDL 已经搬到 `dao/board.js`（SCHEMA），
 *   而"默认最大尝试次数"同时被业务（`finish` / `expireLeases` 判耗尽）和 DDL（建表默认值）用到。
 *   若 dao 里写一个 3、`board_store` 里再写一个 3，就是本仓反复踩的"两处都以为自己在管同一件事"
 *   —— 改一处漏一处**不会报错**，只会让新建库与老库的默认值悄悄不同。
 *   所以真源放在叶子层（entity 是纯数据，谁都能 import），dao 与 board_store 各取一处。
 * @type {number}
 */
export const BOARD_DEFAULT_MAX_ATTEMPTS = 3;

/**
 * 任务板结果码（写在 `result.code` / board ack 上）。
 *
 * 这些不是动作层 contract.CODES；放在 model 叶子层是为了让 board_store、logic 与
 * 旧兼容门面共用同一份词汇，避免把字符串散落成未注册码。
 */
export const BOARD_RESULT_CODES = Object.freeze({
    LEASE_STALE: 'LEASE_STALE',
    LEASE_EXPIRED: 'LEASE_EXPIRED',
    DEP_DEAD: 'DEP_DEAD',
    ORPHAN_PARENT: 'ORPHAN_PARENT',
});

/**
 * 一行 `jobs`。字段名与 DDL 完全一致（**不做驼峰改名**：DAO 层直接对列，
 * 改名留给 DTO 层做，见 `model/dto/board_dto.js`）。
 *
 * 多数 JSON 列（`args` / `requires` / `claims` / `progress` / `checkpoint` / `result` /
 * `interrupted` / `dependsOn`）在库里是 TEXT，**未在这里声明为已解析对象** ——
 * 因为"谁负责 JSON.parse"是要迁移时才能定的（现在是 board_store 在做）。
 * 在此之前把类型写成 any/unknown，好过编一个看起来对的形状。
 *
 * @typedef {Object} BoardJobRow
 * @property {string} id 任务 id（主键）
 * @property {string} kind 任务种类（默认 `personal`）
 * @property {string|null} parentId 父任务（拆解出来的子任务）
 * @property {string|null} title 标题
 * @property {string|null} skill 要执行的技能名
 * @property {string|null} args 技能参数（库内 TEXT）
 * @property {string|null} why 为什么做这件事（给人和给模型看的理由）
 * @property {number} priority 优先级（默认 5，数字越小越先）
 * @property {string|null} source 任务来源（哪个通道/哪个agent提的）
 * @property {string|null} assignee 指定的执行者
 * @property {string|null} requires 前置（库内 TEXT）
 * @property {string|null} claims 资源预占（库内 TEXT）
 * @property {string} state 状态机当前状态（NOT NULL）
 * @property {number} attempts 已尝试次数
 * @property {number} maxAttempts 最大尝试次数
 * @property {string|null} lease_owner 租约持有者
 * @property {number|null} lease_until 租约到期（epoch ms）
 * @property {string|null} progress 进度（库内 TEXT）
 * @property {string|null} checkpoint 断点（库内 TEXT）
 * @property {string|null} result 结果（库内 TEXT）
 * @property {string|null} interrupted 中断原因（库内 TEXT）
 * @property {number|null} notBefore 最早可执行时刻（epoch ms）
 * @property {number|null} repeat_ms 重复间隔
 * @property {string|null} dependsOn 依赖（库内 TEXT）
 * @property {number} createdAt 创建时刻（epoch ms）
 * @property {number} updatedAt 更新时刻（epoch ms）
 */

export default BOARD_JOB_COLUMNS;
