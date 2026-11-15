/**
 * 真 3D 地形库（terrain3d）——独立数据库，与旧的 chunks.db 完全分开。
 *
 * ★ 2026-10-27 新建。用户决定：走真 3D（方案 A），不污染旧数据。
 *
 * 为什么必须 3D（今晚的实测结论）：
 *   旧的 2.5D（每列只记最上面那层地表）回答不了"我这个角落有没有出口"。
 *   实测：她站在区块 (-9,-15) 里，地图说这块地 72.7% 连通可走、代价 1，
 *   但她实际被 5 格厚的墙夹在一个 5 米宽的角落里，规划=OK 执行=NO_PATH 反复循环。
 *   区块粒度 + 单层地表，天然表达不了洞穴、竖井、悬空平台、多层空间。
 *
 * 实测成本（tools/probe_3d_cost.mjs，9 个区块）：
 *   每列平均 1.8 个边界（不是担心的 4~8 层）
 *   每区块 458 个边界
 *   扫描 27ms/区块（比 2.5D 的 40ms 还快，因为不用反复试）
 *   4095 区块 ≈ 5.4MB / 1.9 分钟
 *
 * 存储设计：
 *   不用区块索引间接查，**直接存世界坐标 (x, z, y)** ——
 *   用户要求「需要什么数据的时候可以直接查」。
 *   区块用四个角的世界坐标登记在 chunk_index，保证精确定位、不会因取整算错块。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import Vec3 from 'vec3';
// ★ R7 第 3 项：扫描失败要用**注册过的**错误码返回（`fail()` 对未注册码直接 throw）。
//   注册点为什么在这里、不在 contract.js，见下面 TERRAIN_SCAN_FAILED 的说明。
import { CODES } from './contract.js';

/** 表面类型（与旧 SURF 保持一致，便于迁移） */
export const T = {
    SOLID: 0,    // 普通可站立实心
    WATER: 1,    // 水面
    LAVA: 2,     // 岩浆（禁行）
    BUILT: 3,    // 玩家建筑（能走但尽量绕）
    LEAVES: 4,   // 树叶（可挖可穿）
    // ★ 2026-10-28 新增：可攀爬（梯子 / 藤蔓）。
    // 语义与其它类型**不同**：它表示"能置身其中并上下移动"，**不是落脚点**。
    // plan3D 见到它只生成 climb 边，不生成 walk 边（不能站上去）。
    CLIMBABLE: 5,
    // ★ 2026-10-29 新增：**沉在水下的地面**。
    //
    // 语义：这确实是可以站立的实心底面，但**上方有水**。
    // 为什么要单独标：她的执行层**没有潜水能力**（按 shift 在深水里无效），
    // 所以"规划让她下到水底"必然失败。实测真实数据：51871 个实心面里
    // 有 24735 个（47.7%）在水下 —— 不能全禁（她本来就常在水边活动，
    // 全禁会无路可走），但必须让她**能不走就不走**。
    //
    // plan3D 对它：照常生成边，但代价极高（只有在别无选择时才走）。
    SUBMERGED: 6,
};

// ★ 2026-10-28：`vine` 已从 AIR 移出（改归 CLIMBABLE），否则扫不到藤蔓。
// 可穿过的方块 = 相当于空气（不构成"可站立面"）。
//
// ★ 2026-10-29 补：原来只列了草/蕨/雪/火把，漏了**竹子、甘蔗、枯木、大蕨**等。
// 后果：它们被 classifyBlock 归成 SOLID，扫描时记出根本不存在的"实心面"，
// 规划器据此规划路径，而 pathfinder 面对真实世界正确拒绝 → 反复 NO_PATH。
// 实测现场（302 格长规划）：(-390,-148) 真实是 air + 旁边 bamboo，
// 库里却记着 y=63 SOLID，她卡在 (-388,-153) 报 `STUCK 差 4.8 格且完全没动`。
const AIR = new Set([
    'air', 'cave_air', 'void_air',
    // 草与矮植物
    'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow',
    // 甘蔗 / 竹子（甘蔗和竹子都是可穿过的植物）
    'sugar_cane', 'bamboo', 'bamboo_sapling',
    // 水生植物
    'seagrass', 'tall_seagrass',
    // 火把类
    'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch',
    // 其它不挡路的
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet',
    'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'wither_rose',
    'red_mushroom', 'brown_mushroom', 'crimson_roots', 'warped_roots',
    'nether_sprouts', 'sweet_berry_bush', 'cobweb',
]);
const WATER_RE = /water|kelp|seagrass|bubble_column/;
const LAVA_RE = /lava|magma_block|^fire$|soul_fire|campfire|cactus/;
const BUILT_RE = /(_planks$|_bricks$|_glass|_wool$|_concrete|_terracotta$|_carpet$|_stairs$|_slab$|_door$|_trapdoor$|_fence|_bed$|_sign$|chest$|barrel$|furnace$|crafting_table$|bookshelf|lantern$|_button$|_lever$|cobblestone_wall|scaffolding)/;
const LEAVES_RE = /_leaves$/;

/**
 * 可攀爬方块（梯子 / 藤蔓）。
 *
 * ★ 2026-10-28：原来 `vine` 在 AIR 集合里 —— 扫描时被当空气跳过，
 * 所以 3D 库里**完全没有藤蔓记录**，规划层根本看不见它（这就是
 * 「藤蔓困扰很久」的根因之一）。
 * 现在把它从 AIR 里拿掉，单独归到 CLIMBABLE。
 *
 * 梯子单独列：自然生成里只有 vine 系列，梯子是人放的。
 */
const CLIMB_RE = /(^|_)ladder$|^vine$|_vines(_plant)?$|cave_vines/;

/** 扫描高度范围（用户定：实际高度就够，不用全高） */
export const Y_MIN = -64;
export const Y_MAX = 320;

// ═══════════════════════════════════════════════════════════════════
// ★ R11 PERF-01 / PERF-05：面板读路径与 fail 表清理的三个上限
//
// 为什么要**常量 + 硬上限**（而不是只加注释"注意别太大"）：
//   · `get-terrain` 的 `mode=full` 原来给 ±30000 的 bbox ⇒ 等于**全表**
//     （`boxSurfaces` 把命中行全物化成 JS 对象，~100B/行）；
//   · `readFails(ttlMs: Infinity)` 每次刷新地图都全表读 fail 并回内存筛；
//   · `pruneFails` 定义了却**生产代码零调用** ⇒ fail 表只增不清。
//   三者都是"没有上限"这一类缺陷，所以上限必须是代码里能查到的数字。
// ═══════════════════════════════════════════════════════════════════

/** 面板地形单次响应允许的行数硬上限（LOD 之后仍超就拒绝，见 surfGrid）。 */
export const SURF_GRID_MAX_ROWS = 300000;
/** 每片物化多少行：控制峰值内存，也是"让出事件循环"的粒度。 */
const SURF_PAGE_ROWS = 6000;
/** fail 表面板侧一次最多返回多少条（SQL 端 LIMIT，不再先全表再截断）。 */
export const FAIL_BOX_LIMIT = 3000;
/** fail 表行数上限：超过就按 last_at 淘汰最旧的（防任何单点忘记 prune 又回到无界）。 */
export const FAIL_MAX_ROWS = 50000;

// ═══════════════════════════════════════════════════════════════════
// ★★ R11 PERF-02 / PERF-03 / PERF-04：扫描的半径口径、增量的粒度、
//    以及三处"每轮/每步重复读"的缓存上限。
// ═══════════════════════════════════════════════════════════════════

/**
 * 扫描半径的**唯一上限**（导出给调用方，别再各写一个数）。
 *
 * ★ R11 PERF-02：修的就是"口径不一致"这条。旧代码里 `executor.js` 写
 *   `SCAN_R = 36`，而本文件在 `scanSphere` 里硬夹到 32 —— 调用方按 36 估成本、
 *   日志按 36 记事，实际只扫到 32；规划器的 `margin: 24` 又补一次，三处口径互不相同。
 *   现在这个数只在**这里**定义，`executor` 直接 import，两处不可能再漂。
 *
 * 为什么上限就是 32（而不是干脆放开到 36/64）：扫球是 O(r³) 的同步 `blockAt`，
 * r=32 约 20 万次、r=64 约 110 万次（见 scanSphere 历史注释）。即使改成
 * 分批 + 让出（`scanSphereIncremental`），**单批**成本仍是
 * `SCAN_BATCH_COLUMNS × (2r+1)` 次 blockAt —— r 越大单批越重，所以上限不放。
 */
export const SCAN_MAX_RADIUS = 32;

/**
 * 增量扫描：**一批扫多少列就让出一次事件循环**。
 *
 * 这是"最坏情况下主线程连续占用多少毫秒"的直接决定量：
 * 单批 ≈ 200 列 × ≤65 行 ≈ 1.3 万次 blockAt + ≤200 组 DELETE/INSERT。
 * 实测见 `docs/audit-r11/fix-terrain-perf.md`（r=8/32 两档的前后对比）。
 */
export const SCAN_BATCH_COLUMNS = 200;

