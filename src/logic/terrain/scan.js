/** 地形扫描：方块分类、单球扫描、增量扫描和扫描失败判据。 */

import Vec3 from 'vec3';
import { Y_MIN, Y_MAX, dbFor, begin, commit, rollback, insertSurface, deleteSurfaceRange, registerChunk } from '../../dao/terrain.js';
import { invalidateColumnCache } from './read.js';

export const T = {
    SOLID: 0, WATER: 1, LAVA: 2, BUILT: 3, LEAVES: 4, CLIMBABLE: 5, SUBMERGED: 6,
};

const AIR = new Set([
    'air', 'cave_air', 'void_air',
    'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow',
    'sugar_cane', 'bamboo', 'bamboo_sapling',
    'seagrass', 'tall_seagrass',
    'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch',
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet',
    'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'wither_rose',
    'red_mushroom', 'brown_mushroom', 'crimson_roots', 'warped_roots',
    'nether_sprouts', 'sweet_berry_bush', 'cobweb',
]);
const WATER_RE = /water|kelp|seagrass|bubble_column/;
const LAVA_RE = /lava|magma_block|^fire$|soul_fire|campfire|cactus/;
const BUILT_RE = /(_planks$|_bricks$|_glass|_wool$|_concrete|_terracotta$|_carpet$|_stairs$|_slab$|_door$|_trapdoor$|_fence|_bed$|_sign$|chest$|barrel$|furnace$|crafting_table$|bookshelf|lantern$|_button$|_lever$|cobblestone_wall|scaffolding)/;
const LEAVES_RE = /_leaves$/;
const CLIMB_RE = /(^|_)ladder$|^vine$|_vines(_plant)?$|cave_vines/;

export const SCAN_MAX_RADIUS = 32;
export const SCAN_BATCH_COLUMNS = 200;
export const SCAN_REFRESH_ROUNDS = 16;

export function colKey(x, z) {
    return (x + 33554432) * 67108864 + (z + 33554432);
}

export function decodeColKey(k) {
    const zi = k % 67108864;
    const xi = (k - zi) / 67108864;
    return { x: xi - 33554432, z: zi - 33554432 };
}

export function classifyBlock(name) {
    if (!name) return null;
    const bare = name.startsWith('minecraft:') ? name.slice(10) : name;
    if (AIR.has(bare)) return null;
    if (LAVA_RE.test(bare)) return T.LAVA;
    if (WATER_RE.test(bare)) return T.WATER;
    if (CLIMB_RE.test(bare)) return T.CLIMBABLE;
    if (LEAVES_RE.test(bare)) return T.LEAVES;
    if (BUILT_RE.test(bare)) return T.BUILT;
    return T.SOLID;
}

export const TERRAIN_SCAN_FAILED = 'TERRAIN_SCAN_FAILED';

export function scanOutcome(res) {
    const reason = (res && typeof res.error === 'string') ? res.error : '';
    if (reason.trim() !== '') return { ok: false, code: TERRAIN_SCAN_FAILED, reason };
    return { ok: true, code: null, reason: null };
}
/** 扫一列，返回本次可靠读到的观测。 */
function scanOneColumn(bot, wx, wz, yTop, yBot) {
    let prevAir = true;
    let prevLiquid = false;
    let loaded = 0, missing = 0;
    let waterTopY = null;
    const obs = [];
    let obsTop = null;
    let obsBot = null;

    for (let y = yTop; y >= yBot; y--) {
        let b;
        try { b = bot.blockAt(new Vec3(wx, y, wz), false); } catch { b = null; }
        if (!b) { missing++; break; }
        loaded++;
        if (obsTop === null) obsTop = y;
        obsBot = y;
        const name = String(b.name || '');
        const isAir = AIR.has(name);
        const isLiquid = name && (WATER_RE.test(name) || LAVA_RE.test(name));

        if (isLiquid) {
            if (waterTopY === null && WATER_RE.test(name)) waterTopY = y;
            if (!prevLiquid) {
                const t = classifyBlock(name);
                if (t !== null) obs.push({ y, t });
            }
            prevLiquid = true;
            prevAir = true;
            continue;
        }
        prevLiquid = false;
        const tb = isAir ? null : classifyBlock(name);

        if (tb === T.CLIMBABLE) {
            obs.push({ y, t: T.CLIMBABLE });
            prevAir = true;
            prevLiquid = false;
            continue;
        }
        if (!isAir && prevAir && tb !== null) {
            let storeT = tb;
            if (waterTopY !== null && y < waterTopY && (tb === T.SOLID || tb === T.BUILT)) {
                storeT = T.SUBMERGED;
            }
            obs.push({ y, t: storeT });
        }
        prevAir = isAir;
    }
    return { obs, obsTop, obsBot, loaded, missing };
}

/** 只覆盖本次真正观测到的 y 区间；loaded=0 时完全不动。 */
function writeColumn(db, baseDir, wx, wz, col) {
    if (col.loaded === 0) return 0;
    deleteSurfaceRange(db, wx, wz, col.obsBot, col.obsTop);
    for (const o of col.obs) insertSurface(db, wx, wz, o.y, o.t);
    invalidateColumnCache(baseDir, wx, wz);
    return col.obs.length;
}

function touchChunk(touched, wx, wz, n) {
    const k = colKey(Math.floor(wx / 16), Math.floor(wz / 16));
    touched.set(k, (touched.get(k) ?? 0) + n);
}

function registerChunks(db, touched, nowMs) {
    for (const [k, n] of touched) {
        const { x: pcx, z: pcz } = decodeColKey(k);
        registerChunk(db, pcx, pcz, pcx * 16, pcz * 16, pcx * 16 + 15, pcz * 16 + 15, n, nowMs);
    }
}

