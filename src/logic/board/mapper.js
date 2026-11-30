/**
 * 任务板纯行映射（只做 DB row -> DTO 的字段整形，不含 SQL/状态机/事务）。
 *
 * `agent/library/board_store.js` 继续把 `mapBoardRow` 以 `rowToJob` 的名字
 * re-export，旧调用方的导入与语义保持不变。
 */

export const JSON_COLS = new Set([
    'args',
    'requires',
    'claims',
    'progress',
    'checkpoint',
    'result',
    'dependsOn',
    'interrupted',
]);

/** JSON 坏数据与旧 rowToJob 一样返回 null，不把异常漏到业务层。 */
export function safeParse(value) {
    try { return JSON.parse(value); } catch { return null; }
}

/** DB 行 -> 任务单对象（字段名与 06 §4 一致）。 */
export function mapBoardRow(row) {
    if (!row) return null;
    const job = {};
    for (const [key, value] of Object.entries(row)) {
        if (JSON_COLS.has(key)) {
            job[key] = value == null ? null : safeParse(value);
        } else if (key === 'repeat_ms') {
            job.repeat = value == null ? null : { everyMs: value };
        } else if (key === 'lease_owner' || key === 'lease_until') {
            // 合并成 06 §4 的 lease:{owner,until}
            job.lease = job.lease ?? { owner: null, until: null };
            if (key === 'lease_owner') job.lease.owner = value ?? null;
            else job.lease.until = value ?? null;
        } else {
            job[key] = value;
        }
    }
    if (!job.lease) job.lease = { owner: null, until: null };
    return job;
}