/**
 * 增量扫描：一列"多久之后必须重扫"（单位：**轮**，不是毫秒）。
 *
 * 为什么按轮：walkTo 一轮 = 扫球 + 规划 + 最多走 10 格，时长随地形从几百毫秒
 * 到几秒不等。按轮计才能同时给出两个可计算的上界：
 *   · 新鲜度：任何一列最多 16 轮内必被重看一眼（她在挖/垫，地形会变）；
 *   · 每轮成本：额外重扫列 ≤ 圆内列数 / 16（≈200 列，r=32），加上新进入走廊的列。
 * 按毫秒计则"每轮最坏工作量"没有上界（一轮可能只花 20ms，下一轮重扫 3000 列）。
 */
export const SCAN_REFRESH_ROUNDS = 16;

/** 列缓存（每步落点/坠落判据）的默认有效期：同一列在一个动作内不会被查两次以上。 */
export const COLUMN_CACHE_MS = 1500;
/** 列缓存条目上限（超过就整体丢弃 —— 缓存是加速，不是真相，丢光只慢一次）。 */
export const COLUMN_CACHE_MAX = 2048;
/** fail 读取结果的默认缓存有效期（3 秒 ≈ 规划每轮一次，跨轮复用）。 */
export const FAIL_READ_CACHE_MS = 3000;

/**
 * 一列 (x,z) 的**整数键**（PERF-02/03 的"字符串键改整数键"）。
 *
 * 为什么能精确：MC 世界坐标 x,z ∈ [-3e7, 3e7]，加 2^25=33554432 偏移后 ≤ 6.7e7；
 * 6.7e7 × 6.7e7 ≈ 4.5e15 < 2^53 ≈ 9.0e15 ⇒ 双精度整数**精确表达、不会碰撞**。
 * 为什么值得：`Map<string,...>` 每次查表要哈希一个字符串（还要先生成它），
 * 实测 A* 里 `surf.has/get` 是单节点最热的操作，整数键省掉整条字符串路径。
 */
export function colKey(x, z) {
    return (x + 33554432) * 67108864 + (z + 33554432);
}

/** colKey 的逆运算（登记区块/诊断用）。 */
export function decodeColKey(k) {
    const zi = k % 67108864;
    const xi = (k - zi) / 67108864;
    return { x: xi - 33554432, z: zi - 33554432 };
}

/**
 * 打开（必要时创建）3D 库。
 *
 * ★ R8 P2-5：**先建目录**。
 *   地图目录从 `<bots>/<name>/map` 变成 `<bots>/<name>/worlds/<worldId>/<dimension>/map`
 *   之后，新目录在**第一次扫描前并不存在**，而 `node:sqlite` 不会替你建父目录 ——
 *   它会直接抛 `unable to open database file`，表现成"扫描全失败、地图永远空"。
 *   原来这件事靠调用方（`mindserver_proxy` 的 mkdirSync）兜，但那只覆盖面板取图那条路；
 *   walkTo/scanSphere 这条主路径没人建目录。把 mkdir 放在**唯一开库入口**，
 *   所有调用方（含新加的维度/存档目录）就都不会踩这个坑。
 */
export function openDb3d(baseDir) {
    try { mkdirSync(baseDir, { recursive: true }); } catch { /* 建不了就让下面的 open 如实报错 */ }
    const db = new DatabaseSync(`${baseDir}/terrain3d.db`);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 3000;

        -- 每一行 = 一个"可站立面"（实心方块的顶面）
        -- 直接存世界坐标，查任意盒子/列都是普通 WHERE
        CREATE TABLE IF NOT EXISTS surf (
            x INTEGER NOT NULL,
            z INTEGER NOT NULL,
            y INTEGER NOT NULL,
            t INTEGER NOT NULL,
            PRIMARY KEY (x, z, y)
        ) WITHOUT ROWID;

        -- 按 x/z 查列很快；按 y 查"某一层有什么"也有索引
        CREATE INDEX IF NOT EXISTS idx_surf_xz ON surf(x, z);
        CREATE INDEX IF NOT EXISTS idx_surf_y  ON surf(y);

        -- ★ 2026-10-28 新增：失败记忆。
        --
        -- 为什么需要（实测）：执行层发现某格走不到时会 forgetSurface 删掉它，
        -- 但 scanSphere 下一轮又把同一格**写回** surf 表 ——
        -- 于是规划每轮都给出同一个不可达点，执行每轮都失败，无限循环。
        -- （真机日志出现过同一格被删 3 次、写回 3 次）
        --
        -- 失败记忆与地形数据分开存：地形是"那里有什么"，失败是"那里走过走不通"。
        -- 后者的有效期应该比地形短（地形可能被她自己改动），所以带 hits 计数和 last_at。
        CREATE TABLE IF NOT EXISTS fail (
            x INTEGER NOT NULL,
            z INTEGER NOT NULL,
            y INTEGER NOT NULL,
            hits INTEGER NOT NULL DEFAULT 1,
            last_at INTEGER NOT NULL,
            PRIMARY KEY (x, z, y)
        ) WITHOUT ROWID;

        -- ★ 2026-10-31：fail 表按 last_at 做 TTL 过滤，必须有索引，
        -- 否则 readFails 每次都全表扫（越跑越慢）。
        CREATE INDEX IF NOT EXISTS idx_fail_last_at ON fail(last_at);

        -- 区块登记：**只有长宽**（四个角的 x/z），不含高度。
        -- 区块是 16×16 的平面网格，y 不参与区块归属 ——
        -- y 只是"这一列上有哪些面"，属于 surf 表的事。
        CREATE TABLE IF NOT EXISTS chunk_index (
            cx INTEGER NOT NULL,
            cz INTEGER NOT NULL,
            x0 INTEGER NOT NULL,   -- 西北角 x
            z0 INTEGER NOT NULL,   -- 西北角 z
            x1 INTEGER NOT NULL,   -- 东南角 x
            z1 INTEGER NOT NULL,   -- 东南角 z
            cells INTEGER NOT NULL,
            scanned_at INTEGER NOT NULL,
            PRIMARY KEY (cx, cz)
        ) WITHOUT ROWID;
    `);
    return db;
}

/** 语句缓存（WeakMap，避免每次 prepare） */
const STMTS = new WeakMap();

/**
 * 连接缓存：**每个库目录只开一次**。
 *
 * 改之前每个函数各自 `openDb3d()` → 干活 → `db.close()`：
 * 一次 `DatabaseSync` 构造 + WAL + 3 条 PRAGMA + 开关文件，
 * 实测单次查询约 50ms，而游走时每秒要查几十次。
 *
 * 现在按「库目录」缓存句柄复用同一连接。语句缓存 `STMTS`（WeakMap，键是 db 实例）
 * 也因此真正命中了 —— 以前每次都是新 db，`prepare` 一个都没省下来。
 *
 * 注意：缓存意味着**进程内不再自动关库**。需要释放/换文件时调 `closeDb3d(baseDir)`。
 */
const DB_CACHE = new Map();

/**
 * 取（或建立）某个库目录的连接。**不要 close 它**。
 * @param {string} baseDir
 * @returns {any} DatabaseSync
 */
export function dbFor(baseDir) {
    const key = String(baseDir);
    const hit = DB_CACHE.get(key);
    if (hit) return hit;
    const db = openDb3d(baseDir);
    DB_CACHE.set(key, db);
    return db;
}

/**
 * 关掉并移除某个库目录的缓存连接（测试/清理用；不影响别的目录）。
 * @param {string} baseDir
 */
export function closeDb3d(baseDir) {
    const key = String(baseDir);
    const db = DB_CACHE.get(key);
    if (!db) return;
    DB_CACHE.delete(key);
    try { db.close(); } catch { /* 已关就算了 */ }
}

function stmts(db) {
    let s = STMTS.get(db);
    if (s) return s;
    s = {
        ins: db.prepare('INSERT OR REPLACE INTO surf (x, z, y, t) VALUES (?, ?, ?, ?)'),
        // 整列删：R8 P2-4 **之前**的行为。现在 scanSphere 不再用它（会把球外/未加载段的
        // 记忆一起清掉）。留着是因为 `tools/terrain_scan_preserve_unit.mjs` 的**反向验证**
        // 就是把它换回去看断言是否变红 —— 删掉它那条回归就失去了"能变红"的证明手段。
        delCol: db.prepare('DELETE FROM surf WHERE x = ? AND z = ?'),
        // ★ R8 P2-4：只删**本次真正观测到的 y 区间**（等价于"用这次看到的东西覆盖这一段"）。
        //   整列删（delCol）是旧行为，但它会把球外/未加载段的记忆一起清掉，见 scanSphere 注释。
        delColRange: db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y BETWEEN ? AND ?'),
        regChunk: db.prepare(`INSERT OR REPLACE INTO chunk_index
            (cx, cz, x0, z0, x1, z1, cells, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
        hasChunk: db.prepare('SELECT cells FROM chunk_index WHERE cx = ? AND cz = ?'),
        col: db.prepare('SELECT y, t FROM surf WHERE x = ? AND z = ? ORDER BY y DESC'),
        box: db.prepare('SELECT x, z, y, t FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?'),
        at: db.prepare('SELECT 1 AS hit FROM surf WHERE x = ? AND z = ? AND y = ?'),
        cnt: db.prepare('SELECT COUNT(*) AS n FROM surf'),
        failIns: db.prepare(`INSERT INTO fail (x, z, y, hits, last_at) VALUES (?, ?, ?, 1, ?)
            ON CONFLICT(x, z, y) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at`),
        // ★ 2026-10-31 修：**必须 SELECT last_at，并在 SQL 里做 TTL 过滤**。
        // 旧语句是 `SELECT x, z, y, hits FROM fail` —— 根本没取 last_at，
        // 于是 readFails 里的 `now - r.last_at` 恒为 NaN，
        // `NaN > ttlMs` 恒为 false → **TTL 从来没生效过**，过期记录永久参与加价，
        // 而且每次都把整表捞出来（"fail 表从不清理"的真正原因）。
        failLive: db.prepare('SELECT x, z, y, hits, last_at FROM fail WHERE last_at >= ?'),
        failPrune: db.prepare('DELETE FROM fail WHERE last_at < ?'),
        failClear: db.prepare('DELETE FROM fail WHERE x = ? AND z = ? AND y = ?'),
        chunks: db.prepare('SELECT COUNT(*) AS n FROM chunk_index'),

        // ★ R11 PERF-01：面板地形读路径（**全部在 SQL 侧聚合/分页**，不再物化整表行对象）
        //
        // boxExtent：一次聚合拿到 bbox 与总行数。原来 bbox 是靠"把全表读进 JS 再遍历"
        //   算出来的 —— 这一步现在完全不碰行数据。
        boxExtent: db.prepare(`SELECT COUNT(*) AS n,
            MIN(x) AS x0, MAX(x) AS x1, MIN(z) AS z0, MAX(z) AS z1, MIN(y) AS y0, MAX(y) AS y1
            FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?`),
        // boxKept：**LOD 过滤后的精确行数**。LOD 是"按 (x,z) 取样、保留该列全部 y"，
        //   等价于 (x - x0) % lod = 0 且 (z - z0) % lod = 0 —— 这两条能在 SQL 里表达，
        //   于是可以在**分配数组之前**知道精确长度（不用先物化再计数、也不用增长式扩容）。
        boxKept: db.prepare(`SELECT COUNT(*) AS n FROM surf
            WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?
              AND ((x - ?) % ?) = 0 AND ((z - ?) % ?) = 0`),
        // boxPage：按 x 切片分页（每片一次主键范围 seek，物化行数有界）。
        //
        // ★ 为什么是"x 切片"而不是 keyset `(x,z,y) > (?,?,?)`：实测 36 万行全库扫描，
        //   keyset 分页 90 页共 **1360ms**（查询计划只落到 `x>? AND x<?` 的范围扫描，
        //   每页仍要重扫一大段），而按 x 切片 938 片只要 **181ms** ——
        //   每片都是干净的主键 range seek。单次 `.all()` 全表是 242ms，
        //   但它正是要消灭的"360 万分之一百三十 MB 行对象"内存峰值。
        boxPage: db.prepare(`SELECT x, z, y, t FROM surf
            WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ? AND y BETWEEN ? AND ?
            ORDER BY x, z, y`),

        // ★ R11 PERF-05：fail 表面板读 + 行数上限兜底
        failBox: db.prepare(`SELECT x, z, y, hits FROM fail
            WHERE last_at >= ? AND x BETWEEN ? AND ? AND z BETWEEN ? AND ?
            ORDER BY last_at DESC, hits DESC LIMIT ?`),
        failCount: db.prepare('SELECT COUNT(*) AS n FROM fail'),
        // 淘汰最旧的：按 last_at 排序取最新 maxRows 条以外的**整行**删掉。
        // 为什么不用"取第 maxRows 新的 last_at 再删更旧的"：last_at 会**重复**
        // （同一毫秒内的多次 recordFail），按时间边界删会留下远超上限的行数
        // （实测 maxRows=20 却剩 52 行）。这里直接按行集合判定，条数精确。
        failTrim: db.prepare(`DELETE FROM fail WHERE (x, z, y) NOT IN (
            SELECT x, z, y FROM fail ORDER BY last_at DESC LIMIT ?)`),
    };
    STMTS.set(db, s);
    return s;
}

