/** terrain3d 的持久化适配：连接缓存、schema、SQL 原语与低层行读写。 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';

export const Y_MIN = -64;
export const Y_MAX = 320;

/** 一列 (x,z) 的整数键；与旧 terrain3d 完全一致。 */
export function colKey(x, z) {
    return (x + 33554432) * 67108864 + (z + 33554432);
}

export function decodeColKey(k) {
    const zi = k % 67108864;
    const xi = (k - zi) / 67108864;
    return { x: xi - 33554432, z: zi - 33554432 };
}

/** 打开（必要时创建）3D 库；schema/PRAGMA 必须与旧实现逐项一致。 */
export function openDb3d(baseDir) {
    try { mkdirSync(baseDir, { recursive: true }); } catch { /* 让 open 如实报错 */ }
    const db = new DatabaseSync(`${baseDir}/terrain3d.db`);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 3000;

        CREATE TABLE IF NOT EXISTS surf (
            x INTEGER NOT NULL,
            z INTEGER NOT NULL,
            y INTEGER NOT NULL,
            t INTEGER NOT NULL,
            PRIMARY KEY (x, z, y)
        ) WITHOUT ROWID;

        CREATE INDEX IF NOT EXISTS idx_surf_xz ON surf(x, z);
        CREATE INDEX IF NOT EXISTS idx_surf_y ON surf(y);

        CREATE TABLE IF NOT EXISTS fail (
            x INTEGER NOT NULL,
            z INTEGER NOT NULL,
            y INTEGER NOT NULL,
            hits INTEGER NOT NULL DEFAULT 1,
            last_at INTEGER NOT NULL,
            PRIMARY KEY (x, z, y)
        ) WITHOUT ROWID;

        CREATE INDEX IF NOT EXISTS idx_fail_last_at ON fail(last_at);

        CREATE TABLE IF NOT EXISTS chunk_index (
            cx INTEGER NOT NULL,
            cz INTEGER NOT NULL,
            x0 INTEGER NOT NULL,
            z0 INTEGER NOT NULL,
            x1 INTEGER NOT NULL,
            z1 INTEGER NOT NULL,
            cells INTEGER NOT NULL,
            scanned_at INTEGER NOT NULL,
            PRIMARY KEY (cx, cz)
        ) WITHOUT ROWID;
    `);
    return db;
}

const STMTS = new WeakMap();
const DB_CACHE = new Map();

/** 按库目录复用连接。 */
export function dbFor(baseDir) {
    const key = String(baseDir);
    const hit = DB_CACHE.get(key);
    if (hit) return hit;
    const db = openDb3d(baseDir);
    DB_CACHE.set(key, db);
    return db;
}

/** 关闭指定目录的连接；幂等。 */
export function closeDb3d(baseDir) {
    const key = String(baseDir);
    const db = DB_CACHE.get(key);
    if (!db) return;
    DB_CACHE.delete(key);
    try { db.close(); } catch { /* 已关就算了 */ }
}

/** 语句缓存；逻辑层只通过下列语义化 wrapper 使用 SQL。 */
export function statements(db) {
    let s = STMTS.get(db);
    if (s) return s;
    s = {
        ins: db.prepare('INSERT OR REPLACE INTO surf (x, z, y, t) VALUES (?, ?, ?, ?)'),
        delCol: db.prepare('DELETE FROM surf WHERE x = ? AND z = ?'),
        delColRange: db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y BETWEEN ? AND ?'),
        delPoint: db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y = ?'),
        delFromPoint: db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y >= ?'),
        delChunkSurf: db.prepare('DELETE FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ?'),
        delChunkIndex: db.prepare('DELETE FROM chunk_index WHERE cx = ? AND cz = ?'),
        regChunk: db.prepare(`INSERT OR REPLACE INTO chunk_index
            (cx, cz, x0, z0, x1, z1, cells, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
        col: db.prepare('SELECT y, t FROM surf WHERE x = ? AND z = ? ORDER BY y DESC'),
        box: db.prepare('SELECT x, z, y, t FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?'),
        at: db.prepare('SELECT 1 AS hit FROM surf WHERE x = ? AND z = ? AND y = ?'),
        cnt: db.prepare('SELECT COUNT(*) AS n FROM surf'),
        chunks: db.prepare('SELECT COUNT(*) AS n FROM chunk_index'),
        failIns: db.prepare(`INSERT INTO fail (x, z, y, hits, last_at) VALUES (?, ?, ?, 1, ?)
            ON CONFLICT(x, z, y) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at`),
        failLive: db.prepare('SELECT x, z, y, hits, last_at FROM fail WHERE last_at >= ?'),
        failPrune: db.prepare('DELETE FROM fail WHERE last_at < ?'),
        failClear: db.prepare('DELETE FROM fail WHERE x = ? AND z = ? AND y = ?'),
        failBox: db.prepare(`SELECT x, z, y, hits FROM fail
            WHERE last_at >= ? AND x BETWEEN ? AND ? AND z BETWEEN ? AND ?
            ORDER BY last_at DESC, hits DESC LIMIT ?`),
        failCount: db.prepare('SELECT COUNT(*) AS n FROM fail'),
        failTrim: db.prepare(`DELETE FROM fail WHERE (x, z, y) NOT IN (
            SELECT x, z, y FROM fail ORDER BY last_at DESC LIMIT ?)`),
        boxExtent: db.prepare(`SELECT COUNT(*) AS n,
            MIN(x) AS x0, MAX(x) AS x1, MIN(z) AS z0, MAX(z) AS z1, MIN(y) AS y0, MAX(y) AS y1
            FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?`),
        boxKept: db.prepare(`SELECT COUNT(*) AS n FROM surf
            WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?
              AND ((x - ?) % ?) = 0 AND ((z - ?) % ?) = 0`),
        boxPage: db.prepare(`SELECT x, z, y, t FROM surf
            WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?
            ORDER BY x, z, y`),
    };
    STMTS.set(db, s);
    return s;
}

