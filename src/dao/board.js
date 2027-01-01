/**
 * board 域 DAO —— **board 相关 SQL 的唯一出口**（P2 dao 收口）。
 *
 * ══ 这一层是什么 ══
 * `jobs` / `claims` / `shared` / `team` / `team_member` / `team_chest` 这些表的所有 SQL
 * 都在本文件里。上层（`agent/library/board_store.js` 及其调用方）只看到**数据动作**
 * （`selectJobById` / `claimJobRow` / `upsertSharedRow`…），看不到 `SELECT … FROM jobs`。
 *
 * ══ 迁移口径（本单是"搬家"，不是"重写"）══
 * 1. **SQL 文本零变化**：语句逐字搬过来，索引提示、`ON CONFLICT`、`PRAGMA`、`ORDER BY`、
 *    `LIMIT` 的位置全部原样。验证方式不是"人眼看"，而是 `tools/board_dao_parity.mjs --sql-trace`
 *    把**实际执行**的 SQL 集合在迁移前后各抓一次，必须逐条相同。
 * 2. **事务边界留在调用方**：`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` 只提供
 *    "执行一条事务控制语句"的函数（`beginImmediate` / `commit` / `rollback`），
 *    **谁开事务、事务里放几条语句、业务失败怎么回滚，全在 `board_store`**。
 *    理由：跨表业务事务（预约、建队、箱子合并）表达的是业务原子性，DAO 只懂"一条语句"。
 * 3. **不做业务判断**：这里没有 `if (state === 'running' && leaseUntil < now)` 这类逻辑，
 *    也没有"空集是不是错误""JSON 要不要 parse""进度要不要取 max"。那些都留在 `board_store`。
 *
 * ══ 只是"形状上的壳"，不是新实现 ══
 * 每个函数 = 一条 prepared statement + 绑定参数 + 把结果原样交回。
 * 所以"看 dao 判断业务"是错的 —— 判据在 `board_store`，这里只有"按条件取/写哪些行"。
 *
 * ══ 为什么函数第一参是 `db`（而不是模块级单例）══
 * 连接由装配点创建并注入（`openBoard()` 在 `board_store`，测试各自开临时库）。
 * DAO 自己开库会让"测试里连到生产库"成为可能 —— 本仓板库是真数据，出一次就是事故。
 *
 * ══ 未迁移的部分（**故意的**，见 docs/audit-r11/fix-probe-rest.md）══
 * · 跨表事务：`reserve` / `mergeSharedChest` / `createTeam` / `joinTeam` / `leaveTeam` /
 *   `addTeamChest` 的事务壳仍在 `board_store`；本文件只提供事务里的**单条语句**。
 * · 行 → 对象映射：纯 jobs 行映射已收口到 `logic/board/mapper.js`；
 *   shared/team 行映射仍由 `board_store` 负责。DAO 只返回原始行，不在这里解析 JSON。
 * · `terrain3d.js` 的 SQL：属于地形模块，本单**不碰**（任务书明令）。
 */
import { BOARD_JOB_COLUMNS, BOARD_DEFAULT_MAX_ATTEMPTS } from '../model/entity/board_job.js';

/**
 * `jobs` 表可安全拼进 SQL 的列清单（来自 model/entity，**不是**这里手写的字面量）。
 * ★ 迁移时 `SELECT ${columns.join(', ')} FROM jobs` 需要它；同时它是"列名只有一个来源"的机械保证。
 * @type {readonly string[]}
 */
export const JOB_COLUMNS = BOARD_JOB_COLUMNS;

/** 与 `BOARD_JOB_COLUMNS` 同源的默认最大尝试次数（DDL 的 `DEFAULT` 也用它）。 */
export const DEFAULT_MAX_ATTEMPTS = BOARD_DEFAULT_MAX_ATTEMPTS;

// ═══════════════════════════════════════════════════════════════════════════
// 一、结构（schema 类）：建表 / 迁移 / PRAGMA / 事务控制
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 建库语句（**逐字**从 `board_store.js` 搬来，含全部索引与共享注释）。
 * ★ 注释也留着：它们是"为什么这样建"的唯一解释（比如 `claims.key` 唯一索引是为了
 *   挡住"同一资源两个占用人"）。删掉注释等于把这一层的设计理由一起删掉。
 */
export const BOARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'personal',
    parentId TEXT,
    title TEXT, skill TEXT, args TEXT,
    why TEXT, priority INTEGER NOT NULL DEFAULT 5,
    source TEXT, assignee TEXT,
    requires TEXT, claims TEXT,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    maxAttempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ATTEMPTS},
    lease_owner TEXT, lease_until INTEGER,
    progress TEXT, checkpoint TEXT, result TEXT,
    interrupted TEXT,
    notBefore INTEGER, repeat_ms INTEGER,
    dependsOn TEXT,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, priority, createdAt);
CREATE INDEX IF NOT EXISTS idx_jobs_lease ON jobs(lease_until);
CREATE INDEX IF NOT EXISTS idx_jobs_parent ON jobs(parentId, state) WHERE parentId IS NOT NULL;