/** 把一个方块名归类成表面类型；不是可站立面就返回 null。 */
export function classifyBlock(name) {
    if (!name) return null;
    // ★ 2026-10-28 修：**统一去掉命名空间前缀**。
    //
    // 实测 bug：她扫描时 bot.blockAt().name 返回 `minecraft:ladder`（带前缀），
    // 而所有分类正则和 AIR 集合都按无前缀写的 → 匹配失败 → 落进 SOLID 默认分支。
    // 后果：6 格梯子在库里变成"实心方块"，规划器看不到攀爬通道。
    // 之前没暴露是因为 stone/dirt 这类默认就走 SOLID，恰好不影响。
    const bare = name.startsWith('minecraft:') ? name.slice(10) : name;

    if (AIR.has(bare)) return null;
    if (LAVA_RE.test(bare)) return T.LAVA;
    if (WATER_RE.test(bare)) return T.WATER;
    if (CLIMB_RE.test(bare)) return T.CLIMBABLE;      // ★ 梯子/藤蔓：能爬，不能站
    if (LEAVES_RE.test(bare)) return T.LEAVES;
    if (BUILT_RE.test(bare)) return T.BUILT;
    return T.SOLID;
}

/**
 * 「3D 扫描失败」的错误码（R7 第 3 项）。
 *
 * 为什么必须是一个**独立的码**：调用方对它的处置和别的失败完全不同 ——
 * 扫描失败 = **地图没更新**，此时按库里那张旧图继续规划 = 拿旧地图当新地图用，
 * 表现为"规划得很好、走起来全错"。所以它必须一路传到 walkTo 的返回值里，
 * 让上层立刻停手（本轮不规划、不重扫），而不是被折成 NO_PATH 或一句 cells=0。
 */
export const TERRAIN_SCAN_FAILED = 'TERRAIN_SCAN_FAILED';

// ★ 注册进 `contract.CODES`（`fail()` 对未注册码直接 throw；`tools/test_codes.mjs`
//   也会把「用于 fail() 却没注册」的码判红）。
//
// 为什么注册点在这里而不是 contract.js：本项（R7 第 3 项）的写权限只有 terrain3d /
// executor / map_query / skills 四个文件 + 两个新文件，contract.js **不在其中** ——
// 四个分项并行实施，谁都能改它就会互相踩。所以注册做成**幂等的一行**，放在错误码
// 定义旁边（唯一真相旁），并有用例守着（tools/terrain_scan_fail_unit.mjs 断言 CODES
// 里确实有它、且 fail() 拿它不 throw）。最终提交时若 Lead 愿意，把这一行搬进
// contract.js 的 CODES 数组即可：本行有 includes 守卫，搬走后自动变空操作，不会重复注册。
if (!CODES.includes(TERRAIN_SCAN_FAILED)) CODES.push(TERRAIN_SCAN_FAILED);

/**
 * 扫描结果的**纯判据**（不读文件、不碰 bot —— 所以能离线单测）。
 *
 * 规则只有一条：`error` 是非空字符串 ⇒ 这次扫描失败。
 *
 * 为什么必须收敛成一个函数，而不是让每个调用方自己写 `if (res.error)`：
 * 那条判断一旦写错或写漏，失败就被读成"这次扫到 0 个面"，规划器接着用旧地图 ——
 * 静默失效，日志里看不出来（旧代码 `if (s.cells)` 恰好就是这种写法：
 * 失败时 cells=0 ⇒ 连日志都不打 ⇒ 现场只看到"走了但结果不对"）。
 * 收敛到一个函数，才有地方写清"为什么"，也才有地方测。
 *
 * @param {{cells?:number, error?:string}|null|undefined} res scanSphere 的返回值
 * @returns {{ok:boolean, code:string|null, reason:string|null}}
 *   失败：`{ ok:false, code:'TERRAIN_SCAN_FAILED', reason:'<SQLite 错误消息>' }`
 *   成功：`{ ok:true, code:null, reason:null }`
 *
 * 注意：**不**看 `cells`。扫到 0 个面是合法结果（头顶全是空气 / 整片区块没加载），
 * 不是故障；把"0 个面"当失败会让正常的高空/加载边缘场景全部报错。
 */
export function scanOutcome(res) {
    const reason = (res && typeof res.error === 'string') ? res.error : '';
    if (reason.trim() !== '') return { ok: false, code: TERRAIN_SCAN_FAILED, reason };
    return { ok: true, code: null, reason: null };
}

