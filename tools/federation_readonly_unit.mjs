/**
 * federation 只读回归：
 * - 缺库时四个查询返回空结果，且不创建目录/库/schema
 * - 有库时查询可用，且不改变主库内容/文件列表
 * - readOnly 句柄拒绝写
 * - 查询结束后句柄已关闭（Windows 下可 rename）
 * - readOnly + sourcePeerId 不产生审计事件
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    globalDbPathOf, globalDirOf, closeGlobalDb, openGlobalDb, readVia,
    setRelation, countEvents,
} from '../src/mindcraft/global_store.js';
import {
    allowPeer, issueVisitGrant, listAllowedPeers, previewVisitGrants, listKnownPeers, exportRelationDelta,
} from '../src/mindcraft/federation.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

const ROOT = mkdtempSync(join(tmpdir(), 'mc-fed-readonly-'));
const BOTS = join(ROOT, 'bots');
const previousRoot = process.env.MC_BOTS_ROOT;
process.env.MC_BOTS_ROOT = BOTS;

const dbPath = globalDbPathOf();
const dirPath = globalDirOf();
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const fileNames = () => existsSync(dirPath) ? readdirSync(dirPath).sort() : [];

try {
    // ── 1. 缺库：readOnly 查询必须为空且绝不创建文件 ─────────────────────
    const emptyAllowed = listAllowedPeers({ readOnly: true });
    const emptyGrants = previewVisitGrants({ readOnly: true, limit: 10 });
    const emptyPeers = listKnownPeers({ readOnly: true, limit: 10 });
    const emptyRelations = exportRelationDelta({
        readOnly: true, since: 0, limit: 10, sourcePeerId: 'must-not-audit',
    });

    check('missing DB: listAllowedPeers returns empty', Array.isArray(emptyAllowed) && emptyAllowed.length === 0);
    check('missing DB: previewVisitGrants returns empty', Array.isArray(emptyGrants) && emptyGrants.length === 0);
    check('missing DB: listKnownPeers returns empty', Array.isArray(emptyPeers) && emptyPeers.length === 0);
    check('missing DB: exportRelationDelta returns empty page', emptyRelations.ok === true
        && emptyRelations.cursor === 0 && emptyRelations.rows.length === 0 && emptyRelations.limit === 10);
    check('missing DB: no database/directory created', !existsSync(dbPath) && !existsSync(dirPath));

    // 旧的非 readOnly 行为仍然保留：首次查询会创建库/schema。
    const legacyEmpty = previewVisitGrants();
    check('non-readOnly keeps legacy create-on-open behavior', Array.isArray(legacyEmpty)
        && legacyEmpty.length === 0 && existsSync(dbPath));

    // ── 2. 准备真实数据 ───────────────────────────────────────────────────
    const db = openGlobalDb().db;
    db.prepare('INSERT OR REPLACE INTO peer_allowlist(peer_id, added_at, note) VALUES(?,?,?)')
        .run('peer-a', 10, 'allowed');
    db.prepare(`INSERT OR REPLACE INTO visit_grants
        (grant_id, host_id, guest_id, token_sha256, issued_at, expires_at, max_uses, used_count, used_at, revoked_at, note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run('grant-1', 'host-a', 'peer-a', '0'.repeat(64), 10, 999999, 1, 0, null, null, 'note');
    db.prepare(`INSERT OR REPLACE INTO known_peers
        (peer_id, pubkey, last_addr, first_seen, last_seen, card_seq, card_json)
        VALUES(?,?,?,?,?,?,?)`)
        .run('peer-a', 'PUBLIC-KEY', '127.0.0.1', 10, 20, 2, '{}');
    setRelation('a', 'b', { affinity: 5, tags: ['friend'], at: 20 });
    closeGlobalDb();

    const beforeHash = sha256(dbPath);
    const beforeFiles = fileNames();
    const beforeAudit = countEvents({ kind: 'federation.relations', readOnly: true });
    closeGlobalDb();

    // ── 3. 有库：四个查询可用，且不改变库/文件列表 ───────────────────────
    const allowed = listAllowedPeers({ readOnly: true });
    const grants = previewVisitGrants({ readOnly: true, limit: 10 });
    const peers = listKnownPeers({ readOnly: true, limit: 10 });
    const relations = exportRelationDelta({
        readOnly: true, since: 0, limit: 10, sourcePeerId: 'must-not-audit',
    });

    check('existing DB: listAllowedPeers returns row', allowed.length === 1 && allowed[0].peerId === 'peer-a');
    check('existing DB: previewVisitGrants returns row', grants.length === 1 && grants[0].grantId === 'grant-1');
    check('existing DB: listKnownPeers returns row without pubkey', peers.length === 1
        && peers[0].peerId === 'peer-a' && !Object.hasOwn(peers[0], 'pubkey'));
    check('existing DB: exportRelationDelta returns row', relations.ok === true
        && relations.rows.length === 1 && relations.rows[0].from === 'a');

    check('readOnly query does not change DB hash', sha256(dbPath) === beforeHash);
    const afterFiles = fileNames();
    // WAL 模式下的只读连接可能创建 -wal/-shm（SQLite 需要读取未 checkpoint 的页）；
    // 这不是新建数据库，也不能擅自删除（可能被正在写的进程使用）。
    // 这里验主库内容不变、没有第三方文件、且句柄关闭后主库可 rename。
    const unexpected = afterFiles.filter((f) => f !== 'mind.sqlite' && f !== 'mind.sqlite-wal' && f !== 'mind.sqlite-shm');
    check('readOnly query does not create unexpected files', unexpected.length === 0,
        JSON.stringify({ beforeFiles, afterFiles }));

    const auditAfter = countEvents({ kind: 'federation.relations', readOnly: true });
    closeGlobalDb();
    check('readOnly + sourcePeerId does not append audit event', auditAfter === beforeAudit,
        `before=${beforeAudit}, after=${auditAfter}`);

    const legacyAuditBefore = countEvents({ kind: 'federation.relations', readOnly: true });
    const legacyRelationOut = exportRelationDelta({ since: 0, sourcePeerId: 'legacy-audit' });
    const legacyAuditAfter = countEvents({ kind: 'federation.relations', readOnly: true });
    closeGlobalDb();
    check('non-readOnly export keeps legacy audit behavior', legacyRelationOut.ok === true
        && legacyAuditAfter === legacyAuditBefore + 1,
    `before=${legacyAuditBefore}, after=${legacyAuditAfter}`);

    // ── 4. 真正只读句柄拒绝写，并且查询后句柄已关闭 ─────────────────────
    let writeBlocked = false;
    try {
        readVia({ readOnly: true }, (roDb) => roDb.prepare(
            'INSERT OR REPLACE INTO peer_allowlist(peer_id, added_at, note) VALUES(?,?,?)',
        ).run('should-not-write', 1, null));
    } catch {
        writeBlocked = true;
    }
    check('readOnly handle rejects writes', writeBlocked);

    let canRename = false;
    try {
        const moved = `${dbPath}.moved`;
        renameSync(dbPath, moved);
        renameSync(moved, dbPath);
        canRename = true;
    } catch { /* handle still open or OS lock */ }
    check('readOnly handles are closed after query', canRename);
} finally {
    closeGlobalDb();
    process.env.MC_BOTS_ROOT = previousRoot;
    try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows best effort */ }
}

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);