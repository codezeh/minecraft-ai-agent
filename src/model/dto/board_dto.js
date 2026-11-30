/**
 * board 域传输结构（DTO）。
 *
 * DTO 是跨层契约，不直接暴露 SQL row；JSON TEXT 已在 mapper 中解析，
 * `lease_owner`/`lease_until` 已合并为 `lease`，`repeat_ms` 已转成 `repeat`。
 */

/**
 * board 列表 scope。
 * @typedef {'mine'|'claimable'|'all'} BoardScopeDto
 */

/**
 * 一张任务的稳定读视图。
 * @typedef {Object} BoardJobView
 * @property {string} id
 * @property {string} kind
 * @property {string|null} parentId
 * @property {string|null} title
 * @property {string|null} skill
 * @property {unknown} args
 * @property {string|null} why
 * @property {number} priority
 * @property {string|null} source
 * @property {string|null} assignee
 * @property {unknown} requires
 * @property {unknown} claims
 * @property {string} state
 * @property {number} attempts
 * @property {number} maxAttempts
 * @property {{owner: string|null, until: number|null}} lease
 * @property {unknown} progress
 * @property {unknown} checkpoint
 * @property {unknown} result
 * @property {unknown} interrupted
 * @property {number|null} notBefore
 * @property {{everyMs: number}|null} repeat
 * @property {unknown} dependsOn
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * 兼容旧命名；实际条目形状以 BoardJobView 为准。
 * @typedef {BoardJobView} BoardJobDto
 */

/**
 * 各状态任务计数。键始终覆盖 BOARD_STATES，没有数据的状态值为 0。
 * @typedef {Record<string, number>} BoardCountsDto
 */

/**
 * 列表查询结果信封：任务 + 本次生效的 scope。
 * @typedef {Object} BoardListResultDto
 * @property {BoardJobView[]} jobs
 * @property {BoardScopeDto} scope
 */

export default {};