/**
 * 扫一个**球形范围**（用户要求：以她的脚为中心）。
 *
 * 对球内的每一列 (x,z)，从球顶往下扫，遇到"空气→实心"的边界就记一条。
 * 球形而不是方形：她在洞里时，方形扫描会把大量视距外的方块算进来，
 * 而球形保证"扫描范围内的所有可站立面都拿到"，范围语义清晰。
 *
 * ═══════════════════════════════════════════════════════════════════
 * ★★ R7 第 3 项：**这个函数有两种返回形状，调用方必须检查 `error`。**
 *
 *   事务里任何异常（磁盘满 / 库只读 / 触发器 ABORT / 约束冲突 / 库被锁）都会
 *   ROLLBACK 后返回 `{ cells: 0, columns: 0, ms, chunks: 0, error: '<消息>' }`。
 *   **不看 `error` 的调用方会拿到一个 cells=0 的"成功结果"，然后按库里那张旧地图
 *   继续规划** —— 地图压根没更新，规划却当它更新了。这正是本轮要消灭的静默失效。
 *
 *   判据一律走 `scanOutcome(res)`（纯函数，离线可测），别自己写 `if (res.error)`：
 *   `if (s.cells)` 那种写法在失败时恰好为假 ⇒ 连日志都跳过 ⇒ 现场看着"什么都没发生"。
 * ═══════════════════════════════════════════════════════════════════
 *
 * @param {object} bot
 * @param {string} baseDir 3D 库所在目录
 * @param {{x:number,y:number,z:number}} center 球心（一般传她的脚）
 * @param {number} radius 半径（格）
 * @returns {
 *   {cells:number, columns:number, ms:number, chunks:number}
 *   | {cells:0, columns:0, ms:number, chunks:0, error:string}
 * }
 *   成功：只有 4 个计数字段（**没有** `error` 键）。
 *   失败：带**非空字符串** `error`，cells/columns/chunks 一律 0
 *        （已 ROLLBACK，这一轮一个面都没写进库）。
 */
export function scanSphere(bot, baseDir, center, radius = SCAN_MAX_RADIUS) {
    const t0 = Date.now();
    const db = dbFor(baseDir);
    const s = stmts(db);

    const cx = Math.floor(center.x);
    const cy = Math.floor(center.y);
    const cz = Math.floor(center.z);
    // ★ 第13条 / R11 PERF-02：入口硬夹到 SCAN_MAX_RADIUS（**唯一口径**，见常量注释）。
    //   扫球是**同步阻塞**的：r=64 时约 110 万次 blockAt + 12868 次 DELETE，
    //   一次调用能把主线程按住好几秒（心跳一超时就断线）。
    //   调用方（surveyArea 默认值、map_query 的 span 换算）都可能算出更大的数，
    //   所以把上限放在**唯一入口**这里兜底，而不是指望每个调用方都记得。
    const r = Math.min(SCAN_MAX_RADIUS, Math.max(2, Math.floor(radius)));
    const boxes = discColumnBoxes(cx, cy, cz, r);

    let cells = 0, columns = 0;
    const touched = new Map();   // 区块整数键 -> 面数（PERF-03：不再每列拼 "cx,cz" 字符串）

    db.exec('BEGIN');
    try {
        for (let i = 0; i < boxes.length; i += 4) {
            const wx = boxes[i], wz = boxes[i + 1];
            const col = scanOneColumn(bot, wx, wz, boxes[i + 2], boxes[i + 3]);
            const found = writeColumn(s, baseDir, wx, wz, col);
            cells += found;
            if (found > 0) { columns++; touchChunk(touched, wx, wz, found); }
        }
        registerChunks(s, touched, Date.now());
        db.exec('COMMIT');
    } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        // ★ R7 第 3 项：`error` 必须**永远是非空字符串** —— scanOutcome 的判据就靠它。
        //   原来直接 `e.message`：抛的不是 Error（`throw 'disk full'`、某些驱动抛裸字符串、
        //   或 message 恰好是空串）时它就是 undefined/'' ⇒ 失败会被判成成功，
        //   等于这一项根本没修。所以这里做兜底，保证"进 catch ⇒ error 非空"。
        const msg = String(e?.message ?? e ?? '').trim();
        return {
            cells: 0, columns: 0, ms: Date.now() - t0, chunks: 0,
            error: msg !== '' ? msg : '扫描事务失败（底层未给出错误消息）',
        };
    }

    return { cells, columns, ms: Date.now() - t0, chunks: touched.size };
}

/**
 * 扫**一列**：从 yTop 往下到 yBot，收集本次可靠读到的可站立面。
 *
 * ★ R11 PERF-02：从 scanSphere 里抽出来的**纯读**步骤（不写库、不开事务）。
 *   抽出来有两个用处：
 *     ① 增量扫描（`scanSphereIncremental`）能按列挑选、分批让出事件循环；
 *     ② 它只依赖 `bot.blockAt`，能拿假 bot 离线测（见 docs/audit-r11/fix-terrain-perf.md）。
 *
 * 下面这段注释与判定逻辑**逐字**来自原 scanSphere 内联实现 —— 每一条都是一次
 * 真机事故的结论，重构时没有改动任何判据。
 *
 * @returns {{obs:Array<{y:number,t:number}>, obsTop:number|null, obsBot:number|null,
 *            loaded:number, missing:number}}
 *   `loaded === 0` ⇒ 这一列**一格都没读到**（区块没加载）⇒ 调用方不许删旧数据。
 */
function scanOneColumn(bot, wx, wz, yTop, yBot) {
    let prevAir = true;
    let prevLiquid = false;
    let loaded = 0, missing = 0;
    // 本列见过的最低（最深）水面 y。从上往下扫，第一个液体就是最高的水面。
    let waterTopY = null;

    // ★★ R8 P2-4（2026-11-14）：**先收集"本次可靠读到的面"，再替换这一段**。
    //
    // 旧行为（缺陷）：循环前先 `DELETE FROM surf WHERE x=? AND z=?`（整列全删），
    // 再从上往下 `INSERT`。两个后果，都是静默的：
    //   ① 区块没加载时 `blockAt` 一律返回 null → `missing++; break;`
    //      ⇒ 这一列**一个面都没读到，但旧数据已经被删光了**
    //      ⇒ "她走过的地方，只要有一刻区块没加载，地图就被抹掉"；
    //   ② 整列删除连带清掉**扫描球高度范围之外**的楼层（球半径 32 只看得到
    //      cy±32，而库里可能有她以前下矿记的 y=20）。球外 = 这次没看，
    //      不是"这次看了发现没有"。
    //
    // 新语义：**扫描 = 用这次观测覆盖这次能观测到的部分**，不是"看不见就当没有"。
    //   · `blocks` 收集本次真正读到的面；`obsTop/obsBot` 记录本次读到的 y 区间
    //     （因为 `!b` 会 break，实际观测区间总是**连续**的一段 [obsBot, obsTop]）；
    //   · 整列一行都没读到（`loaded === 0`）⇒ 保留原数据、什么都不删；
    //   · 有读到 ⇒ 只删 [obsBot, obsTop] 这一段的旧记录再写入这次的观测。
    //     这样"这里以前是实心、现在挖空了"仍然能被正确覆盖（该段整段重写），
    //     而球外的楼层不受影响。
    const obs = [];        // 本次读到的面 {y, t}，按扫描顺序（从高到低）
    let obsTop = null;     // 本次实际读到的最高 y
    let obsBot = null;     // 本次实际读到的最低 y

    for (let y = yTop; y >= yBot; y--) {
        // 用 bot.blockAt(Vec3)：项目里原子层统一这么取（atom_perceive.blockAt 也是）
        let b;
        try { b = bot.blockAt(new Vec3(wx, y, wz), false); } catch { b = null; }

        // ★ 2026-10-27 修：**读不到 ≠ 空气**。
        //
        // 旧代码 `if (!b) { prevAir = true; continue; }` 把"没加载"当成空气，
        // 于是扫到已加载部分的实心时，会误判成"空气→实心"边界，
        // 记下一个根本不存在的可站立面 —— 这就是"球被墙切掉"的真身，
        // 是我代码的错，不是游戏机制。
        //
        // 用户说得对：「为什么球会被墙切掉？这也不是现实生活吧，你直接扫不就 ok 了？」
        // 对，直接扫：读不到就**中断这一列**，不记录任何面（宁可少记，不能记错）。
        if (!b) { missing++; break; }

        loaded++;
        if (obsTop === null) obsTop = y;
        obsBot = y;
        const name = String(b.name || '');
        const isAir = AIR.has(name);

        // 边界 = 从空气变实心 → 这个实心块的顶面能站。
        //
        // 水/岩浆要特殊处理：
        //   只记这段连续液体的**最上面一格**（那才是真正的"水面/岩浆面"），
        //   然后继续往下，水下的实心地面也要记（那才是能站的地方）。
        //   若把水整体当"可穿过"，3 格厚的水会记 3 条水面，
        //   一列里出现 y=62/61/60 三条水，全部无效。
        const isLiquid = name && (WATER_RE.test(name) || LAVA_RE.test(name));

        if (isLiquid) {
            // 记录这一列最高的水面（第一个液体段的最顶格）
            if (waterTopY === null && WATER_RE.test(name)) waterTopY = y;
            // 判据用 prevLiquid（上一格是不是液体），不能用 prevAir ——
            // 液体段内部 prevAir 一直是 true，会导致每格都记。
            if (!prevLiquid) {
                const t = classifyBlock(name);
                if (t !== null) obs.push({ y, t });
            }
            prevLiquid = true;
            prevAir = true;      // 液体"可穿过"，让水下地面也能被记录
            continue;
        }
        prevLiquid = false;

        // ★ 2026-10-28 修：**可攀爬方块要逐格记录，不能只记顶面**。
        //
        // 实测 bug：6 格高梯子（y=64..69 全是 ladder），库里只记了 y=69。
        // 原因：这里是"空气→实心"的边界判定，y=69 记完 prevAir=false，
        //      下面 y=68..64 的梯子就不再记了。
        //
        // 为什么这对攀爬是致命的：规划器要"沿这一列向上爬 N 格"，
        // 必须知道中间每一格都是可攀爬的。只记顶面 = 整根梯子看不见。
        //
        // 处理：CLIMBABLE 每一格都记（它本来就是"通道"语义，不是"地面"语义）。
        // 液体也保持"可穿过"，让水下的地面能被记录。
        const tb = isAir ? null : classifyBlock(name);

        if (tb === T.CLIMBABLE) {
            obs.push({ y, t: T.CLIMBABLE });
            // 可攀爬不是"地面"，所以 prevAir 保持 true，
            // 它下方真正的地面仍然会被记录。
            prevAir = true;
            prevLiquid = false;
            continue;
        }

        if (!isAir && prevAir) {
            if (tb !== null) {
                // ★ 2026-10-29：沉在水下的地面标成 SUBMERGED。
                // 判据：这一列见过的最高水面比它高 → 它在水下。
                // 注意只对 SOLID/BUILT 生效（水面/岩浆本身不标）。
                let storeT = tb;
                if (waterTopY !== null && y < waterTopY
                    && (tb === T.SOLID || tb === T.BUILT)) {
                    storeT = T.SUBMERGED;
                }
                obs.push({ y, t: storeT });
            }
        }
        prevAir = isAir;
    }
    // ★ R8 P2-4：整列都没读到（区块完全没加载）⇒ **保留原数据**，一个面都不删。
    //   旧代码在这里 `continue` 之前已经把整列删掉了，等于"看不见 = 那里没有"。
    return { obs, obsTop, obsBot, loaded, missing };
}

