/**
 * 任务板「行为等价 + 热路径耗时」探针（P2 dao 收口用，**不是单测**）。
 *
 * 为什么需要它：P2 把 SQL 从 `agent/library/board_store.js` 搬进 `dao/board.js`。
 * 搬动只允许改「语句写在哪」，不允许改行为 —— 而"行为"不能只靠若干条单测抽样断言，
 * 得对**同一份夹具**跑同一套剧本，把库里的最终状态逐字比一遍：
 *   ① 全部表的行（jobs / claims / shared / team / team_member / team_chest /
 *      inventory_* / container_cache / inventory_audit）；
 *   ② `PRAGMA user_version`（结构版本）；
 *   ③ 每张单的租约字段（`lease_owner` / `lease_until`，它们是热路径的产物）；
 *   ④ 剧本里每一步的返回值（做完 id/时间归一化）—— 只看库会漏掉"返回值变了"的静默回归。
 *
 * 用法（迁移前后各跑一次，**同一台机器、同一个 Node**，否则耗时不可比）：
 *
 *   # 迁移后（现役实现）
 *   node tools/board_dao_parity.mjs
 *
 *   # 迁移前（基线）：把本单提交前的 board_store.js 拷出来当模块喂给它
 *   git show <commit>:src/agent/library/board_store.js > /tmp/base/board_store.mjs
 *   node tools/board_dao_parity.mjs --module <abs path to that file>
 *
 * 输出两段：
 *   · `FINGERPRINT <sha256>` —— 指纹，两次跑必须**逐字相同**；
 *   · `PERF` 表 —— 认领扫描 / 认领物品 / 租约续期 三条热路径的 µs/次（中位数）。
 *
 * ★ 本脚本用**裸 SQL** 读指纹，故意不经过 dao：验证者不能依赖被验证者。
 * ★ 夹具里所有时间都是假时钟（`T0`），没有 `Date.now()`；job/team id 归一化后
 *   写入指纹，所以两次跑、两次实现之间可直接对比。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const argOf = (name, dflt = null) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const MODULE = argOf('--module', join(process.cwd(), 'src/agent/library/board_store.js'));
const ONLY_PERF = argv.includes('--only-perf');
const T0 = 1_700_000_000_000;

/** 假时钟：整份剧本只在这里取时间，保证两次跑逐字相同。 */
let clock = T0;
const tick = (ms = 1) => { clock += ms; return clock; };

const S = await import(pathToFileURL(MODULE).href);

/* ───────────────────────────────────────────────────────────────────────────
 * SQL 文本追踪（`--sql-trace`）：**证明"只搬位置、不改文本"**
 *
 * 做法：在跑剧本**之前**把 `node:sqlite` 的 `prepare`/`exec` 打上桩，记录**实际执行**的
 * 每条 SQL（空白归一化后排序）。迁移前后两次跑的集合必须**逐条相同** —— 这比
 * "人眼比 90 处 SQL 文本"可靠得多，也覆盖了拼出来的动态片段（`AND json_extract(...)`）。
 * ─────────────────────────────────────────────────────────────────────────── */
const SQL_TRACE = argv.includes('--sql-trace');
const sqlSeen = [];
if (SQL_TRACE) {
    const { DatabaseSync } = await import('node:sqlite');
    const origPrepare = DatabaseSync.prototype.prepare;
    const origExec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
        sqlSeen.push(`prepare|${String(sql)}`);
        return origPrepare.call(this, sql, ...rest);
    };
    DatabaseSync.prototype.exec = function (sql, ...rest) {
        sqlSeen.push(`exec|${String(sql)}`);
        return origExec.call(this, sql, ...rest);
    };
}

/**
 * id → `@j1/@j2…` 的别名表（第一次出现即分配）。
 * 为什么必须归一化：`addJob` 的 id 带**进程级随机段**，team 用 `randomUUID()`，
 * 不归一化的话两次跑的指纹必然不同，指纹就失去了"比行为"的意义。
 */
const aliases = new Map();
const alias = (id) => {
    if (id == null) return null;
    const k = String(id);
    if (!aliases.has(k)) aliases.set(k, `@j${aliases.size + 1}`);
    return aliases.get(k);
};