/** 完整球形扫描；保留旧的单事务 + 失败返回契约。 */
export function scanSphere(bot, baseDir, center, radius = SCAN_MAX_RADIUS) {
    const t0 = Date.now();
    const db = dbFor(baseDir);
    const cx = Math.floor(center.x);
    const cy = Math.floor(center.y);
    const cz = Math.floor(center.z);
    const r = Math.min(SCAN_MAX_RADIUS, Math.max(2, Math.floor(radius)));
    const boxes = discColumnBoxes(cx, cy, cz, r);
    let cells = 0, columns = 0;
    const touched = new Map();

    begin(db);
    try {
        for (let i = 0; i < boxes.length; i += 4) {
            const wx = boxes[i], wz = boxes[i + 1];
            const col = scanOneColumn(bot, wx, wz, boxes[i + 2], boxes[i + 3]);
            const found = writeColumn(db, baseDir, wx, wz, col);
            cells += found;
            if (found > 0) { columns++; touchChunk(touched, wx, wz, found); }
        }
        registerChunks(db, touched, Date.now());
        commit(db);
    } catch (e) {
        rollback(db);
        const msg = String(e?.message ?? e ?? '').trim();
        return {
            cells: 0, columns: 0, ms: Date.now() - t0, chunks: 0,
            error: msg !== '' ? msg : '扫描事务失败（底层未给出错误消息）',
        };
    }
    return { cells, columns, ms: Date.now() - t0, chunks: touched.size };
}
export function discColumnBoxes(cx, cy, cz, r) {
    const r2 = r * r;
    const stride = 4;
    const out = new Int32Array((2 * r + 1) * (2 * r + 1) * stride);
    let n = 0;
    for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
            const d2xz = dx * dx + dz * dz;
            if (d2xz > r2) continue;
            const wx = cx + dx, wz = cz + dz;
            const dyMax = Math.floor(Math.sqrt(Math.max(0, r2 - d2xz)));
            out[n] = wx;
            out[n + 1] = wz;
            out[n + 2] = Math.min(Y_MAX, cy + dyMax);
            out[n + 3] = Math.max(Y_MIN, cy - dyMax);
            n += stride;
        }
    }
    return out.subarray(0, n);
}

export async function scanSphereIncremental(bot, baseDir, center, radius = SCAN_MAX_RADIUS, state = null, opts = {}) {
    const t0 = Date.now();
    const db = dbFor(baseDir);
    const cx = Math.floor(center.x);
    const cy = Math.floor(center.y);
    const cz = Math.floor(center.z);
    const r = Math.min(SCAN_MAX_RADIUS, Math.max(2, Math.floor(radius)));
    const batchCols = Math.max(16, Math.floor(Number(opts.batchCols) || SCAN_BATCH_COLUMNS));
    const refreshRounds = Math.max(1, Math.floor(Number(opts.refreshRounds) || SCAN_REFRESH_ROUNDS));
    const forceAll = opts.forceAll === true;
    const st = (state && state.colAge instanceof Map) ? state : { colAge: new Map(), round: 0 };
    const round = Math.floor(Number(opts.round ?? st.round) || 0);
    st.round = round;
    const boxes = discColumnBoxes(cx, cy, cz, r);

    const pick = [];
    let skipped = 0;
    for (let i = 0; i < boxes.length; i += 4) {
        if (forceAll) { pick.push(i); continue; }
        const age = st.colAge.get(colKey(boxes[i], boxes[i + 1]));
        if (age === undefined || round - age >= refreshRounds) pick.push(i);
        else skipped++;
    }
    if (st.colAge.size > 8192) {
        const live = new Set();
        for (let i = 0; i < boxes.length; i += 4) live.add(colKey(boxes[i], boxes[i + 1]));
        for (const k of st.colAge.keys()) if (!live.has(k)) st.colAge.delete(k);
    }
    if (!pick.length) {
        return {
            cells: 0, columns: 0, ms: Date.now() - t0, chunks: 0,
            scannedColumns: 0, skippedColumns: skipped,
        };
    }

    let cells = 0, columns = 0, scanned = 0;
    const touched = new Map();
    let error = null;
    for (let b = 0; b < pick.length && !error; b += batchCols) {
        const end = Math.min(pick.length, b + batchCols);
        const ageUpdates = [];
        begin(db);
        try {
            for (let i = b; i < end; i++) {
                const o = pick[i];
                const wx = boxes[o], wz = boxes[o + 1];
                const col = scanOneColumn(bot, wx, wz, boxes[o + 2], boxes[o + 3]);
                const found = writeColumn(db, baseDir, wx, wz, col);
                scanned++;
                cells += found;
                if (found > 0) { columns++; touchChunk(touched, wx, wz, found); }
                ageUpdates.push([
                    colKey(wx, wz),
                    col.loaded === 0 ? Math.max(0, round - refreshRounds + 2) : round,
                ]);
            }
            registerChunks(db, touched, Date.now());
            commit(db);
        } catch (e) {
            rollback(db);
            const msg = String(e?.message ?? e ?? '').trim();
            error = msg !== '' ? msg : '扫描事务失败（底层未给出错误消息）';
            break;
        }
        for (const [k, age] of ageUpdates) st.colAge.set(k, age);
        if (end < pick.length) await new Promise((resolve) => { setImmediate(resolve); });
    }
    if (error) {
        return {
            cells: 0, columns: 0, ms: Date.now() - t0, chunks: 0,
            scannedColumns: scanned, skippedColumns: skipped, error,
        };
    }
    return {
        cells, columns, ms: Date.now() - t0, chunks: touched.size,
        scannedColumns: scanned, skippedColumns: skipped,
    };
}