/**
 * 把一列的观测写进库 —— **只覆盖本次真正观测到的 y 区间**。
 *
 * 语义与原 scanSphere 内联代码逐字一致：
 *   · 整列没读到（`loaded === 0`）⇒ 什么都不删、不写（见 scanOneColumn 的注释）；
 *   · 读到了 ⇒ DELETE [obsBot, obsTop] 再 INSERT 本次观测到的面。
 *
 * ★ R11 PERF-04：写完**精确失效这一列的缓存**（只有这一列可能变了）。
 *
 * @returns {number} 写入的面数
 */
function writeColumn(s, baseDir, wx, wz, col) {
    if (col.loaded === 0) return 0;
    s.delColRange.run(wx, wz, col.obsBot, col.obsTop);
    for (const o of col.obs) s.ins.run(wx, wz, o.y, o.t);
    invalidateColumnCache(baseDir, wx, wz);
    return col.obs.length;
}

/** 累计"这次扫到 n 个面的列"所属区块（整数键，省掉每列拼一次字符串）。 */
function touchChunk(touched, wx, wz, n) {
    const k = colKey(Math.floor(wx / 16), Math.floor(wz / 16));
    touched.set(k, (touched.get(k) ?? 0) + n);
}

/** 把本次触及的区块登记进 chunk_index（四角坐标）。 */
function registerChunks(s, touched, nowMs) {
    for (const [k, n] of touched) {
        const { x: pcx, z: pcz } = decodeColKey(k);
        s.regChunk.run(pcx, pcz, pcx * 16, pcz * 16, pcx * 16 + 15, pcz * 16 + 15, n, nowMs);
    }
}

/**
 * 球内所有列 + 每列在球内的 y 区间，打包成 stride=4 的 Int32Array
 * （wx, wz, yTop, yBot）。
 *
 * 为什么单独抽出来：枚举是**纯算术**（便宜），扫描才碰 `bot.blockAt`（贵）。
 * 增量缓存（scanSphereIncremental）就是在枚举结果上做差集，先把"要扫哪些列"
 * 算清楚再动手 —— 这样"每轮最坏扫多少列"是可以事先算出的数字，不是猜的。
 */
