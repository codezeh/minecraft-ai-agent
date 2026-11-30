/** 地形失败记忆：TTL、读取缓存、上限清理和周期清理接线。 */

import { dbFor, upsertFail, readLiveFails, readFailBox, deleteFail, deleteExpiredFails, countFails, trimFails } from '../../dao/terrain.js';
import { boxArgs } from './read.js';

export const FAIL_BOX_LIMIT = 3000;
export const FAIL_MAX_ROWS = 50000;
export const FAIL_READ_CACHE_MS = 3000;

const FAIL_CACHE = new Map();

export function invalidateFailCache(baseDir) {
    if (baseDir === undefined) FAIL_CACHE.clear();
    else FAIL_CACHE.delete(String(baseDir));
}

export function recordFail(baseDir, x, y, z, opts = {}) {
    const db = dbFor(baseDir);
    upsertFail(db, Math.floor(x), Math.floor(z), Math.floor(y), opts.now ?? Date.now());
    invalidateFailCache(baseDir);
}

export function readFails(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const key = String(baseDir);
    const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) ? Number(opts.cacheTtlMs) : FAIL_READ_CACHE_MS;
    const useCache = cacheTtlMs > 0 && opts.now === undefined;
    if (useCache) {
        const hit = FAIL_CACHE.get(key);
        if (hit && hit.ttlMs === ttlMs && now - hit.at <= cacheTtlMs) return hit.map;
    }
    const rows = readLiveFails(dbFor(baseDir), now - ttlMs);
    const out = new Map();
    for (const r of rows) {
        if (now - r.last_at > ttlMs) continue;
        out.set(`${r.x},${r.y},${r.z}`, r.hits);
    }
    if (useCache) FAIL_CACHE.set(key, { at: now, ttlMs, map: out });
    return out;
}

export function readFailsInBox(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 30 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const limit = Math.max(1, Math.min(Math.floor(Number(opts.limit) || FAIL_BOX_LIMIT), FAIL_BOX_LIMIT));
    const b = boxArgs(opts);
    const rows = readFailBox(dbFor(baseDir), now - ttlMs, b.xMin, b.xMax, b.zMin, b.zMax, limit);
    return rows.map((r) => ({ x: r.x, y: r.y, z: r.z, hits: r.hits || 1 }));
}

export function pruneFails(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const db = dbFor(baseDir);
    let removed = Number(deleteExpiredFails(db, now - ttlMs)?.changes ?? 0);
    const maxRows = Math.max(1, Math.floor(Number(opts.maxRows) || FAIL_MAX_ROWS));
    try {
        const total = countFails(db);
        if (total > maxRows) removed += Number(trimFails(db, maxRows)?.changes ?? 0);
    } catch { /* 兜底清理失败不影响主流程 */ }
    if (removed > 0) invalidateFailCache(baseDir);
    return removed;
}

export function startFailPruner(baseDirOrGetter, opts = {}) {
    const everyMs = Math.max(1000, Math.floor(Number(opts.everyMs) || 5 * 60 * 1000));
    const ttlMs = Math.floor(Number(opts.ttlMs) || 10 * 60 * 1000);
    const maxRows = Math.max(1, Math.floor(Number(opts.maxRows) || FAIL_MAX_ROWS));
    const tick = () => {
        try {
            const dir = typeof baseDirOrGetter === 'function' ? baseDirOrGetter() : baseDirOrGetter;
            if (!dir) return;
            const removed = pruneFails(dir, { ttlMs, maxRows });
            if (removed > 0 && !opts.quiet) console.log(`[terrain3d] 定期清理失败记忆：删除 ${removed} 行`);
        } catch (e) {
            console.warn(`[terrain3d] 定期清理失败记忆出错（已隔离）：${String(e?.message ?? e)}`);
        }
    };
    const timer = setInterval(tick, everyMs);
    try { timer.unref?.(); } catch { /* ignore */ }
    let stopped = false;
    return () => {
        if (stopped) return;
        stopped = true;
        try { clearInterval(timer); } catch { /* ignore */ }
    };
}

export function clearFail(baseDir, x, y, z) {
    deleteFail(dbFor(baseDir), Math.floor(x), Math.floor(z), Math.floor(y));
    invalidateFailCache(baseDir);
}