/** 递归归一化返回值里的 id / 时间，便于把"返回值"也纳入指纹。 */
const normalize = (v) => {
    if (v == null) return v;
    if (Array.isArray(v)) return v.map(normalize);
    if (typeof v === 'object') {
        const out = {};
        for (const k of Object.keys(v).sort()) {
            if (k === 'id' || k === 'parentId' || k === 'team_id' || k === 'teamId') out[k] = normalize(v[k]);
            else if (k === 'createdAt' || k === 'updatedAt' || k === 'at' || k === 'dueAt') out[k] = v[k] == null ? null : Number(v[k]) - T0;
            else out[k] = normalize(v[k]);
        }
        return out;
    }
    if (typeof v === 'string' && aliases.has(v)) return aliases.get(v);
    return v;
};

const trace = [];
const step = (name, fn) => {
    let out;
    try {
        out = fn();
        trace.push({ name, ok: true, out: normalize(out) });
        return out;
    } catch (e) {
        trace.push({ name, ok: false, err: String(e?.message ?? e) });
        return null;
    }
};

const sha = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

/** 库快照：全部表 + 结构版本；id 归一化，租约字段原样（它们就是热路径的产出）。 */
function dbSnapshot(db) {
    const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((r) => String(r.name));
    const snap = { userVersion: Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0), tables: {} };
    for (const t of tables) {
        // 指纹脚本故意用裸 SQL + ORDER BY 全列，避免依赖任何 dao/logic 的排序口径
        const rows = db.prepare(`SELECT * FROM ${t}`).all();
        snap.tables[t] = rows.map((row) => {
            const o = {};
            for (const [k, v] of Object.entries(row)) {
                if (k === 'id' || k === 'parentId' || k === 'team_id') o[k] = alias(v);
                else o[k] = v;
            }
            return o;
        }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    return snap;
}

// ───────────────────────────────────────────────────────────────────────────
// 夹具：一份"把 board 域每条路径都走一遍"的剧本
// ───────────────────────────────────────────────────────────────────────────
const DIR = mkdtempSync(join(tmpdir(), 'p2dao-parity-'));

/** ① 建库 + 结构（schema 类：SCHEMA / PRAGMA / user_version） */
const opened = S.openBoard(join(DIR, 'main'));
const db = opened.db;
trace.push({ name: 'openBoard', rebuilt: opened.rebuilt, migration: opened.migration, readOnly: opened.readOnly });

/** ② 加单（write 类：INSERT jobs） */
const personal = step('addJob.personal', () => S.addJob(db, {
    skill: 'mine', title: '个人单', priority: 7, assignee: 'alpha',
    args: { block: 'stone', count: 8 }, why: 'P2 指纹用',
}, { now: tick() }));
const shared = step('addJob.shared', () => S.addJob(db, {
    skill: 'collect', title: '共享单', priority: 3, args: { item: 'oak_log', count: 4 },
}, { now: tick() }));
const craft = step('addJob.craft', () => S.addJob(db, {
    skill: 'craft', title: '合成单', priority: 5, args: { item: 'oak_planks', count: 3 },
}, { now: tick() }));

/** ③ 读（read 类：SELECT * WHERE id / listJobs / countOpenJobs / countJobs） */
step('getJob', () => S.getJob(db, personal.id));
step('listJobs.all', () => S.listJobs(db, {}));
step('listJobs.openOnly', () => S.listJobs(db, { openOnly: true, limit: 2 }));
step('listJobs.claimableFor', () => S.listJobs(db, { claimableFor: 'beta' }));
step('countOpenJobs', () => S.countOpenJobs(db));
step('countJobs.all', () => S.countJobs(db));
step('countJobs.state', () => S.countJobs(db, 'ready'));

/** ④ 认领 / 心跳 / 收尾（write 类 + 热路径：候选扫描、原子 UPDATE） */
const claimed = step('claimFor.alpha', () => S.claimFor(db, 'alpha', { now: tick(10) }));
step('claimFor.beta', () => S.claimFor(db, 'beta', { now: tick(10) }));
step('heartbeat.ok', () => S.heartbeat(db, personal.id, 'alpha', { now: tick(1000), progress: { count: 3, want: 8 } }));
step('heartbeat.leaseLost', () => S.heartbeat(db, personal.id, 'beta', { now: tick(10) }));
step('finish.partial', () => S.finish(db, personal.id, {
    ok: true, code: 'OK', progress: { count: 5, want: 8 }, data: { produced: 5 },
}, { bot: 'alpha', now: tick(10) }));
step('finish.done', () => S.finish(db, personal.id, {
    ok: true, code: 'OK', progress: { count: 9, want: 8 },
}, { bot: 'alpha', now: tick(10) }));
step('finish.noTarget', () => S.finish(db, 'nope', {}, { now: tick() }));

/** ⑤ craft 产出账（write 类：checkpoint 写 + 收敛） */
step('craft.claim', () => S.claimFor(db, 'beta', { now: tick(10) }));
const craftClaimedId = trace[trace.length - 1]?.out?.id ?? null;
step('craft.finish1', () => S.finish(db, craft.id, {
    ok: true, code: 'OK', progress: { count: 1, want: 3 }, data: { produced: 1 },
}, { bot: 'beta', now: tick(10) }));
step('craft.finish2', () => S.finish(db, craft.id, {
    ok: false, code: 'TIMEOUT', message: '超时', data: { producedTotal: 2 },
}, { bot: 'beta', now: tick(10) }));

/** ⑥ 状态机 / patch / 过期回收（write 类：setState / updateJob / expireLeases） */
step('setState.pause', () => S.setState(db, shared.id, 'paused', { now: tick() }));
step('setState.illegal', () => S.setState(db, shared.id, 'claimed', { now: tick() }));
step('updateJob.patch', () => S.updateJob(db, shared.id, {
    title: '改过的共享单', priority: 9, progress: { count: 2, want: 4 }, checkpoint: { note: 'p2' },
    lease: { owner: 'beta', until: clock + 5000 },
}, { now: tick() }));
step('updateJob.clearLease', () => S.updateJob(db, shared.id, { lease: null }, { now: tick() }));
step('claimFor.gamma', () => S.claimFor(db, 'gamma', { now: tick(10) }));
step('expireLeases', () => S.expireLeases(db, clock + 10 * 60 * 1000));

/** ⑦ 预约（write 类 + 热路径：reserve / renewClaims / release / expireClaims） */
step('reserve.block', () => S.reserve(db, shared.id, 'alpha', ['block:1,2,3', 'area:0,64,0:16'], { now: tick(), ttlMs: 30_000 }));
step('reserve.conflict', () => S.reserve(db, craft.id, 'beta', ['block:1,2,3'], { now: tick() }));
step('reserve.item', () => S.reserve(db, craft.id, 'beta', ['item:oak_log'], { now: tick() }));
step('renewClaims.none', () => S.renewClaims(db, 'missing-job', { owner: 'alpha', now: tick(), ttlMs: 30_000 }));
step('listClaims.all', () => S.listClaims(db));
step('listClaims.byJob', () => S.listClaims(db, shared.id));
step('release.one', () => S.release(db, shared.id, 'alpha', ['block:1,2,3'], { now: tick() }));
step('expireClaims', () => S.expireClaims(db, clock + 10 * 60 * 1000));
step('release.rest', () => S.release(db, shared.id, 'alpha', null, { now: tick() }));

/** ⑧ 父子单 / 收敛 / 幽灵父单 / 依赖已死（read 类为主，含若干 write） */
const parent = step('splitByCount', () => S.splitByCount(db, {
    title: '拆单父', skill: 'mine', args: { block: 'dirt' }, total: 4, parts: 2, priority: 4,
}, { now: tick() }));
const childIds = (trace[trace.length - 1]?.out?.children ?? []).map((c) => c.id);
step('rollupParent.partial', () => S.rollupParent(db, parent?.parent?.id, { now: tick() }));
for (const cid of childIds) {
    // ★ 步骤名里只能用**别名**：真 id 带进程级随机段，写进名字会让指纹每次都变
    step(`child.done.${alias(cid)}`, () => {
        S.claimFor(db, 'alpha', { now: tick(10) });
        return S.finish(db, cid, { ok: true, code: 'OK', progress: { count: 1, want: 1 } }, { bot: 'alpha', now: tick(10) });
    });
}
step('rollupParent.allDone', () => S.rollupParent(db, parent?.parent?.id, { now: tick() }));
step('convergeOrphanParents', () => S.convergeOrphanParents(db, { now: tick(), limit: 50 }));
step('blockOrphanParents', () => S.blockOrphanParents(db, { now: clock + 10 * 60 * 1000, idleMs: 1000, limit: 50 }));
step('reopenOrphanBlocked', () => S.reopenOrphanBlocked(db, { now: tick(), limit: 50 }));
step('reopenBlockedWithSatisfiedDeps', () => S.reopenBlockedWithSatisfiedDeps(db, null, { now: tick() }));
step('sweepDeadDepJobs', () => S.sweepDeadDepJobs(db, { now: tick(), limit: 50 }));
step('depDead', () => S.depDead(db, { dependsOn: [personal.id] }));
step('markDepDeadBlocked', () => S.markDepDeadBlocked(db, shared.id, { now: tick() }));

/** ⑨ 共享数据（write 类：shared upsert / 读 / 列 / 删 / 原子合并） */
step('putShared.landmark', () => S.putShared(db, 'landmark', 'home', { x: 1, y: 64, z: 2 }, { now: tick(), owner: 'alpha' }));
step('putShared.chest', () => S.putShared(db, 'chest', '10,64,10', { pos: { x: 10, y: 64, z: 10 }, items: { oak_log: 5 } }, { now: tick(), owner: 'beta' }));
step('getShared', () => S.getShared(db, 'landmark', 'home'));
step('listShared.all', () => S.listShared(db));
step('listShared.kind', () => S.listShared(db, 'chest'));
step('mergeSharedChest.add', () => S.mergeSharedChest(db, '10,64,10', { oak_log: 3, stone: 2 }, 'gamma', { now: tick() }));
step('mergeSharedChest.take', () => S.mergeSharedChest(db, '10,64,10', { stone: -9 }, 'gamma', { now: tick() }));
step('findItemInSharedChests', () => S.findItemInSharedChests(db, 'oak_log'));
step('delShared', () => S.delShared(db, 'landmark', 'home'));
step('migrateLocalToBoard', () => S.migrateLocalToBoard(db, { name: 'alpha' }, {
    readStore: (_bot, ns) => ({ sites: [{ name: 'base', x: 3, y: 64, z: 4 }], storage: { x: 5, y: 64, z: 6 }, dangers: [{ x: 7, z: 8, r: 3 }], chests: [{ x: 9, y: 64, z: 9, contents: { dirt: 2 } }] })[ns] ?? null,
}, { now: tick() }));

/** ⑩ 队伍（write 类：team / team_member / team_chest） */
const team = step('createTeam', () => S.createTeam(db, { worldId: 'w1', name: '打铁队', avatar: 'alpha', now: tick() }));
step('createTeam.clash', () => S.createTeam(db, { worldId: 'w1', name: '打铁队', avatar: 'beta', now: tick() }));
step('joinTeam', () => S.joinTeam(db, { worldId: 'w1', teamId: team?.team?.id ?? null, avatar: 'beta', now: tick() }));
step('teamOfAvatar', () => S.teamOfAvatar(db, 'beta'));
step('listTeams', () => S.listTeams(db, { worldId: 'w1' }));
step('addTeamChest', () => S.addTeamChest(db, { worldId: 'w1', teamId: team?.team?.id ?? null, avatar: 'alpha', x: 1, y: 2, z: 3, now: tick() }));
step('addTeamChest.dup', () => S.addTeamChest(db, { worldId: 'w1', teamId: team?.team?.id ?? null, avatar: 'alpha', x: 1, y: 2, z: 3, now: tick() }));
step('listTeamChest', () => S.listTeamChest(db, { worldId: 'w1', teamId: team?.team?.id ?? null, avatar: 'beta' }));
step('joinTeam.byName', () => S.joinTeam(db, { worldId: 'w1', name: '打铁队', avatar: 'gamma', now: tick() }));
step('listTeamChest.self', () => S.listTeamChest(db, { worldId: 'w1', avatar: 'beta' }));
step('leaveTeam.leader', () => S.leaveTeam(db, { avatar: 'alpha', now: tick() }));
step('leaveTeam.member', () => S.leaveTeam(db, { avatar: 'gamma', now: tick() }));
step('leaveTeam.last', () => S.leaveTeam(db, { avatar: 'beta', now: tick() }));
step('listTeams.empty', () => S.listTeams(db, { worldId: 'w1' }));

/** ⑫ 补充覆盖：把"收敛 / 真过期 / 带 attemptSeq / 不带 owner"这些分支也走到。
 *
 *  ★ 为什么必须补：`--sql-trace` 记录的是**实际执行**的语句。这些分支若不触发，
 *    对应 SQL 在迁移前后的文本差异就**看不见**（等于审计有洞）。
 *  ★ 为什么放在 ⑪ 之前：老库迁移要在一个**独立**的库上跑，不能受这里状态影响。
 */
const convJob = step('addJob.converge', () => S.addJob(db, {
    skill: 'mine', title: '已达标单', progress: { count: 5, want: 5 }, priority: 8,
}, { now: tick() }));
step('claim.convergeSweep', () => S.claimFor(db, 'alpha', { now: tick(10) }));      // 领单扫描里的收敛分支
const hbConv = step('addJob.hbConverge', () => S.addJob(db, {
    skill: 'mine', title: '心跳达标单', priority: 8,
}, { now: tick() }));
step('claim.hbConverge', () => S.claimFor(db, 'alpha', { now: tick(10) }));
step('updateJob.progressToWant', () => S.updateJob(db, hbConv.id, { progress: { count: 3, want: 3 } }, { now: tick() }));
step('heartbeat.converge', () => S.heartbeat(db, hbConv.id, 'alpha', { now: tick(10) }));

const shortLease = step('addJob.shortLease', () => S.addJob(db, {
    skill: 'mine', title: '短租约单', priority: 8,
}, { now: tick() }));
step('claim.shortLease', () => S.claimFor(db, 'delta', { now: tick(10), leaseMs: 50 }));
step('heartbeat.attemptSeq', () => S.heartbeat(db, shortLease.id, 'delta', { now: tick(10), attemptSeq: 1 }));
step('finish.attemptSeq', () => S.finish(db, shortLease.id, { ok: false, code: 'TIMEOUT' }, { bot: 'delta', now: tick(10), attemptSeq: 1 }));
step('setState.attemptSeq', () => S.setState(db, shortLease.id, 'paused', { now: tick(10), attemptSeq: 1 }));
step('updateJob.attemptSeq', () => S.updateJob(db, shortLease.id, { checkpoint: { n: 1 } }, { now: tick(10), attemptSeq: 1 }));
step('updateJob.state', () => S.updateJob(db, shortLease.id, { state: 'ready' }, { now: tick(10) }));
step('claim.shortLease2', () => S.claimFor(db, 'delta', { now: tick(10), leaseMs: 50 }));
step('reserve.lease', () => S.reserve(db, shortLease.id, 'delta', ['container:1,2,3'], { now: tick() }));
step('renewClaims.claimed', () => S.renewClaims(db, shortLease.id, { owner: 'delta', now: tick(10) }));
step('renewClaims.noOwner', () => S.renewClaims(db, shortLease.id, { now: tick(10) }));
step('expireLeases.real', () => S.expireLeases(db, clock + 10 * 60 * 1000));        // 真过期 → 回收 UPDATE
step('expireClaims.real', () => S.expireClaims(db, clock + 10 * 60 * 1000));
step('countJobs.done', () => S.countJobs(db, 'done'));

/** ⑪ 老库迁移（schema 类：缺列补列 + claims 重复 key 去重 + user_version 回写） */
const OLD = join(DIR, 'old');
{
    const fs = await import('node:fs');
    fs.mkdirSync(OLD, { recursive: true });
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(join(OLD, 'board.sqlite'));
    // 老的 jobs（缺 priority / notBefore / dependsOn 等后加列）+ 有重复 key 的 claims + user_version=0
    old.exec(`
        CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'personal', parentId TEXT,
            title TEXT, skill TEXT, args TEXT, why TEXT, source TEXT, assignee TEXT,
            state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER,
            createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
        CREATE TABLE claims (id TEXT NOT NULL, key TEXT NOT NULL, owner TEXT, until INTEGER, PRIMARY KEY (id, key));
        CREATE INDEX idx_claims_key ON claims(key);
        INSERT INTO jobs (id, state, createdAt, updatedAt) VALUES ('legacy1', 'ready', 1, 1);
        INSERT INTO claims (id, key, owner, until) VALUES ('legacy1', 'block:0,0,0', 'alpha', 111);
        INSERT INTO claims (id, key, owner, until) VALUES ('legacy2', 'block:0,0,0', 'beta', 222);
    `);
    old.close();
    const migrated = step('openBoard.legacy', () => S.openBoard(OLD, { quiet: true }));
    trace.push({ name: 'legacy.migration', value: migrated?.migration ?? null });
    step('legacy.getJob', () => S.getJob(migrated.db, 'legacy1'));
    step('legacy.listClaims', () => S.listClaims(migrated.db));
    migrated.db.close();
}

const snap = dbSnapshot(db);
db.close();

/**
 * 把 payload 里的**真 id 全换成别名**再算指纹。
 *
 * 为什么不能只按列别名化：真 id 还会**漏在字符串里** —— `source: "strat:j_…"`（拆单时把父单 id
 * 拼进了 source）、以及返回对象里的 `id` 字段。两种跑法各带一份随机盐，不替换就永远对不上。
 */
/** 临时目录路径也要归一化（每次 mkdtemp 都不同；`dir`/`path`/`backup` 会进返回值）。 */
const scrubPaths = (v) => {
    if (typeof v === 'string') return v.split(OLD).join('@old').split(DIR).join('@dir');
    if (Array.isArray(v)) return v.map(scrubPaths);
    if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) o[k] = scrubPaths(v[k]);
        return o;
    }
    return v;
};

