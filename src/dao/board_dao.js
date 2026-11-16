/**
 * board 域 DAO（**SQL 唯一出口**）。
 *
 * ══ 这一层的唯一职责 ══
 * 把 SQL 与"怎么执行它"关在这里，对上层暴露**数据动作**（findJobs/countByState…），
 * 而不是暴露 SQL 字符串。上层（logic）只能看到"查一页任务"，看不到 `SELECT ... FROM jobs`。
 *
 * ══ 两条硬纪律 ══
 * 1. **只用 prepared statement（`?` 占位 + 绑定参数）**。字符串拼 SQL 会同时带来注入风险与
 *    "引号在某个值里就炸"的脆弱性。列名从 `model/entity/board_job.js` 的清单来，不要手打。
 * 2. **不做业务判断**。DAO 里出现 `if (state === 'running' && leaseUntil < now)` 这类逻辑
 *    就是走错了 —— 那是 logic 的事。DAO 只回答"按这些条件取出的行是什么"。
 *
 * ══ 现状：占位 ══
 * 现役 SQL 在 `src/agent/library/board_store.js`（含建表 SCHEMA）。本单（t32）不搬代码，
 * 所以下面的函数只给出**签名与执行契约**，实现要等迁移。
 */

import { NotImplementedError } from '../model/errors.js';
import { BOARD_JOB_COLUMNS } from '../model/entity/board_job.js';

/**
 * `jobs` 表可安全拼进 SQL 的列清单（来自 model/entity，**不是**这里手写的字面量）。
 * ★ 为什么导出：迁移时拼 `SELECT ${columns.join(', ')} FROM jobs` 需要它；
 *   同时它也是"列名只有一个来源"的机械保证。
 * @type {readonly string[]}
 */
export const JOB_COLUMNS = BOARD_JOB_COLUMNS;

/**
 * 按条件取任务行。
 *
 * @param {{db: object}} handle 数据库句柄（迁移时由装配点注入；**DAO 不自己开库**）
 * @param {{state?: string, assignee?: string, limit?: number}} query 已校验过的过滤条件
 * @returns {Promise<import('../model/entity/board_job.js').BoardJobRow[]>}
 * @throws {NotImplementedError} 骨架期恒抛
 */
export function findJobs(handle, query) {
    throw new NotImplementedError(
        'dao.findJobs',
        '现役 SQL 在 src/agent/library/board_store.js（jobs 表的查询）。迁移要点：'
        + 'SELECT 的列名用 JOB_COLUMNS，过滤条件一律 ? 绑定，limit 走参数而不是拼字符串。'
        + `本次条件：${JSON.stringify(query ?? {})}；句柄：${handle && handle.db ? '已给' : '未给'}`
    );
}

/**
 * 按 state 分组计数。
 *
 * ★ 返回**包含 0 的状态**是 logic 的责任（契约要求所有已知状态都在），DAO 只如实返回库里有的分组；
 *   若在这里补 0，就等于把"已知状态清单"这个业务知识偷偷搬进了 SQL 层。
 *
 * @param {{db: object}} handle
 * @returns {Promise<Record<string, number>>}
 * @throws {NotImplementedError} 骨架期恒抛
 */
export function countJobsByState(handle) {
    throw new NotImplementedError(
        'dao.countJobsByState',
        '现役计数在 board_store.js。迁移要点：SELECT state, COUNT(*) ... GROUP BY state；'
        + '不要在 SQL 里补 0 —— 补 0 需要"已知状态清单"，那是 logic 的知识。'
    );
}

export default { JOB_COLUMNS, findJobs, countJobsByState };