-- 预约表（06 §9.2）。B1 建表未填，B3 起真正使用：
--   id    = 持有它的任务单 id
--   key   = block:x,y,z / area:x,y,z:r / container: / station: / entity: / item:
--   owner = 哪只 bot（冲突判定按 owner 区分"自己"与"别人"）
--   until = TTL 到期时刻；跟着 heartbeat 续期，过期由 expireClaims 清掉
CREATE TABLE IF NOT EXISTS claims (
    id TEXT NOT NULL, key TEXT NOT NULL, owner TEXT, until INTEGER,
    PRIMARY KEY (id, key)
);
-- ★★★ R6 #5：(id,key) 主键**挡不住**"同一个 key 属于不同 id"（两个分身各插一行 ⇒ 双占同一资源）。
--   所以 key 上加**唯一索引**：同一资源同一时刻只允许有一行；有第二个写者时，
--   数据库层只会让一个赢家落库（另一方拿到 changes=0 → 返回 CLAIM_CONFLICT）。
--   老库可能**已经**有重复 key（正是这个 bug 的现场）→ 建索引前必须先跑迁移去重，
--   见 migrateBoardSchema → ensureClaimsUniqueKey（保留到期最晚的一行，删掉其余重复）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_key ON claims(key);
-- 共享数据（B4，06 §9.3）：地标 / 危险点 / 箱子内容。三种 kind 共用一张表。
--   kind = 'landmark' | 'danger' | 'chest'
--   key  = 名字（地标）/ "x,z"（危险）/ "x,y,z"（箱子）
--   value= JSON（形状按 kind 不同，读的人自己知道）
CREATE TABLE IF NOT EXISTS shared (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT,
    owner TEXT,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (kind, key)
);
CREATE INDEX IF NOT EXISTS idx_claims_until ON claims(until);

