/** 地形只读查询、列缓存和局部 surface 变更。 */

import {
    Y_MIN, Y_MAX, dbFor, begin, commit, rollback,
    colKey, readColumn, readBox, readPage, readExtent, readKeptCount, hasSurfaceRow,
    readSurfCount, readChunkCount, insertSurface, deleteSurfaceRange,
    deleteSurfaceColumn, deleteSurfacePoint, deleteSurfaceFrom,
    deleteChunkSurface, deleteChunkIndex, registerChunk,
} from '../../dao/terrain.js';

export const SURF_GRID_MAX_ROWS = 300000;
const SURF_PAGE_ROWS = 6000;
export const COLUMN_CACHE_MS = 1500;
export const COLUMN_CACHE_MAX = 2048;

const COL_CACHE = new Map();

function colCacheKey(baseDir, x, z) {
    return `${baseDir}\u0000${x}\u0000${z}`;
}

export function invalidateColumnCache(baseDir, x, z) {
    if (!COL_CACHE.size) return;
    COL_CACHE.delete(colCacheKey(String(baseDir), Math.floor(x), Math.floor(z)));
}

export function clearColumnCache() {
    COL_CACHE.clear();
}

export function columnSurfaces(baseDir, x, z) {
    const db = dbFor(baseDir);
    return readColumn(db, Math.floor(x), Math.floor(z)).map((r) => ({ y: r.y, t: r.t }));
}

export function columnSurfacesCached(baseDir, x, z, opts = {}) {
    const fx = Math.floor(x), fz = Math.floor(z);
    const ttlMs = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : COLUMN_CACHE_MS;
    if (!(ttlMs > 0)) return columnSurfaces(baseDir, fx, fz);
    const key = colCacheKey(baseDir, fx, fz);
    const now = Date.now();
    const hit = COL_CACHE.get(key);
    if (hit && now - hit.at <= ttlMs) return hit.rows;
    const rows = columnSurfaces(baseDir, fx, fz);
    if (COL_CACHE.size >= COLUMN_CACHE_MAX) COL_CACHE.clear();
    COL_CACHE.set(key, { at: now, rows });
    return rows;
}

export function hasSurface(baseDir, x, y, z) {
    return hasSurfaceRow(dbFor(baseDir), Math.floor(x), Math.floor(z), Math.floor(y));
}
export function boxSurfaces(baseDir, x0, z0, x1, z1, yMin = Y_MIN, yMax = Y_MAX) {
    const db = dbFor(baseDir);
    return readBox(db,
        Math.floor(Math.min(x0, x1)), Math.floor(Math.max(x0, x1)),
        Math.floor(Math.min(z0, z1)), Math.floor(Math.max(z0, z1)),
        yMin, yMax);
}

export function boxArgs(opts = {}) {
    const fx = [opts.x0 ?? -30000, opts.x1 ?? 30000].map((v) => Math.floor(Number(v) || 0));
    const fz = [opts.z0 ?? -30000, opts.z1 ?? 30000].map((v) => Math.floor(Number(v) || 0));
    return {
        xMin: Math.min(fx[0], fx[1]), xMax: Math.max(fx[0], fx[1]),
        zMin: Math.min(fz[0], fz[1]), zMax: Math.max(fz[0], fz[1]),
        yMin: Math.floor(opts.yMin ?? Y_MIN), yMax: Math.floor(opts.yMax ?? Y_MAX),
    };
}

function extentOf(db, b) {
    const r = readExtent(db, b);
    const n = Number(r?.n ?? 0);
    if (!n) return { count: 0 };
    return { count: n, x0: r.x0, x1: r.x1, z0: r.z0, z1: r.z1, y0: r.y0, y1: r.y1 };
}

export function surfExtent(baseDir, opts = {}) {
    return extentOf(dbFor(baseDir), boxArgs(opts));
}