export function begin(db) { db.exec('BEGIN'); }
export function commit(db) { db.exec('COMMIT'); }
export function rollback(db) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } }

export function insertSurface(db, x, z, y, t) { return statements(db).ins.run(x, z, y, t); }
export function deleteSurfaceRange(db, x, z, y0, y1) { return statements(db).delColRange.run(x, z, y0, y1); }
export function deleteSurfaceColumn(db, x, z) { return statements(db).delCol.run(x, z); }
export function deleteSurfacePoint(db, x, z, y) { return statements(db).delPoint.run(x, z, y); }
export function deleteSurfaceFrom(db, x, z, y) { return statements(db).delFromPoint.run(x, z, y); }
export function deleteChunkSurface(db, x0, x1, z0, z1) { return statements(db).delChunkSurf.run(x0, x1, z0, z1); }
export function deleteChunkIndex(db, cx, cz) { return statements(db).delChunkIndex.run(cx, cz); }
export function registerChunk(db, cx, cz, x0, z0, x1, z1, cells, scannedAt) {
    return statements(db).regChunk.run(cx, cz, x0, z0, x1, z1, cells, scannedAt);
}

export function readColumn(db, x, z) { return statements(db).col.all(x, z); }
export function readBox(db, x0, x1, z0, z1, yMin, yMax) {
    return statements(db).box.all(x0, x1, z0, z1, yMin, yMax);
}
export function hasSurfaceRow(db, x, z, y) { return !!statements(db).at.get(x, z, y); }
export function readSurfCount(db) { return Number(statements(db).cnt.get()?.n ?? 0); }
export function readChunkCount(db) { return Number(statements(db).chunks.get()?.n ?? 0); }
export function readExtent(db, b) {
    return statements(db).boxExtent.get(b.xMin, b.xMax, b.zMin, b.zMax, b.yMin, b.yMax);
}
export function readKeptCount(db, b, x0, lod, z0) {
    return statements(db).boxKept.get(b.xMin, b.xMax, b.zMin, b.zMax, b.yMin, b.yMax, x0, lod, z0, lod);
}
export function readPage(db, xs, xe, z0, z1, y0, y1) {
    return statements(db).boxPage.all(xs, xe, z0, z1, y0, y1);
}

export function upsertFail(db, x, z, y, now) { return statements(db).failIns.run(x, z, y, now); }
export function readLiveFails(db, cutoff) { return statements(db).failLive.all(cutoff); }
export function readFailBox(db, cutoff, x0, x1, z0, z1, limit) {
    return statements(db).failBox.all(cutoff, x0, x1, z0, z1, limit);
}
export function deleteFail(db, x, z, y) { return statements(db).failClear.run(x, z, y); }
export function deleteExpiredFails(db, cutoff) { return statements(db).failPrune.run(cutoff); }
export function countFails(db) { return Number(statements(db).failCount.get()?.n ?? 0); }
export function trimFails(db, maxRows) { return statements(db).failTrim.run(maxRows); }