export function discColumnBoxes(cx, cy, cz, r) {
    const r2 = r * r;
    const stride = 4;
    // 上界 =(2r+1)²，圆内实际约 πr²；先按上界分配，末尾 subarray 截断（不拷贝）
    const out = new Int32Array((2 * r + 1) * (2 * r + 1) * stride);
    let n = 0;
    for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
            const d2xz = dx * dx + dz * dz;
            if (d2xz > r2) continue;                 // 水平不在圆内

            const wx = cx + dx, wz = cz + dz;
            // 这一列在球内的 y 跨度（球面会让边缘的列矮一些）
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

/**
 * ★★ R11 PERF-02：**增量扫描** —— walkTo 每一轮真正该做的事。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 旧行为（缺陷）：每轮整球重扫。r=32 时约 3200 列 × ≤65 行 ≈ **20 万次
 * `bot.blockAt`** + 每列一组 DELETE/INSERT，全部在一个同步事务里，
 * 而 walkTo 每走 16 格就重来一次 ⇒ 主线程被按住几百毫秒到数秒，
 * socket.io 心跳发不出去 ⇒ 断连 ⇒ 重连超时 ⇒ 杀进程（PERF-02 的那条链）。
 *
 * 现在的口径（三件事一起做，缺一件都不算修好）：
 *   ① **只扫新进入走廊的列**：`state.colAge` 记每列上次被扫的轮次，
 *      球内没扫过的列必扫；扫过的按 `SCAN_REFRESH_ROUNDS` 老化重扫。
 *      于是"每轮扫的列数" = 新进入走廊的月牙 + 圆内列数/16，**有上界**。
 *   ② **分批 + 让出事件循环**：每 `SCAN_BATCH_COLUMNS` 列一个独立事务，
 *      批间 `setImmediate` ⇒ 单次主线程连续占用 ≈ 一批的 blockAt + 写入。
 *      （为什么每批各自 COMMIT 而不是一个大事务挂着：让出期间别的代码可能
 *       用同一个缓存连接查库；长事务会把它们卷进我的回滚，还可能撞锁。）
 *   ③ **不牺牲新鲜度**：地形会被她自己挖/垫改变（`forgetSurface`/`noteDugSurface`），
 *      老化重扫保证任何一列 16 轮内必被重看一眼；`forceAll` 留给"规划失败后重扫"。
 *
 * 未加载的列（`loaded === 0`，区块还没加载）会被标记成"2 轮后重试"而不是
 * 等满 16 轮 —— 否则一趟长距离行走会把早期"没加载"的空白一直带在库里。
 *
 * @param {object} bot
 * @param {string} baseDir
 * @param {{x:number,y:number,z:number}} center
 * @param {number} [radius]
 * @param {{colAge:Map<number,number>, round:number}} [state] 跨轮复用；不传则每轮全扫
 * @param {{batchCols?:number, refreshRounds?:number, forceAll?:boolean, round?:number}} [opts]
 * @returns {Promise<{cells:number, columns:number, ms:number, chunks:number,
 *   scannedColumns:number, skippedColumns:number, error?:string}>}
 */
export async function scanSphereIncremental(bot, baseDir, center, radius = SCAN_MAX_RADIUS, state = null, opts = {}) {
    const t0 = Date.now();
    const db = dbFor(baseDir);
    const s = stmts(db);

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
    const total = boxes.length / 4;

    // ── 选列：没扫过 / 太旧 / 强制全扫 ───────────────────────────────
    const pick = [];
    let skipped = 0;
    for (let i = 0; i < boxes.length; i += 4) {
        if (forceAll) { pick.push(i); continue; }
        const age = st.colAge.get(colKey(boxes[i], boxes[i + 1]));
        if (age === undefined || round - age >= refreshRounds) pick.push(i);
        else skipped++;
    }

    // ── 缓存规模兜底：走过很长的路之后只保留**当前球内**的列 ──────────
    //   （球外的列下次进来自动重扫；不设这一步，colAge 会随行走距离无界增长。）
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
        // ★ 列龄**只在 COMMIT 成功之后**才记。
        //   先记后提交的话，一批回滚（磁盘满/库被锁）会留下"已扫过"的假象：
        //   这些列的写入被 ROLLBACK 了，却要等 16 轮才会重扫 ⇒ 库里长期缺这段地形。
        const ageUpdates = [];
        db.exec('BEGIN');
        try {
            for (let i = b; i < end; i++) {
                const o = pick[i];
                const wx = boxes[o], wz = boxes[o + 1];
                const col = scanOneColumn(bot, wx, wz, boxes[o + 2], boxes[o + 3]);
                const found = writeColumn(s, baseDir, wx, wz, col);
                scanned++;
                cells += found;
                if (found > 0) { columns++; touchChunk(touched, wx, wz, found); }
                ageUpdates.push([
                    colKey(wx, wz),
                    // 没读到的列：2 轮后重试（区块可能只是暂时没加载）；读到过的按轮次老化
                    col.loaded === 0 ? Math.max(0, round - refreshRounds + 2) : round,
                ]);
            }
            registerChunks(s, touched, Date.now());
            db.exec('COMMIT');
        } catch (e) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            const msg = String(e?.message ?? e ?? '').trim();
            error = msg !== '' ? msg : '扫描事务失败（底层未给出错误消息）';
            break;
        }
        for (const [k, age] of ageUpdates) st.colAge.set(k, age);
        // ★ 让出事件循环：这是 agent 主线程，心跳 / 1 Hz 状态不能被按住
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

/**
 * 查一列的所有可站立面（从高到低）。
 * @returns {Array<{y:number, t:number}>}
 */
export function columnSurfaces(baseDir, x, z) {
    const db = dbFor(baseDir);
    const rows = stmts(db).col.all(Math.floor(x), Math.floor(z));
    return rows.map(r => ({ y: r.y, t: r.t }));
}

// ═══════════════════════════════════════════════════════════════════
// ★★ R11 PERF-04：列缓存（执行层"每一步"的落点判据 + 坠落反射）
//
// 缺陷：`execStep` 每一步对**同一列**做两次同步 SQLite 查询 ——
//   ① `executor.js:440` 的落点判据（再 `find(c => c.y === …)` 线性扫）；
//   ② `query_safe.fallRisk` 的坠落反射（`query_safe.js:235`）。
// 100 步 = 200 次同步查询，每次都是一个 prepare 好的语句 + 一次游标遍历，
// 而这两次问的是**完全相同的 (x,z)** —— 纯重复。
//
// 现在：①一次查询；②结果按列缓存（短时间内同一列不会变）；
// ③落点判据与 fallRisk 共用**同一份数组**（fallRisk 支持 `opts.column` 预取）。
// 失效是**精确的**：任何写 surf 的地方（扫描 / 导入 / 挖掉 / 换区块）只删它自己
// 动过的那一列 —— 因为缓存只有 1.5 秒寿命，粗粒度失效在这里纯属浪费。
// ═══════════════════════════════════════════════════════════════════

/** 列缓存：`dir\0x\0z` -> { at, rows }。 */
const COL_CACHE = new Map();

function colCacheKey(baseDir, x, z) {
    return `${baseDir}\u0000${x}\u0000${z}`;
}

/** 精确失效某一列的缓存（本文件内所有写 surf 的地方都会调它）。 */
function invalidateColumnCache(baseDir, x, z) {
    if (!COL_CACHE.size) return;
    COL_CACHE.delete(colCacheKey(String(baseDir), Math.floor(x), Math.floor(z)));
}

/**
 * 带短 TTL 的列查询（**执行层热路径**用它，不要直接调 columnSurfaces）。
 *
 * 为什么 TTL 是 1.5 秒而不是"永久"：她自己在挖/垫，地形会变；
 * 但一份 1.5 秒内的列数据对"这一步能不能站"足够新，而且真正的写入点
 * （writeColumn / forgetSurface / noteDugSurface / saveSurfaces / clearChunk）
 * 都会精确失效 —— TTL 只是兜住"别的进程改了库"这种看不见的写。
 *
 * @param {string} baseDir
 * @param {number} x @param {number} z
 * @param {{ttlMs?:number}} [opts]
 * @returns {Array<{y:number,t:number}>}
 */
export function columnSurfacesCached(baseDir, x, z, opts = {}) {
    const fx = Math.floor(x), fz = Math.floor(z);
    const ttlMs = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : COLUMN_CACHE_MS;
    if (!(ttlMs > 0)) return columnSurfaces(baseDir, fx, fz);
    const key = colCacheKey(baseDir, fx, fz);
    const now = Date.now();
    const hit = COL_CACHE.get(key);
    if (hit && now - hit.at <= ttlMs) return hit.rows;
    const rows = columnSurfaces(baseDir, fx, fz);
    // 缓存是加速，不是真相：条目超上限就整体丢弃（丢光只慢一次，不会无界增长）
    if (COL_CACHE.size >= COLUMN_CACHE_MAX) COL_CACHE.clear();
    COL_CACHE.set(key, { at: now, rows });
    return rows;
}

/** 清空列缓存（测试/换库用）。 */
export function clearColumnCache() {
    COL_CACHE.clear();
}

/**
 * 查一个盒子内的所有面。
 * @returns {Array<{x:number,z:number,y:number,t:number}>}
 */
export function boxSurfaces(baseDir, x0, z0, x1, z1, yMin = Y_MIN, yMax = Y_MAX) {
    const db = dbFor(baseDir);
    const rows = stmts(db).box.all(
        Math.floor(Math.min(x0, x1)), Math.floor(Math.max(x0, x1)),
        Math.floor(Math.min(z0, z1)), Math.floor(Math.max(z0, z1)),
        yMin, yMax);
    return rows;
}

// ★ R11 PERF-03 的一条**否定结论**（记在这里，免得下一个人再试一遍）：
//   试过把 plan3D / terrain_view 的面集装载从 `.all()` 换成 `StatementSync.iterate()`
//   （逐行回调，不物化整张行对象数组）。实测**慢约 2 倍**（19016 行：17.9ms vs 11.1ms），
//   因为迭代器每行都要走一次 JS 迭代协议并分配一个行对象，而 `.all()` 是原生批量装配。
//   这两个函数是"每轮/每次感知都要跑"的热路径，主线程占用优先 ⇒ **不采用 iterate**，
//   实测数据见 docs/audit-r11/fix-terrain-perf.md §4。

/** 把一组盒子参数夹成整数闭区间（surfExtent / surfGrid 共用，口径必须一致）。 */
function boxArgs(opts = {}) {
    const fx = [opts.x0 ?? -30000, opts.x1 ?? 30000].map((v) => Math.floor(Number(v) || 0));
    const fz = [opts.z0 ?? -30000, opts.z1 ?? 30000].map((v) => Math.floor(Number(v) || 0));
    return {
        xMin: Math.min(fx[0], fx[1]), xMax: Math.max(fx[0], fx[1]),
        zMin: Math.min(fz[0], fz[1]), zMax: Math.max(fz[0], fz[1]),
        yMin: Math.floor(opts.yMin ?? Y_MIN), yMax: Math.floor(opts.yMax ?? Y_MAX),
    };
}

/**
 * 盒子内地形的 bbox 与行数 —— **一次 SQL 聚合**，不物化任何行。
 *
 * 为什么单独暴露：调用方（面板地形接口）要先知道"这次有多大"再决定
 * 传不传、用什么 LOD；这跟"把行读出来再算 min/max"是两件事。
 *
 * @param {string} baseDir
 * @param {{x0?:number,z0?:number,x1?:number,z1?:number,yMin?:number,yMax?:number}} opts
 * @returns {{count:number, x0?:number,x1?:number,z0?:number,z1?:number,y0?:number,y1?:number}}
 */
export function surfExtent(baseDir, opts = {}) {
    return extentOf(stmts(dbFor(baseDir)), boxArgs(opts));
}

/** surfExtent 的实现体（surfGrid 复用，避免把已夹好的区间再夹一次）。 */
function extentOf(st, b) {
    const r = st.boxExtent.get(b.xMin, b.xMax, b.zMin, b.zMax, b.yMin, b.yMax);
    const n = Number(r?.n ?? 0);
    if (!n) return { count: 0 };
    return { count: n, x0: r.x0, x1: r.x1, z0: r.z0, z1: r.z1, y0: r.y0, y1: r.y1 };
}

/**
 * 把盒子内的 surf 面**一次遍历**写成定长整型数组（面板"加载地形"的唯一读路径）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 为什么必须重写（R11 PERF-01，实测结论）：
 *   旧路径 = `boxSurfaces()`（`box.all()` 把命中行全物化成 JS 对象，
 *   `mode=full` 时等于全表，~100B/行）+ **三次遍历**（①算 bbox ②LOD 过滤 ③填数组）
 *   + base64 放大 1.33 倍 ⇒ 峰值约原始行数据的 3~4 倍，且整段跑在 agent 主线程，
 *   点一次"加载"就可能心跳超时 → 断线重连。
 *
 * 现在的口径：
 *   1. bbox / 行数交给 SQL 聚合（`boxExtent`）；
 *   2. LOD 在 SQL 里过滤（`boxKept` 给出**精确**行数，一次分配，无扩容拷贝）；
 *   3. 按 (x,z,y) 主键**分页边读边写**（每页固定行数，页间 `setImmediate` 让出事件循环）；
 *   4. 行数超过 `maxRows` 就自动抬 LOD（≤8），抬到头还超就**明确拒绝**并给出原因。
 *
 * 返回的 `pos`/`types` 是 typed array，调用方自己决定怎么传（base64 / 二进制）。
 * 坐标一律是**相对 bbox 原点**的整型偏移（与原实现逐字节等价），`origin` 给绝对值。
 *
 * @param {string} baseDir
 * @param {{x0?:number,z0?:number,x1?:number,z1?:number,yMin?:number,yMax?:number,
 *          lod?:number,maxRows?:number}} opts
 * @returns {Promise<{ok:true,bbox:{x0:number,x1:number,z0:number,z1:number,y0:number,y1:number},
 *   origin:number[],dtype:'int16'|'int32',count:number,lod:number,lodEscalated:boolean,
 *   pos:Int16Array|Int32Array,types:Uint8Array}
 *   | {ok:false,reason:string,count?:number}>}
 */
export async function surfGrid(baseDir, opts = {}) {
    const b = boxArgs(opts);
    const db = dbFor(baseDir);
    const st = stmts(db);

    const ext = extentOf(st, b);
    if (!ext.count) return { ok: false, reason: 'no_terrain_data', count: 0 };

    // bbox 用**全量行**算（不受 LOD 影响），保证加 LOD 后取景范围不跳
    const bbox = { x0: ext.x0, x1: ext.x1, z0: ext.z0, z1: ext.z1, y0: ext.y0, y1: ext.y1 };
    // 坐标跨度决定整型宽度（跨度过 int16 会溢出）
    const spanMax = Math.max(bbox.x1 - bbox.x0, bbox.z1 - bbox.z0, bbox.y1 - bbox.y0);
    const dtype = spanMax < 32760 ? 'int16' : 'int32';

    const maxRows = Math.max(1, Math.floor(opts.maxRows ?? SURF_GRID_MAX_ROWS));
    const wantLod = Math.min(Math.max(Math.floor(Number(opts.lod)) || 1, 1), 8);

    // LOD 过滤后的精确行数；超上限就抬 LOD（抬到 8 还超就拒绝，别把主线程拖死）
    const keptCount = (lod) => Number(st.boxKept.get(
        b.xMin, b.xMax, b.zMin, b.zMax, b.yMin, b.yMax,
        bbox.x0, lod, bbox.z0, lod)?.n ?? 0);
    let lod = wantLod;
    // ★ 分配策略（为什么不是"永远先精确计数"）：
    //   LOD ≥ 1 时"保留行数"**永不超过总行数**，所以 `total <= maxRows` 时
    //   直接用总行数当上界分配一定安全 —— 省掉一次全表级 COUNT（36 万行实测 ~1/3 耗时）。
    //   只有"总行数超上限"才需要逐个 LOD 试算；那时反正要抬 LOD，多一次聚合是应该的。
    let n;
    let exact = false;
    if (ext.count <= maxRows) {
        n = ext.count;                       // 上界（填完再用 subarray 截断）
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
    // 切片宽度：让"每片物化的行数"≈ SURF_PAGE_ROWS。
    // 密度用"平均每列几个 y 面"估（total / 列数），估偏也只是物化多一点，不会错。
    const zCols = Math.max(1, bbox.z1 - bbox.z0 + 1);
    const avgY = Math.max(1, n / (Math.max(1, bbox.x1 - bbox.x0 + 1) * zCols));
    const sliceW = Math.max(1, Math.min(1024, Math.floor(SURF_PAGE_ROWS / (avgY * zCols)) || 1));
    let i = 0;
    for (let xs = bx0; xs <= bbox.x1 && i < n; xs += sliceW) {
        const xe = Math.min(bbox.x1, xs + sliceW - 1);
        const rows = st.boxPage.all(xs, xe, bz0, bbox.z1, by0, bbox.y1);
        for (const r of rows) {
            // LOD 只按 (x,z) 取样，保留该列**所有** y —— 垂直细节不能丢
            if ((r.x - bx0) % lod !== 0 || (r.z - bz0) % lod !== 0) continue;
            if (i >= n) break;      // 上界分配时这里就是真正的上限（防越界）
            rawPos[i * 3] = r.x - bx0;
            rawPos[i * 3 + 1] = r.y - by0;
            rawPos[i * 3 + 2] = r.z - bz0;
            rawTypes[i] = r.t;
            i += 1;
        }
        // ★ 每片让出一次事件循环：这是 agent 主线程，心跳 / 1 Hz 状态不能被按住
        await new Promise((resolve) => { setImmediate(resolve); });
    }

    return {
        ok: true, bbox, origin: [bx0, by0, bz0], dtype,
        count: i, lod, lodEscalated: lod !== wantLod, sliceW,
        // 上界分配时把尾巴截掉（subarray 不拷贝，byteOffset/byteLength 仍对得上）
        pos: exact ? rawPos : rawPos.subarray(0, i * 3),
        types: exact ? rawTypes : rawTypes.subarray(0, i),
    };
}

/** 某格有没有表面记录（= 那个位置有可站立面）。 */
export function hasSurface(baseDir, x, y, z) {
    const db = dbFor(baseDir);
    const hit = stmts(db).at.get(Math.floor(x), Math.floor(z), Math.floor(y));
    return !!hit;
}

/** 统计（给诊断用）。 */
export function stats3d(baseDir) {
    const db = dbFor(baseDir);
    const s = stmts(db);
    const out = { cells: s.cnt.get().n, chunks: s.chunks.get().n };
    return out;
}

/**
 * 批量写入可站立面（给 .mca 导入用）。
 *
 * 与 scanSphere 的区别：scanSphere 从实时世界扫，这里从磁盘存档读。
 * 两者写同一张表，所以"导入的远距离地形"和"她走过扫的地形"能无缝拼起来。
 *
 * @param {string} baseDir
 * @param {Array<{x:number,z:number,y:number,t:number}>} cells
 * @param {{source?:string}} opts
 * @returns {{cells:number, chunks:number}}
 */
export function saveSurfaces(baseDir, cells, opts = {}) {
    if (!cells || !cells.length) return { cells: 0, chunks: 0 };
    const db = dbFor(baseDir);
    const s = stmts(db);
    const touched = new Map();

    db.exec('BEGIN');
    try {
        for (const c of cells) {
            s.ins.run(c.x, c.z, c.y, c.t);
            invalidateColumnCache(baseDir, c.x, c.z);   // PERF-04：写过的列要精确失效
            const k = colKey(Math.floor(c.x / 16), Math.floor(c.z / 16));
            touched.set(k, (touched.get(k) ?? 0) + 1);
        }
        registerChunks(s, touched, Date.now());
        db.exec('COMMIT');
    } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        return { cells: 0, chunks: 0, error: e.message };
    }

    return { cells: cells.length, chunks: touched.size };
}

/**
 * 只清一个区块在本库里的面（重导入前用，避免旧数据残留）。
 */
export function clearChunk(baseDir, cx, cz) {
    const db = dbFor(baseDir);
    db.prepare('DELETE FROM surf WHERE x BETWEEN ? AND ? AND z BETWEEN ? AND ?')
        .run(cx * 16, cx * 16 + 15, cz * 16, cz * 16 + 15);
    db.prepare('DELETE FROM chunk_index WHERE cx = ? AND cz = ?').run(cx, cz);
    // PERF-04：整块删除 ⇒ 这一块里 256 列的缓存全部失效
    for (let x = cx * 16; x < cx * 16 + 16; x++) {
        for (let z = cz * 16; z < cz * 16 + 16; z++) invalidateColumnCache(baseDir, x, z);
    }
}

/**
 * 记一次"这里走不通"（失败记忆）。
 *
 * 为什么是"记录"而不是"删除地形"：
 *   删掉地形数据的话，下一轮 scanSphere 会把它原样写回来 → 无限循环。
 *   本函数只记"这里走过失败"，地形数据不动 → 扫描不会覆盖，规划器读它来加价。
 *
 * @param {string} baseDir
 * @param {number} x @param {number} y @param {number} z
 * @param {{now?:number}} opts
 */
export function recordFail(baseDir, x, y, z, opts = {}) {
    const db = dbFor(baseDir);
    stmts(db).failIns.run(Math.floor(x), Math.floor(z), Math.floor(y), opts.now ?? Date.now());
    invalidateFailCache(baseDir);     // PERF-03：刚记下的失败点下一轮必须看得见
}

/**
 * 读全部失败记忆（规划器用来给这些格子加价）。
 *
 * 返回 Map<"x,y,z", hits>。过期的不返回：
 * 地形会被她自己改动，一个 10 分钟前的失败不该永久封锁。
 *
 * @param {string} baseDir
 * @param {{ttlMs?:number, now?:number}} opts
 */
export function readFails(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const key = String(baseDir);
    // ★ R11 PERF-03：短 TTL 缓存。
    //
    // 规划**每轮**都 readFails；walkTo 一轮可能只花 100ms，而 10 分钟 TTL 意味着
    // 这一秒内同一份结果会被读几十次（每次一条 SQL + 一组行对象）。
    // 缓存 3 秒：跨越"规划 + 执行 10 步"的那一两轮，命中率最高而新鲜度影响最小。
    //
    // 什么时候**不**缓存：调用方显式给了 `now`（测试/回放要对时间点精确），
    // 或显式 `cacheTtlMs: 0`。写入侧（recordFail/clearFail/pruneFails）会失效缓存，
    // 所以"刚记下的失败点下一轮一定看得见"。
    const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) ? Number(opts.cacheTtlMs) : FAIL_READ_CACHE_MS;
    const useCache = cacheTtlMs > 0 && opts.now === undefined;
    if (useCache) {
        const hit = FAIL_CACHE.get(key);
        if (hit && hit.ttlMs === ttlMs && now - hit.at <= cacheTtlMs) return hit.map;
    }
    const db = dbFor(baseDir);
    // TTL 在 SQL 里过滤（走 idx_fail_last_at），不再整表捞出来在内存里筛
    const rows = stmts(db).failLive.all(now - ttlMs);
    const out = new Map();
    for (const r of rows) {
        if (now - r.last_at > ttlMs) continue;   // 双保险：时钟漂移时仍以内存判断为准
        out.set(`${r.x},${r.y},${r.z}`, r.hits);
    }
    if (useCache) FAIL_CACHE.set(key, { at: now, ttlMs, map: out });
    return out;
}