-- 队伍（ADR D6/D13）：随存档重置。UNIQUE(world_id,name) 让"同一个存档里两个同名队"在库层就不存在。
CREATE TABLE IF NOT EXISTS team (
    id TEXT PRIMARY KEY,
    world_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(world_id, name)
);
CREATE INDEX IF NOT EXISTS idx_team_world ON team(world_id);
-- 队员。uq_team_member_avatar 是"一 avatar 同时只在一个队"的唯一落点（先建表再建索引）。
CREATE TABLE IF NOT EXISTS team_member (
    team_id TEXT NOT NULL,
    avatar_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (team_id, avatar_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_team_member_avatar ON team_member(avatar_id);
-- 队伍共享仓：**只有**这些坐标进共享账本（D13）。WG 区域必须逐格覆盖这组坐标，见 docs/audit-r6/fixes4/team.md。
CREATE TABLE IF NOT EXISTS team_chest (
    world_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    z INTEGER NOT NULL,
    added_by TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (world_id, team_id, x, y, z)
);

-- 共享库存（ADR D7）：一行 = 一张**还占着**的数量券。结算改 status=consumed，过期改 status=void。
-- ★ status 不是"多出来的字段"：D7-3 的"预占转消耗"与 D7-2 的"过期作废"要能区分，只能落在它上面；
--   行**不删**，否则"结算幂等"（同一个 reservationId 重复结算）无从判断。
CREATE TABLE IF NOT EXISTS inventory_reservation (
    id TEXT PRIMARY KEY,
    world_id TEXT NOT NULL,
    item TEXT NOT NULL,
    qty INTEGER NOT NULL,
    holder TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'held',
    consumed_qty INTEGER,
    closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inv_res_open ON inventory_reservation(world_id, item, status);
-- 库存账本（D7-3/D7-4）：只记**物理上真的动了**的数量（取用为负、对账修正为差额），见 docs/audit-r6/fixes4/inventory.md
CREATE TABLE IF NOT EXISTS inventory_ledger (
    id TEXT PRIMARY KEY,
    world_id TEXT NOT NULL,
    item TEXT NOT NULL,
    delta INTEGER NOT NULL,
    holder TEXT,
    reason TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inv_ledger ON inventory_ledger(world_id, item, at);
-- 容器缓存（D7-1）：真实箱子的**最近一次观测**；dirty=1 表示"取用结果不确定，别拿它当账"
CREATE TABLE IF NOT EXISTS container_cache (
    world_id TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    z INTEGER NOT NULL,
    items_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (world_id, x, y, z)
);
-- 访客审计（D7-6）：访客活动**不进本机账本**，只在这里留痕（append-only，不参与任何库存计算）
CREATE TABLE IF NOT EXISTS inventory_audit (
    id TEXT PRIMARY KEY,
    world_id TEXT NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    item TEXT,
    qty INTEGER,
    detail TEXT,
    at INTEGER NOT NULL
);
`;

/** 板库结构版本（与 `board_store.BOARD_SCHEMA_VERSION` 同源；见那里的长注释）。 */
export const BOARD_SCHEMA_VERSION = 5;

/** 执行建表脚本（`CREATE TABLE/INDEX IF NOT EXISTS`，存在即 no-op）。 */
export function execSchema(db) {
    db.exec(BOARD_SCHEMA);
}

/**
 * 从建表语句里抽出 `jobs` 表的列定义（`[{name, def}]`）。
 *
 * ★ 故意**从建表语句抽**，而不是另写一份列清单：两份清单一定会漂移。
 *   以后往 `BOARD_SCHEMA` 里加一列，迁移**自动**纳管。
 */
export function jobColumnDefs(schema = BOARD_SCHEMA) {
    const head = 'CREATE TABLE IF NOT EXISTS jobs (';
    const start = typeof schema === 'string' ? schema.indexOf(head) : -1;
    if (start < 0) return [];
    const open = schema.indexOf('(', start);
    const close = schema.indexOf('\n);', open);
    if (open < 0 || close < 0) return [];
    return schema.slice(open + 1, close).split(',')
        .map((def) => def.trim()).filter(Boolean)
        .map((def) => ({ name: def.split(' ')[0], def }));
}

/** `claims` 表是否存在（迁移分支用；老库可能没有这张表）。 */
export function claimsTableExists(db) {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'claims'").get();
}

/** `jobs` 表是否存在（迁移分支用；全新库没有表就不需要"补列"）。 */
export function jobsTableExists(db) {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get();
}

/** 读 `PRAGMA user_version` 的行（结构版本）。 */
export function readUserVersionRow(db) {
    return db.prepare('PRAGMA user_version').get();
}

/** 写 `PRAGMA user_version`（**写入库结构版本**；调用点负责决定写不写）。 */
export function writeUserVersion(db, version) {
    db.exec(`PRAGMA user_version = ${Number(version)}`);
}

/** `jobs` 表现有列（`PRAGMA table_info(jobs)` 的原始行；取列的语义在调用方）。 */
export function jobTableInfoRows(db) {
    return db.prepare('PRAGMA table_info(jobs)').all();
}

/** 给老库补一列（`ddl` 是**列定义片段**，由调用方从 `jobColumnDefs()` 里取）。 */
export function addJobColumn(db, ddl) {
    db.exec(`ALTER TABLE jobs ADD COLUMN ${ddl}`);
}

/** 老库里 `claims.key` 的重复值（每个 key 一行，用于去重迁移）。 */
export function duplicateClaimKeys(db) {
    return db.prepare('SELECT key FROM claims GROUP BY key HAVING COUNT(*) > 1').all();
}

/** 同一个 key 的全部预约行（按"活得最久优先"排序，迁移决定保留谁）。 */
export function claimRowidsForKey(db, key) {
    return db.prepare(
        'SELECT rowid AS rid FROM claims WHERE key=? ORDER BY (until IS NULL) ASC, until DESC, rowid ASC',
    ).all(key);
}

/** 按 rowid 删一行预约（只用于去重迁移）。 */
export function deleteClaimByRowid(db, rid) {
    return db.prepare('DELETE FROM claims WHERE rowid=?').run(rid);
}

/** 丢掉旧的**非唯一** `claims.key` 索引（唯一索引能服务同样的查询，不留两个真相）。 */
export function dropLegacyClaimsKeyIndex(db) {
    db.exec('DROP INDEX IF EXISTS idx_claims_key');
}

/** 建 `claims(key)` 唯一索引（**幂等**：已存在则 no-op）。 */
export function ensureUniqueClaimsKeyIndex(db) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_key ON claims(key)');
}

/** 设 `journal_mode = WAL` 并**读回**（调用方负责核对是否真的生效）。 */
export function setJournalModeWal(db) {
    return db.prepare('PRAGMA journal_mode = WAL').get();
}

/** 设 `busy_timeout = 5000` 并**读回**（调用方负责核对是否真的生效）。 */
export function setBusyTimeout(db) {
    return db.prepare('PRAGMA busy_timeout = 5000').get();
}

/** 只读打开时的"这个文件到底能不能读"探针（惰性打开不会在这里校验文件头）。 */
export function sqliteMasterCount(db) {
    return db.prepare('SELECT count(*) FROM sqlite_master').get();
}

/** 独立连接上的完整性复核（`quick_check(1)`；返回原始行，判定在调用方）。 */
export function quickCheckRows(probe) {
    return probe.prepare('PRAGMA quick_check(1)').all();
}

/** 开写事务（`IMMEDIATE` 在开启时就要写锁；抢不到当场抛）。 */
export function beginImmediate(db) {
    db.exec('BEGIN IMMEDIATE');
}

/** 提交当前事务。 */
export function commit(db) {
    db.exec('COMMIT');
}

/** 回滚当前事务。 */
export function rollback(db) {
    db.exec('ROLLBACK');
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、`jobs` 读（read 类）
// ═══════════════════════════════════════════════════════════════════════════

/** 按 id 取一行（`SELECT *`，列集合由表结构决定）。 */
export function selectJobById(db, id) {
    return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

/**
 * 按过滤条件取一页任务行（`board_store.listJobs` 的查询落地）。
 *
 * ★ SQL 由 `where` 片段拼成，但**片段只由调用方按白名单生成**（`state IN (?,?)` /
 *   `assignee = ?` / `(assignee IS NULL OR assignee = ?)` / `skill = ?` /
 *   `state NOT IN ('done','failed','cancelled')`），本函数不接受任意 SQL 字符串。
 * ★ `ORDER BY priority DESC, createdAt ASC` + `LIMIT ?` 与迁移前**逐字相同**：
 *   排序口径是调度语义（同级取最老），不是"随便排的"。
 *
 * @param {object} db
 * @param {{where: string[], params: Array, limit: number}} q 已由上层组装好的条件
 * @returns {Array<object>} 原始行（JSON 列仍是 TEXT，映射在 board_store）
 */
export function selectJobRows(db, { where = [], params = [], limit }) {
    const sql = `SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY priority DESC, createdAt ASC
                 LIMIT ?`;
    return db.prepare(sql).all(...params, limit);
}

/** 未终结（非 done/failed/cancelled）的单数。 */
export function countOpenJobsRow(db) {
    return db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state NOT IN ('done','failed','cancelled')").get();
}

/** 全表单数。 */
export function countAllJobsRow(db) {
    return db.prepare('SELECT COUNT(*) AS n FROM jobs').get();
}

/** 某个 state 的单数。 */
export function countJobsByStateRow(db, state) {
    return db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE state=?').get(state);
}

/** 某张单的子单 state 列表（`finish` 判"还有活着的子单"）。 */
export function selectChildStates(db, parentId) {
    return db.prepare('SELECT state FROM jobs WHERE parentId = ?').all(parentId);
}

/** 某张单的子单 `id, state`（幽灵父单扫描用）。 */
export function selectChildIdStates(db, parentId) {
    return db.prepare('SELECT id, state FROM jobs WHERE parentId = ?').all(parentId);
}

/** 某张单的子单原始行（`rollupParent` 收敛用）。 */
export function selectChildRows(db, parentId) {
    return db.prepare('SELECT * FROM jobs WHERE parentId = ?').all(parentId);
}

/** 领单候选：ready 且（共享单或指派给我）、notBefore 已到；按"个人单优先/优先级/创建时间"排序。 */
export function selectClaimCandidates(db, bot, now, maxScan) {
    return db.prepare(`
        SELECT id FROM jobs
        WHERE state = 'ready'
          AND (assignee IS NULL OR assignee = ?)
          AND (notBefore IS NULL OR notBefore <= ?)
        ORDER BY (assignee = ?) DESC, priority DESC, createdAt ASC
        LIMIT ?`).all(bot, now, bot, maxScan);
}

/** 被占用且租约已过期的单 id（`expireLeases` 扫描）。 */
export function selectExpiredLeaseIds(db, now) {
    return db.prepare(`
        SELECT id FROM jobs
        WHERE state IN ('claimed','running') AND lease_until IS NOT NULL AND lease_until < ?`)
        .all(now);
}

/** 全部 blocked 单 id（不按父单过滤；`reopenBlockedWithSatisfiedDeps`）。 */
export function selectBlockedJobIds(db) {
    return db.prepare("SELECT id FROM jobs WHERE state = 'blocked'").all();
}

/** 某个父单下 blocked 的子单 id。 */
export function selectBlockedChildIds(db, parentId) {
    return db.prepare("SELECT id FROM jobs WHERE state = 'blocked' AND parentId = ?").all(parentId);
}

/** blocked 单 id（新单优先，带 LIMIT；`reopenOrphanBlocked` 的兜底扫描）。 */
export function selectBlockedJobIdsNewestFirst(db, limit) {
    return db.prepare(
        "SELECT id FROM jobs WHERE state = 'blocked' ORDER BY rowid DESC LIMIT ?",
    ).all(limit);
}

/** 「父单还挂着、且有子单」的 parentId（新单优先，带 LIMIT；`convergeOrphanParents`）。 */
export function selectOrphanParentIds(db, runningState, readyState, limit) {
    return db.prepare(`
            SELECT DISTINCT p.id AS parentId
              FROM jobs p
              JOIN jobs c ON c.parentId = p.id
             WHERE p.state IN (?, ?)
             ORDER BY p.rowid DESC
             LIMIT ?
        `).all(runningState, readyState, limit);
}

/** 这些 id 的 `(id, state)`（`depDead` 判"依赖是不是已经死了"）。 */
export function selectJobIdStates(db, ids) {
    return db.prepare(
        `SELECT id, state FROM jobs WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids);
}

export function selectJobsByIds(db, ids) {
    return db.prepare(`SELECT * FROM jobs WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
}

/** ready 且有 `dependsOn` 的单 id（新单优先；`sweepDeadDepJobs` 兜底扫描）。 */
export function selectReadyWithDepsIds(db, readyState, limit) {
    return db.prepare(`
            SELECT id FROM jobs
             WHERE state = ? AND dependsOn IS NOT NULL
               AND dependsOn <> '[]' AND dependsOn <> 'null'
             ORDER BY rowid DESC
             LIMIT ?`).all(readyState, limit);
}

/** 幽灵父单候选 id（壳单 + 无子单 + 无活租约 + 够老；新单优先）。 */
export function selectOrphanParentCandidateIds(db, runningState, readyState, before, now, limit) {
    return db.prepare(`
            SELECT id FROM jobs j
             WHERE j.state IN (?, ?)
               AND (j.skill IS NULL OR TRIM(j.skill) = '')
               AND j.createdAt < ?
               AND (j.lease_until IS NULL OR j.lease_until <= ?)
               AND NOT EXISTS (SELECT 1 FROM jobs c WHERE c.parentId = j.id)
             ORDER BY j.rowid DESC
             LIMIT ?`).all(runningState, readyState, before, now, limit);
}

// ═══════════════════════════════════════════════════════════════════════════
// 三、`jobs` 写（write 类）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 插入一张单（26 列，顺序与 `BOARD_JOB_COLUMNS` 一致）。
 *
 * ★ 列清单**逐字**保留迁移前的写法，不从 `JOB_COLUMNS` 拼：拼出来的列序一旦与
 *   `VALUES (?,…)` 的占位数量/顺序错位，是"运行期静默写错列"这种最难查的错。
 *   （`model/entity/board_job.js` 的列清单与这里必须同步 —— 两边都写了这条约定。）
 */
export function insertJobRow(db, values) {
    return db.prepare(`INSERT INTO jobs
        (id, kind, parentId, title, skill, args, why, priority, source, assignee, requires, claims,
         state, attempts, maxAttempts, lease_owner, lease_until, progress, checkpoint, result, interrupted,
         notBefore, repeat_ms, dependsOn, createdAt, updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...values);
}

/**
 * "进度/产出账已达标 → 直接收敛成 done"的那条 UPDATE。
 *
 * ★ `WHERE id=? AND state=?` 是**并发守卫**（读到的状态作为条件），不是业务判断：
 *   谁该收敛由调用方决定，这条语句只保证"状态没被别人改过才写"。
 */
export function convergeJobToDone(db, { state, result, now, id, fromState }) {
    return db.prepare(`UPDATE jobs
        SET state=?, lease_owner=NULL, lease_until=NULL, result=?, updatedAt=?
        WHERE id=? AND state=?`).run(state, result, now, id, fromState);
}

/** 原子领单：`WHERE state='ready'` + `changes` 判成败（绝不先 SELECT 再 UPDATE）。 */
export function claimJobRow(db, { bot, leaseUntil, checkpoint, now, id }) {
    return db.prepare(`
            UPDATE jobs SET state='claimed', assignee=?, lease_owner=?, lease_until=?, checkpoint=?, updatedAt=?
            WHERE id = ? AND state = 'ready'`).run(bot, bot, leaseUntil, checkpoint, now, id);
}

/** 续租（心跳）：租约归属 + 未过期 + 尝试序号 都作为 SQL 条件。 */
export function heartbeatJobRow(db, { leaseUntil, state, progress, now, id, bot, guard }) {
    return db.prepare(`UPDATE jobs SET lease_until=?, state=?, progress=?, updatedAt=?
        WHERE id=? AND lease_owner=? AND (lease_until IS NULL OR lease_until >= ?)${guard.sql}`)
        .run(leaseUntil, state, progress, now, id, bot, now, ...guard.params);
}

/**
 * 收尾（finish）那条 UPDATE：状态/尝试数/租约/进度/断点/结果/中断一起落库。
 *
 * @param {object} p
 * @param {boolean} p.withLeaseGuard 是否追加"租约属于我"条件（老调用方不传 bot 时不加，保持既有语义）
 * @param {{sql:string, params:Array}} p.attemptGuard 尝试序号守卫（可能为空片段）
 */
export function finishJobRow(db, {
    next, attempts, progress, checkpoint, result, interrupted, now, id, fromState, fromAttempts,
    withLeaseGuard, bot, attemptGuard: aGuard,
}) {
    const leaseGuard = withLeaseGuard ? ' AND (lease_owner IS NULL OR lease_owner = ?)' : '';
    return db.prepare(`UPDATE jobs
        SET state=?, attempts=?, lease_owner=NULL, lease_until=NULL,
            progress=?, checkpoint=?, result=?, interrupted=?, updatedAt=?
        WHERE id=? AND state=? AND attempts=?${leaseGuard}${aGuard.sql}`).run(
        next, attempts, progress, checkpoint, result, interrupted,
        now, id, fromState, fromAttempts,
        ...(withLeaseGuard ? [bot] : []), ...aGuard.params,
    );
}

/**
 * 租约过期回收：回 ready / 失败，并**释放 assignee 与租约**（
 * ★ 不清 `assignee` 会让死掉的 bot 永久占着单，别的 bot 永远抢不到 —— 补充B/T31）。
 */
export function expireLeaseRow(db, { next, attempts, result, now, id }) {
    return db.prepare(`
            UPDATE jobs SET state=?, attempts=?, assignee=NULL, lease_owner=NULL,
                            lease_until=NULL, result=?, updatedAt=?
            WHERE id=? AND state IN ('claimed','running')
              AND lease_until IS NOT NULL AND lease_until < ?`)
        .run(next, attempts, result, now, id, now);
}

/** 改状态（cancel / pause / resume / 抢占退回）；`clearLease` 决定是否顺手清租约。 */
export function setJobStateRow(db, { state, now, id, fromState, clearLease, guard }) {
    return db.prepare(`UPDATE jobs SET state=?, updatedAt=?${clearLease ? ', lease_owner=NULL, lease_until=NULL' : ''}
        WHERE id=? AND state=?${guard.sql}`)
        .run(state, now, id, fromState, ...guard.params);
}

/**
 * 就地改字段（`board.update(jobId, patch)` 的落点）。
 *
 * @param {{sets: string[], params: Array}} p `sets` 是**列名 + ?** 的片段（列名白名单在上层），
 *        本函数只负责把它们拼进 `UPDATE … SET …`（SQL 文本仍只在这里出现）。
 * @param {string} p.stateGuard `patch.state` 有值时是 ` AND state=?`，否则空串
 * @param {{sql:string, params:Array}} p.guard 尝试序号守卫
 */
export function patchJobRow(db, { sets, params, stateGuard = '', fromState = null, guard }) {
    // ★ `params` 已经按 `SET` 片段顺序带上了 `updatedAt` 与 `id`（占位符出现的顺序必须与
    //   参数顺序**逐一对齐**，这是这条动态 SQL 唯一容易错的地方 —— 所以只在这里拼一次）。
    return db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id=?${stateGuard}${guard.sql}`)
        .run(...params, ...(stateGuard ? [fromState] : []), ...guard.params);
}

// ═══════════════════════════════════════════════════════════════════════════
// 四、`claims`（预约）
// ═══════════════════════════════════════════════════════════════════════════

/** 别人持有的、未过期的预约行（冲突判定：**跨类型**也要比，比的部分在调用方）。 */
export function selectLiveClaims(db, now, owner) {
    return db.prepare(
        'SELECT id, key, owner, until FROM claims WHERE until > ? AND (owner IS NULL OR owner <> ?)',
    ).all(now, owner);
}

/**
 * 抢占一条预约（upsert）。
 *
 * ★ `ON CONFLICT(key) DO UPDATE … WHERE claims.owner IS NULL OR claims.owner = excluded.owner`
 *   是**数据库层的最后一道闸**：别人的行不会被 update（`changes=0` → 调用方报 CLAIM_CONFLICT）。
 *   `WHERE` 子句是这条语句的一部分，**不许**搬到 JS 里当 if（那样就退回"先查后写"）。
 */
export function upsertClaimRow(db, { id, key, owner, until }) {
    return db.prepare('INSERT INTO claims (id, key, owner, until) VALUES (?,?,?,?) '
        + 'ON CONFLICT(key) DO UPDATE SET id=excluded.id, owner=excluded.owner, until=excluded.until '
        + 'WHERE claims.owner IS NULL OR claims.owner = excluded.owner').run(id, key, owner, until);
}

/**
 * 抢占**多条**预约（同一个 prepared statement 跑多次）。
 *
 * ★ 为什么单独一个函数：迁移前 `reserve` 是**在循环外** prepare 一次、循环内 run 多次。
 *   若这里改成"每个 key 都 prepare 一次"，语句编译次数就变了 —— 那是性能回归的隐患，
 *   而性能是本单的硬约束之一（对比表见 docs/audit-r11/fix-probe-rest.md）。
 *
 * @returns {Array<{key: string, changes: number}>} 每个 key 的实际写入结果（0 ⇒ 被别人占着）
 */
export function upsertClaimRows(db, { id, keys, owner, until }) {
    const stmt = db.prepare('INSERT INTO claims (id, key, owner, until) VALUES (?,?,?,?) '
        + 'ON CONFLICT(key) DO UPDATE SET id=excluded.id, owner=excluded.owner, until=excluded.until '
        + 'WHERE claims.owner IS NULL OR claims.owner = excluded.owner');
    return keys.map((key) => ({ key, changes: Number(stmt.run(id, key, owner, until)?.changes ?? 0) }));
}

/** 释放这张单的**某一条**预约。 */
export function deleteClaimByKey(db, id, owner, key) {
    return db.prepare('DELETE FROM claims WHERE id=? AND (owner IS NULL OR owner = ?) AND key=?')
        .run(id, owner, key);
}

/** 释放这张单的**全部**预约。 */
export function deleteClaimsOfJob(db, id, owner) {
    return db.prepare('DELETE FROM claims WHERE id=? AND (owner IS NULL OR owner = ?)').run(id, owner);
}

/** 过期预约的 key（诊断用；清理由 `deleteExpiredClaims` 做）。 */
export function selectExpiredClaimKeys(db, now) {
    return db.prepare('SELECT key FROM claims WHERE until IS NOT NULL AND until <= ?').all(now);
}

/** 清掉过期预约。 */
export function deleteExpiredClaims(db, now) {
    return db.prepare('DELETE FROM claims WHERE until IS NOT NULL AND until <= ?').run(now);
}

/** 续期这张单的预约（不校验 owner）。 */
export function renewClaimsOfJob(db, until, id) {
    return db.prepare('UPDATE claims SET until=? WHERE id=?').run(until, id);
}

/** 续期这张单**属于 owner**（或无主）的预约。 */
export function renewClaimsOfJobForOwner(db, until, id, owner) {
    return db.prepare('UPDATE claims SET until=? WHERE id=? AND (owner IS NULL OR owner=?)')
        .run(until, id, owner);
}

/** 某张单的预约行（按 key 排序）。 */
export function selectClaimsOfJob(db, jobId) {
    return db.prepare('SELECT * FROM claims WHERE id=? ORDER BY key').all(jobId);
}

/** 全部预约行。 */
export function selectAllClaims(db) {
    return db.prepare('SELECT * FROM claims ORDER BY id, key').all();
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、`shared`（地标 / 危险点 / 箱子内容）
// ═══════════════════════════════════════════════════════════════════════════

/** 写一条共享数据（upsert）。`value` 由调用方序列化（JSON.parse/stringify 属 DTO 口径）。 */
export function upsertSharedRow(db, { kind, key, value, owner, now }) {
    return db.prepare(`INSERT INTO shared (kind, key, value, owner, updatedAt) VALUES (?,?,?,?,?)
        ON CONFLICT(kind, key) DO UPDATE SET value=excluded.value, owner=excluded.owner, updatedAt=excluded.updatedAt`)
        .run(kind, key, value, owner, now);
}

/** 读一条共享数据（没有则 undefined）。 */
export function selectSharedRow(db, kind, key) {
    return db.prepare('SELECT * FROM shared WHERE kind=? AND key=?').get(kind, key);
}

/** 某一类的全部共享数据（按 `updatedAt` 倒序）。 */
export function selectSharedRowsByKind(db, kind) {
    return db.prepare('SELECT * FROM shared WHERE kind=? ORDER BY updatedAt DESC').all(kind);
}

/** 全部共享数据（按 kind + `updatedAt` 倒序）。 */
export function selectAllSharedRows(db) {
    return db.prepare('SELECT * FROM shared ORDER BY kind, updatedAt DESC').all();
}

/** 删一条共享数据。 */
export function deleteSharedRow(db, kind, key) {
    return db.prepare('DELETE FROM shared WHERE kind=? AND key=?').run(kind, key);
}

/** 某一类共享数据有几条（"这个 namespace 搬过没有"的幂等判据）。 */
export function countSharedByKindRow(db, kind) {
    return db.prepare('SELECT COUNT(*) AS n FROM shared WHERE kind=?').get(kind);
}

// ═══════════════════════════════════════════════════════════════════════════
// 六、队伍（`team` / `team_member` / `team_chest`）
// ═══════════════════════════════════════════════════════════════════════════

/** 这个 avatar 现在在哪个队（含角色、入队时刻）。 */
export function selectTeamOfAvatar(db, avatar) {
    return db.prepare(
        'SELECT t.id, t.world_id, t.name, t.created_by, t.created_at, m.role, m.joined_at '
        + 'FROM team_member m JOIN team t ON t.id = m.team_id WHERE m.avatar_id = ?',
    ).get(avatar);
}

/** 同一存档里是否已有同名队（建队前的预检；并发下仍靠唯一约束裁决）。 */
export function selectTeamIdByWorldName(db, worldId, name) {
    return db.prepare('SELECT id FROM team WHERE world_id = ? AND name = ?').get(worldId, name);
}

/** 建队一行。 */
export function insertTeamRow(db, { id, worldId, name, createdBy, createdAt }) {
    return db.prepare('INSERT INTO team (id, world_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, worldId, name, createdBy, createdAt);
}

/** 加队员一行（"一 avatar 只在一个队"由唯一索引裁决）。 */
export function insertTeamMemberRow(db, { teamId, avatarId, role, joinedAt }) {
    return db.prepare('INSERT INTO team_member (team_id, avatar_id, role, joined_at) VALUES (?, ?, ?, ?)')
        .run(teamId, avatarId, role, joinedAt);
}

/** 按 id 取队伍。 */
export function selectTeamById(db, id) {
    return db.prepare('SELECT * FROM team WHERE id = ?').get(id);
}

/** 按 id + 存档取队伍（跨存档的 id 视为不存在）。 */
export function selectTeamByIdInWorld(db, id, worldId) {
    return db.prepare('SELECT * FROM team WHERE id = ? AND world_id = ?').get(id, worldId);
}

/** 按存档 + 队名取队伍。 */
export function selectTeamByWorldName(db, worldId, name) {
    return db.prepare('SELECT * FROM team WHERE world_id = ? AND name = ?').get(worldId, name);
}

/** 移出一个队员。 */
export function deleteTeamMemberRow(db, teamId, avatarId) {
    return db.prepare('DELETE FROM team_member WHERE team_id = ? AND avatar_id = ?').run(teamId, avatarId);
}

/** 剩下的队员（按入队时刻、avatar 排序；队长转让取第一个）。 */
export function selectTeamMembers(db, teamId) {
    return db.prepare(
        'SELECT avatar_id, role, joined_at FROM team_member WHERE team_id = ? ORDER BY joined_at ASC, avatar_id ASC',
    ).all(teamId);
}

/** 某个 avatar 在这个队的角色（不是队员则 undefined）。 */
export function selectTeamMemberSeat(db, teamId, avatarId) {
    return db.prepare('SELECT role FROM team_member WHERE team_id = ? AND avatar_id = ?').get(teamId, avatarId);
}

/** 改队员角色（队长转让）。 */
export function updateTeamMemberRole(db, { role, teamId, avatarId }) {
    return db.prepare('UPDATE team_member SET role = ? WHERE team_id = ? AND avatar_id = ?')
        .run(role, teamId, avatarId);
}

/** 解散时清掉该队的共享仓坐标。 */
export function deleteTeamChestsOfTeam(db, teamId) {
    return db.prepare('DELETE FROM team_chest WHERE team_id = ?').run(teamId);
}

/** 解散时删掉队伍行。 */
export function deleteTeamRow(db, teamId) {
    return db.prepare('DELETE FROM team WHERE id = ?').run(teamId);
}

/** 这个存档里的队伍（按建队时刻、id 排序）。 */
export function selectTeamsByWorld(db, worldId) {
    return db.prepare('SELECT * FROM team WHERE world_id = ? ORDER BY created_at ASC, id ASC').all(worldId);
}

/** 某队的共享仓坐标数。 */
export function countTeamChestsRow(db, worldId, teamId) {
    return db.prepare('SELECT COUNT(*) AS n FROM team_chest WHERE world_id = ? AND team_id = ?').get(worldId, teamId);
}

/** 这个坐标是否已在这个队的共享仓里（预检；真正兜底是主键）。 */
export function selectTeamChestDup(db, { worldId, teamId, x, y, z }) {
    return db.prepare(
        'SELECT 1 AS hit FROM team_chest WHERE world_id = ? AND team_id = ? AND x = ? AND y = ? AND z = ?',
    ).get(worldId, teamId, x, y, z);
}

/** 登记一个共享仓坐标。 */
export function insertTeamChestRow(db, { worldId, teamId, x, y, z, addedBy, addedAt }) {
    return db.prepare('INSERT INTO team_chest (world_id, team_id, x, y, z, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(worldId, teamId, x, y, z, addedBy, addedAt);
}

/** 某队的共享仓坐标清单。 */
export function selectTeamChests(db, worldId, teamId) {
    return db.prepare(
        'SELECT x, y, z, added_by, added_at FROM team_chest WHERE world_id = ? AND team_id = ? ORDER BY x ASC, y ASC, z ASC',
    ).all(worldId, teamId);
}

// ═══════════════════════════════════════════════════════════════════════════
// 七、守卫片段（SQL 片段只能从这里出去）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 「这次写入属不属于**当前尝试**」的 SQL 条件（BOARD-003）。
 *
 * ★ 为什么必须做成 SQL 条件、不能用"先读再比"：租约只对**名字**，同名重领之后
 *   旧尝试的迟到 finish 仍满足 `lease_owner = 我` —— 只有在 UPDATE 的 `WHERE` 里
 *   带上 `attemptSeq`，才能让"迟到写入"自己变成 `changes=0`（无窗口）。
 * ★ 老行没有 `attemptSeq`（`json_extract` 为 NULL）时**不加约束**，保持旧行为。
 */
export function attemptGuard(attemptSeq) {
    const n = Number(attemptSeq);
    if (attemptSeq == null || attemptSeq === '' || !Number.isFinite(n)) return { sql: '', params: [] };
    return {
        sql: " AND (json_extract(checkpoint,'$.attemptSeq') IS NULL"
            + " OR CAST(json_extract(checkpoint,'$.attemptSeq') AS INTEGER) = ?)",
        params: [n],
    };
}

/** "租约为空（没人持有）或属于我"的 SQL 条件片段（`finish` / `release` / `renewClaims` 共用）。 */
export const LEASE_OWNER_GUARD = ' AND (lease_owner IS NULL OR lease_owner = ?)';

/** "改状态时把起点状态也作为条件"的片段（并发转移 → `changes=0`，不按旧快照硬写）。 */
export const STATE_GUARD = ' AND state=?';

// ═══════════════════════════════════════════════════════════════════════════
// 八、P1 骨架留下的对外签名（`dao/index.js` 的出口）
//
// ★ P1 骨架签名在 W1 收口：
//   · `queryJobRows` 是统一查询入口，`findJobs` 保留兼容并转调；
//   · `countJobsByState` 用真实 GROUP BY 返回原始计数，补 0 由 logic 负责。
// ═══════════════════════════════════════════════════════════════════════════

const JOB_QUERY_LIMIT_DEFAULT = 200;
const JOB_QUERY_LIMIT_MAX = 500;

/** 与 board_store.normalizeListLimit 同口径：非法/过小回默认，过大夹到 500。 */
function normalizeJobQueryLimit(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return JOB_QUERY_LIMIT_DEFAULT;
    const int = Math.trunc(n);
    if (int < 1) return JOB_QUERY_LIMIT_DEFAULT;
    return Math.min(int, JOB_QUERY_LIMIT_MAX);
}

/**
 * 按过滤条件取任务行（P1 契约签名；所有调用方值都只走绑定参数）。
 *
 * @param {{db: object}} handle
 * @param {{
 *   states?: string[], assignee?: string, claimableFor?: string,
 *   skill?: string, openOnly?: boolean, limit?: number
 * }} query
 * @returns {Array<object>} 原始行（JSON 列仍是库内 TEXT）
 */
export function queryJobRows(handle, query = {}) {
    const db = handle?.db;
    const where = [];
    const params = [];

    const states = Array.isArray(query.states) ? query.states : [];
    if (states.length) {
        where.push(`state IN (${states.map(() => '?').join(',')})`);
        params.push(...states);
    }
    if (query.assignee) { where.push('assignee = ?'); params.push(query.assignee); }
    if (query.claimableFor) {
        where.push('(assignee IS NULL OR assignee = ?)');
        params.push(query.claimableFor);
    }
    if (query.skill) { where.push('skill = ?'); params.push(query.skill); }
    if (query.openOnly) where.push("state NOT IN ('done','failed','cancelled')");

    return selectJobRows(db, { where, params, limit: normalizeJobQueryLimit(query.limit) });
}

/**
 * 兼容旧签名：`state` 是单状态快捷入口，其余过滤复用 queryJobRows。
 *
 * @param {{db: object}} handle
 * @param {{state?: string, states?: string[], assignee?: string, limit?: number}} query
 * @returns {Array<object>} 原始行
 */
export function findJobs(handle, query = {}) {
    const states = query.state ? [query.state] : query.states;
    return queryJobRows(handle, { ...query, states });
}

/**
 * 按 state 分组计数（P1 契约签名）。
 *
 * 返回库里真实存在的 state 计数；已知状态的 0 值补齐属于 logic 的业务知识，
 * 不在 DAO 里写第二份状态清单。
 *
 * @param {{db: object}} handle
 * @returns {Record<string, number>}
 */
export function countJobsByState(handle) {
    const rows = handle?.db.prepare(
        'SELECT state, COUNT(*) AS n FROM jobs GROUP BY state',
    ).all();
    return Object.fromEntries(rows.map((row) => [row.state, Number(row.n)]));
}

export default {
    JOB_COLUMNS,
    DEFAULT_MAX_ATTEMPTS,
    BOARD_SCHEMA,
    BOARD_SCHEMA_VERSION,
    // schema
    execSchema, jobColumnDefs, claimsTableExists, jobsTableExists, readUserVersionRow,
    writeUserVersion, jobTableInfoRows, addJobColumn, duplicateClaimKeys, claimRowidsForKey,
    deleteClaimByRowid, dropLegacyClaimsKeyIndex, ensureUniqueClaimsKeyIndex, setJournalModeWal,
    setBusyTimeout, sqliteMasterCount, quickCheckRows, beginImmediate, commit, rollback,
    // jobs 读
    selectJobById, selectJobRows, countOpenJobsRow, countAllJobsRow, countJobsByStateRow,
    selectChildStates, selectChildIdStates, selectChildRows, selectClaimCandidates,
    selectExpiredLeaseIds, selectBlockedJobIds, selectBlockedChildIds,
    selectBlockedJobIdsNewestFirst, selectOrphanParentIds, selectJobIdStates,
    selectReadyWithDepsIds, selectOrphanParentCandidateIds,
    // jobs 写
    insertJobRow, convergeJobToDone, claimJobRow, heartbeatJobRow, finishJobRow, expireLeaseRow,
    setJobStateRow, patchJobRow,
    // claims
    selectLiveClaims, upsertClaimRow, upsertClaimRows, deleteClaimByKey, deleteClaimsOfJob, selectExpiredClaimKeys,
    deleteExpiredClaims, renewClaimsOfJob, renewClaimsOfJobForOwner, selectClaimsOfJob, selectAllClaims,
    // shared
    upsertSharedRow, selectSharedRow, selectSharedRowsByKind, selectAllSharedRows, deleteSharedRow,
    countSharedByKindRow,
    // team
    selectTeamOfAvatar, selectTeamIdByWorldName, insertTeamRow, insertTeamMemberRow, selectTeamById,
    selectTeamByIdInWorld, selectTeamByWorldName, deleteTeamMemberRow, selectTeamMembers,
    selectTeamMemberSeat, updateTeamMemberRole, deleteTeamChestsOfTeam, deleteTeamRow,
    selectTeamsByWorld, countTeamChestsRow, selectTeamChestDup, insertTeamChestRow, selectTeamChests,
    // 片段 / 契约
    attemptGuard, LEASE_OWNER_GUARD, STATE_GUARD, queryJobRows, findJobs, countJobsByState,
};