const scrub = (payload) => {
    let s = JSON.stringify(scrubPaths(payload));
    for (const [real, al] of [...aliases.entries()].sort((a, b) => b[0].length - a[0].length)) {
        s = s.split(real).join(al);
    }
    // team 用 randomUUID()，而且"最后一人离队即解散"会把 team 行删掉 —— 快照里可能已经没有它，
    // 于是它不会进 aliases。这里按**首次出现顺序**单独归一化 UUID。
    const uuids = new Map();
    s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (m) => {
        if (!uuids.has(m)) uuids.set(m, `@uuid${uuids.size + 1}`);
        return uuids.get(m);
    });
    return s;
};

const payload = scrub({ snap, trace });
const traceHash = sha(scrub(trace));
const fingerprint = sha(payload);

console.log(`模块 ${MODULE}`);
console.log(`场景 ${trace.length} 步（含老库迁移）`);
const failed = trace.filter((t) => t.ok === false);
if (failed.length) {
    console.log(`⚠ 剧本里有 ${failed.length} 步抛错（跟基线对比时它们也必须一致）：`);
    for (const f of failed) console.log(`   · ${f.name} → ${f.err}`);
}
if (SQL_TRACE) {
    const norm = sqlSeen.map((x) => x.replace(/\s+/g, ' ').trim()).sort();
    const uniq = [...new Set(norm)];
    console.log(`SQLCOUNT ${norm.length} distinct ${uniq.length}`);
    console.log(`SQLHASH ${sha(uniq.join('\n'))}`);
    if (argOf('--sql-out', null)) writeFileSync(argOf('--sql-out', null), uniq.join('\n'));
}
console.log(`FINGERPRINT ${ONLY_PERF ? '(skipped)' : fingerprint}`);
console.log(`TRACE ${traceHash}`);