export async function surfGrid(baseDir, opts = {}) {
    const b = boxArgs(opts);
    const db = dbFor(baseDir);
    const ext = extentOf(db, b);
    if (!ext.count) return { ok: false, reason: 'no_terrain_data', count: 0 };

    const bbox = { x0: ext.x0, x1: ext.x1, z0: ext.z0, z1: ext.z1, y0: ext.y0, y1: ext.y1 };
    const spanMax = Math.max(bbox.x1 - bbox.x0, bbox.z1 - bbox.z0, bbox.y1 - bbox.y0);
    const dtype = spanMax < 32760 ? 'int16' : 'int32';
    const maxRows = Math.max(1, Math.floor(opts.maxRows ?? SURF_GRID_MAX_ROWS));
    const wantLod = Math.min(Math.max(Math.floor(Number(opts.lod)) || 1, 1), 8);
    const keptCount = (lod) => Number(readKeptCount(db, b, bbox.x0, lod, bbox.z0)?.n ?? 0);
    let lod = wantLod;
    let n;
    let exact = false;
    if (ext.count <= maxRows) {
        n = ext.count;
    } else {
        n = keptCount(lod);
        while (n > maxRows && lod < 8) {
            lod += 1;
            n = keptCount(lod);
        }
        if (n > maxRows) {
            return {
                ok: false, count: n,
                reason: `地形数据过大：${n} 个面超过单次上限 ${maxRows}（LOD 已抬到 ${lod}）。请缩小半径。`,
            };
        }
        exact = true;
    }

    const rawPos = dtype === 'int16' ? new Int16Array(n * 3) : new Int32Array(n * 3);
    const rawTypes = new Uint8Array(n);
    const bx0 = bbox.x0, by0 = bbox.y0, bz0 = bbox.z0;
    const zCols = Math.max(1, bbox.z1 - bbox.z0 + 1);
    const avgY = Math.max(1, n / (Math.max(1, bbox.x1 - bbox.x0 + 1) * zCols));
    const sliceW = Math.max(1, Math.min(1024, Math.floor(SURF_PAGE_ROWS / (avgY * zCols)) || 1));
    let i = 0;
    for (let xs = bx0; xs <= bbox.x1 && i < n; xs += sliceW) {
        const xe = Math.min(bbox.x1, xs + sliceW - 1);
        const rows = readPage(db, xs, xe, bz0, bbox.z1, by0, bbox.y1);
        for (const r of rows) {
            if ((r.x - bx0) % lod !== 0 || (r.z - bz0) % lod !== 0) continue;
            if (i >= n) break;
            rawPos[i * 3] = r.x - bx0;
            rawPos[i * 3 + 1] = r.y - by0;
            rawPos[i * 3 + 2] = r.z - bz0;
            rawTypes[i] = r.t;
            i += 1;
        }
        await new Promise((resolve) => { setImmediate(resolve); });
    }

    return {
        ok: true, bbox, origin: [bx0, by0, bz0], dtype,
        count: i, lod, lodEscalated: lod !== wantLod, sliceW,
        pos: exact ? rawPos : rawPos.subarray(0, i * 3),
        types: exact ? rawTypes : rawTypes.subarray(0, i),
    };
}
export function stats3d(baseDir) {
    const db = dbFor(baseDir);
    return { cells: readSurfCount(db), chunks: readChunkCount(db) };
}

export function saveSurfaces(baseDir, cells, opts = {}) {
    void opts;
    if (!cells || !cells.length) return { cells: 0, chunks: 0 };
    const db = dbFor(baseDir);
    const touched = new Map();
    begin(db);
    try {
        for (const c of cells) {
            insertSurface(db, c.x, c.z, c.y, c.t);
            invalidateColumnCache(baseDir, c.x, c.z);
            const k = colKey(Math.floor(c.x / 16), Math.floor(c.z / 16));
            touched.set(k, (touched.get(k) ?? 0) + 1);
        }
        for (const [k, n] of touched) {
            const { x: pcx, z: pcz } = decodeChunkKey(k);
            registerChunk(db, pcx, pcz, pcx * 16, pcz * 16, pcx * 16 + 15, pcz * 16 + 15, n, Date.now());
        }
        commit(db);
    } catch (e) {
        rollback(db);
        return { cells: 0, chunks: 0, error: e.message };
    }
    return { cells: cells.length, chunks: touched.size };
}

function decodeChunkKey(k) {
    const zi = k % 67108864;
    const xi = (k - zi) / 67108864;
    return { x: xi - 33554432, z: zi - 33554432 };
}

export function clearChunk(baseDir, cx, cz) {
    const db = dbFor(baseDir);
    deleteChunkSurface(db, cx * 16, cx * 16 + 15, cz * 16, cz * 16 + 15);
    deleteChunkIndex(db, cx, cz);
    for (let x = cx * 16; x < cx * 16 + 16; x++) {
        for (let z = cz * 16; z < cz * 16 + 16; z++) invalidateColumnCache(baseDir, x, z);
    }
}

export function forgetSurface(baseDir, x, y, z) {
    try {
        const db = dbFor(baseDir);
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        const r = deleteSurfacePoint(db, fx, fz, fy);
        invalidateColumnCache(baseDir, fx, fz);
        return Number(r?.changes ?? 0);
    } catch { return 0; }
}

export function noteDugSurface(baseDir, x, y, z, t) {
    try {
        const db = dbFor(baseDir);
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        deleteSurfaceFrom(db, fx, fz, fy);
        invalidateColumnCache(baseDir, fx, fz);
        if (Number.isFinite(t)) insertSurface(db, fx, fz, fy - 1, t);
        return true;
    } catch { return false; }
}