/** fail 读取结果缓存（PERF-03）：`dir` -> { at, ttlMs, map }。 */
const FAIL_CACHE = new Map();

/**
 * 失效 fail 读取缓存。
 *
 * 不传 baseDir = 全部失效（测试清场用）。任何写 fail 表的地方都必须调它，
 * 否则会出现"刚记的失败点规划看不见"（下一轮又给同一条路 → 原地循环）。
 */
export function invalidateFailCache(baseDir) {
    if (baseDir === undefined) FAIL_CACHE.clear();
    else FAIL_CACHE.delete(String(baseDir));
}

/**
 * 读一个盒子内的失败记忆（面板诊断可视化用）—— **SQL 端过滤 + LIMIT**。
 *
 * ★ R11 PERF-05：原来面板侧写的是 `readFails(dir, { ttlMs: Infinity })`，
 *   也就是"把整张 fail 表读进内存拼成 Map，再线性扫到 3000 条为止"。
 *   fail 表只增不清时，每刷新一次地图就是一次 O(全表)——**先全表再截断是纯浪费**。
 *   这里把 TTL / bbox / LIMIT 全交给 SQL（走 idx_fail_last_at），
 *   并且 TTL 是**有限值**（诊断要看历史，但"历史"不该等于"永远"）。
 *
 * @param {string} baseDir
 * @param {{x0?:number,z0?:number,x1?:number,z1?:number,ttlMs?:number,limit?:number,now?:number}} opts
 * @returns {Array<{x:number,y:number,z:number,hits:number}>}
 */