// ───────────────────────────────────────────────────────────────────────────
// 热路径耗时（同一夹具；三条：认领扫描 / 认领物品 / 租约续期）
// ───────────────────────────────────────────────────────────────────────────
/** 中位数（避免单次抖动）。 */
const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
};

/** 跑 `fn` 的 µs/次：先热身，再取 R 轮中位数。 */
function bench(label, fn, rounds = 9, perRound = 200) {
    for (let i = 0; i < 50; i++) fn(i);
    const samples = [];
    for (let r = 0; r < rounds; r++) {
        const t = process.hrtime.bigint();
        for (let i = 0; i < perRound; i++) fn(i);
        samples.push(Number(process.hrtime.bigint() - t) / 1000 / perRound);
    }
    return { label, usPerOp: Number(median(samples).toFixed(2)), samples };
}

const PERF_DIR = mkdtempSync(join(tmpdir(), 'p2dao-perf-'));
const perfDb = S.openBoard(join(PERF_DIR, 'perf')).db;
const PNOW = T0 + 1_000_000;
// 夹具：600 张 ready 单（一部分不能领：缺物品/等前置），模拟真实积压
const perfJobs = [];
for (let i = 0; i < 600; i++) {
    perfJobs.push(S.addJob(perfDb, {
        skill: i % 7 === 0 ? 'craft' : 'mine',
        title: `perf-${i}`,
        priority: (i % 9) + 1,
        requires: i % 5 === 0 ? { items: ['iron_pickaxe'] } : null,
    }, { now: T0 + i }));
}
const benchJobs = perfJobs.slice(0, 40);
// 租约续期用的池子：先把 40 张单真正领到 `hb` 名下（租约 1 小时，够跑完 bench）
const hbPool = [];
for (let guard = 0; guard < 200 && hbPool.length < 40; guard++) {
    const got = S.claimFor(perfDb, 'hb', { now: PNOW, leaseMs: 3_600_000, items: [] });
    if (got) hbPool.push(got);
}