export function readFailsInBox(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 30 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const limit = Math.max(1, Math.min(Math.floor(Number(opts.limit) || FAIL_BOX_LIMIT), FAIL_BOX_LIMIT));
    const b = boxArgs(opts);
    const db = dbFor(baseDir);
    const rows = stmts(db).failBox.all(now - ttlMs, b.xMin, b.xMax, b.zMin, b.zMax, limit);
    return rows.map((r) => ({ x: r.x, y: r.y, z: r.z, hits: r.hits || 1 }));
}

/**
 * ★★ 2026-11-03（t35 打点定位）：**挖掉一格后局部更新 surf 表**。
 *
 * 为什么必须做（真机证据）：
 *   `dig-through` 场景里她 `dig` **成功**了（`code=OK`），真实世界那格已经变成 air，
 *   但 `columnSurfaces` 读出来**仍然说那里是 SOLID** —— 库里没跟着变。
 *   于是下一轮规划看到的还是"墙没动"，反复挖同一个位置，
 *   挖完 4 格后库和现实彻底对不上 → `plan-fail` → **NO_PATH**。
 *
 * 为什么不能靠"整片重扫"：重扫是 O(半径³) 的块操作，每次挖都重扫太贵；
 * 而且实测**连重扫都救不了**（见 t35 报告：rescan 后仍 NO_PATH，因为重扫写回的是"顶面"，
 * 而她要的是"墙身被挖穿"这件事）。局部更新才是对的粒度。
 *
 * 语义：删掉 (x,y,z) 这一格的 surf 记录（它现在是空气，不再是"面"）。
 *
 * @param {string} baseDir
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @returns {number} 删掉的行数
 */
export function forgetSurface(baseDir, x, y, z) {
    try {
        const db = dbFor(baseDir);
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        const r = db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y = ?').run(fx, fz, fy);
        invalidateColumnCache(baseDir, fx, fz);   // PERF-04：这一列变了
        return Number(r?.changes ?? 0);
    } catch {
        return 0;      // 更新失败不许把挖矿本身带崩
    }
}

/** 挖掉 (x,y,z) 后，把**下面那格**登记成新的面（挖掉一层后新的落脚面）。 */
export function noteDugSurface(baseDir, x, y, z, t) {
    try {
        const db = dbFor(baseDir);
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        db.prepare('DELETE FROM surf WHERE x = ? AND z = ? AND y >= ?').run(fx, fz, fy);
        invalidateColumnCache(baseDir, fx, fz);   // PERF-04：这一列变了
        if (Number.isFinite(t)) {
            db.prepare('INSERT OR REPLACE INTO surf (x, z, y, t) VALUES (?, ?, ?, ?)')
                .run(fx, fz, fy - 1, t);
        }
        return true;
    } catch { return false; }
}

/**
 * 清掉过期的失败记忆（防止 fail 表无限增长）。
 *
 * 为什么需要显式清理：TTL 只在**读**的时候过滤，行本身一直在表里，
 * 表越大 `failLive` 的扫描代价越高。规划每轮都会 readFails，所以定期删一次。
 *
 * ★ R11 PERF-05：加**行数上限**兜底（`maxRows`，默认 `FAIL_MAX_ROWS`）。
 *   只靠 TTL 不够 —— 短时间内大量规划失败会把表顶到几十万行（TTL 之内的行不删），
 *   而 TTL 是"时间"不是"体量"。超过上限就按 `last_at` 淘汰最旧的。
 *   （这条兜底是"任何单点忘了 prune 也不会回到无界"的最后一道网。）
 *
 * @param {string} baseDir
 * @param {{ttlMs?:number, now?:number, maxRows?:number}} opts
 * @returns {number} 删掉的行数
 */
export function pruneFails(baseDir, opts = {}) {
    const ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    const now = opts.now ?? Date.now();
    const db = dbFor(baseDir);
    const st = stmts(db);
    let removed = Number(st.failPrune.run(now - ttlMs)?.changes ?? 0);
    const maxRows = Math.max(1, Math.floor(Number(opts.maxRows) || FAIL_MAX_ROWS));
    try {
        const total = Number(st.failCount.get()?.n ?? 0);
        if (total > maxRows) {
            removed += Number(st.failTrim.run(maxRows)?.changes ?? 0);
        }
    } catch { /* 兜底清理失败不影响主流程 */ }
    if (removed > 0) invalidateFailCache(baseDir);   // PERF-03：删过就必须让缓存失效
    return removed;
}

/**
 * 起一个**定期清 fail 表**的定时器 —— 这才是 `pruneFails` 的**生产接线**。
 *
 * ★ R11 PERF-05（这门禁盲区值得记下来）：
 *   `pruneFails` 早就写好、也有单测（`PASS pruneFails 删除过期行`），
 *   但**生产代码零调用者** ⇒ fail 表只增不清，`terrain3d.db` 随运行时长单调膨胀。
 *   单测覆盖的是"函数对不对"，不覆盖"有没有接线"——所以这里必须有个真实调用点。
 *
 * 口径：
 *   · `everyMs` 默认 5 分钟（不是每秒：清理是维护动作，不是热路径）；
 *   · 定时器 **unref**，绝不阻止进程退出（与 `board_server` 的清理器同一口径）；
 *   · `baseDirOrGetter` 允许传函数：bot 还没就绪时返回 null 即跳过这一轮。
 *
 * @param {string|(() => (string|null|undefined))} baseDirOrGetter
 * @param {{everyMs?:number, ttlMs?:number, maxRows?:number, quiet?:boolean}} opts
 * @returns {() => void} 停止函数（幂等）
 */
export function startFailPruner(baseDirOrGetter, opts = {}) {
    const everyMs = Math.max(1000, Math.floor(Number(opts.everyMs) || 5 * 60 * 1000));
    const ttlMs = Math.floor(Number(opts.ttlMs) || 10 * 60 * 1000);
    const maxRows = Math.max(1, Math.floor(Number(opts.maxRows) || FAIL_MAX_ROWS));
    const tick = () => {
        try {
            const dir = typeof baseDirOrGetter === 'function' ? baseDirOrGetter() : baseDirOrGetter;
            if (!dir) return;                       // bot 还没就绪：这一轮跳过
            const removed = pruneFails(dir, { ttlMs, maxRows });
            if (removed > 0 && !opts.quiet) {
                console.log(`[terrain3d] 定期清理失败记忆：删除 ${removed} 行`);
            }
        } catch (e) {
            // 清理失败绝不许把 agent 带崩（与 forgetSurface / noteDugSurface 同一口径）
            console.warn(`[terrain3d] 定期清理失败记忆出错（已隔离）：${String(e?.message ?? e)}`);
        }
    };
    const timer = setInterval(tick, everyMs);
    try { timer.unref?.(); } catch { /* 没有 unref 就算了 */ }
    let stopped = false;
    return () => {
        if (stopped) return;
        stopped = true;
        try { clearInterval(timer); } catch { /* 已停 */ }
    };
}

/** 清掉一条失败记忆（成功走到之后调用，避免误封锁）。 */
export function clearFail(baseDir, x, y, z) {
    const db = dbFor(baseDir);
    stmts(db).failClear.run(Math.floor(x), Math.floor(z), Math.floor(y));
    invalidateFailCache(baseDir);
}