const perf = [
    // ① 认领扫描：一次 claimFor 走完"候选 SELECT → 逐张过滤 → 原子 UPDATE"
    bench('claim.scan', (i) => {
        const job = S.claimFor(perfDb, `btn${i % 4}`, { now: PNOW + i, leaseMs: 30_000, items: [] });
        if (job) S.release(perfDb, job.id, `btn${i % 4}`, null, { now: PNOW + i });
    }),
    // ② 认领物品：reserve（BEGIN IMMEDIATE + 冲突查询 + upsert）+ release
    bench('claim.items', (i) => {
        const job = benchJobs[i % benchJobs.length];
        S.reserve(perfDb, job.id, `btn${i % 4}`, ['block:1,64,1', 'block:2,64,2'], { now: PNOW + i, ttlMs: 30_000 });
        S.release(perfDb, job.id, `btn${i % 4}`, null, { now: PNOW + i });
    }),
    // ③ 租约续期：heartbeat（读单 + 条件 UPDATE + 可能的收敛）。
    //    ★ 必须**先**把这一批单领到手里：否则每轮先跑一次 claimFor，
    //      量到的是"认领+心跳"，租约续期本身的耗时被 7ms 的扫描淹掉。
    bench('lease.renew', (i) => {
        const job = hbPool[i % hbPool.length];
        return S.heartbeat(perfDb, job.id, 'hb', { now: PNOW + i, progress: { count: 1, want: 99 } });
    }),
];
perfDb.close();

console.log('PERF（µs/次，中位数；越小越好）');
for (const p of perf) console.log(`  ${p.label.padEnd(14)} ${String(p.usPerOp).padStart(9)}  (samples ${p.samples.map((s) => s.toFixed(1)).join(',')})`);
console.log(`PERFJSON ${JSON.stringify(Object.fromEntries(perf.map((p) => [p.label, p.usPerOp])))}`);

const dumpTo = argOf('--dump', null);
if (dumpTo) writeFileSync(dumpTo, payload);           // 已归一化的全部证据（便于两次跑逐字 diff）
writeFileSync(join(tmpdir(), 'p2dao-last-run.json'), JSON.stringify({ module: MODULE, fingerprint, traceHash, perf: Object.fromEntries(perf.map((p) => [p.label, p.usPerOp])) }, null, 2));
