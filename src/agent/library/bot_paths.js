/**
 * 每只 bot 的磁盘路径 —— **唯一真相**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 为什么要有这个文件（2026-11-02）
 *
 * 同一个 map 目录拼接原来抄了 **11 遍**：
 *   `./bots/${bot.username || bot.entity?.name || 'agent'}/map`
 * 分布在 `commands/actions.js`（6 处）、`skills.js`（2 处）、
 * `mindserver_proxy.js`（2 处）、`map_query.js`（1 处）。
 * 谁改一次目录结构，就得改 11 个地方 —— 漏一个就是"她的记忆突然找不到了"。
 *
 * 这正是本项目反复出问题的根源（mode 列表三套、垫脚块四处、站立判据两份、
 * y 语义混用、斜杠白名单两张）。所以收到这里一份。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 为什么不放进 `composite_registry.js`（那里原本有一个 `mapDirOf`）：
 * `composite_registry` 显式 import 了 `flow_collect` / `flow_follow` / …，
 * 而这些流程又会 import `skills.js`；如果 `skills.js` 反过来 import
 * `composite_registry`，就是**循环依赖**。所以下沉到本文件（零依赖）。
 *
 * 本文件属下表中的"**不带前缀 = 基础设施**"（02 §5），
 * 与 `contract` / `step_runner` / `trace_bus` / `terrain3d` 同级。
 *
 * ★★ R8 P2-5（2026-11-14）：**下面"零依赖"那条理由被打破了一次，而且是必须打破的。**
 *   地图目录现在要带「存档 + 维度」，而存档 id 的**唯一真相**在
 *   `src/mindcraft/world_store.js`（`currentWorldId()`）—— 再造一个 id 来源
 *   （拿世界目录名、拿 settings 里的名字、拿哈希）正是本项目反复吃过的亏：
 *   两个来源一旦漂移，数据会安静地落到另一套目录下，谁也不报错。
 *   所以本文件 import 了 `world_store.js`，形成一条**双向边**（它本来就 import 本文件的
 *   `boardDirForWorld` / `botsRootOf`）。这条边是安全的：两个模块顶层都只定义函数，
 *   没有任何"在 import 阶段就读取对方导出值"的代码，绑定在调用时都已初始化。
 *
 *   为什么不用看起来更干净的"world_store 启动时反向注册 provider"：
 *   **agent 是独立子进程**（`process/agent_process.js` spawn 出来），它不 import
 *   mindserver，因此不会加载 `world_store.js`，provider 永远是空的 ⇒
 *   地图隔离只在"面板进程"里生效、在真正写地图的 agent 进程里**静默关闭**。
 *   所以这里选一条显式的双向边，而不是一个会在生产里静默失效的注入点。
 */

/**
 * **bots 根目录** —— 所有 `bots/<name>/…` 的共同前缀，**唯一可取处**。
 *
 * ★★★ 为什么需要它（2026-11-05，T17）：测试并发跑时会**互删对方的地标文件**。
 *   现场：`atom_classify_unit` 三路并行 —— 单跑 6/6 绿，三路并行时
 *   `写入=true/true` 但读回 `A=[] B=[]`（或读到别人的）。
 *   根因：所有测试都把地标写进**同一个** `bots/<agent>/memory/*.json`，
 *   而每个测试开跑先 `rmSync('bots/<agent>')` —— 三个进程互相删。
 *
 *   正解不是改目录结构，而是让**每个进程能有自己的 bots 根**：
 *   `MC_BOTS_ROOT=<临时目录>` 即可（测试用 `mkdtempSync` 指过去）。
 *   生产不设这个变量，行为与以前**逐字节一致**（默认仍是 `./bots`）。
 *
 * ★★★ 2026-11-08（R4 审计 t8）：默认值从 `'./bots'` 改成**锚在包根的绝对路径**。
 *   为什么：`'./bots'` 是 **cwd 相对**的 —— 同一个仓库因此长出了两个 bots 目录：
 *     · mindserver 以 `-WorkingDirectory <repo>\mindcraft` 启动 → 用 `mindcraft/bots`（**真实数据**）
 *     · 任何从仓库根起的进程 → 用 `<repo>/bots`（遗留：`_board` 的 user_version 还是 0，
 *       `shared` 表 0 行，早就不迁移了）
 *   结果是"任务板/机器人记忆到底在哪个库里"要靠猜，备份恢复到错库就静默回退到几个月前。
 *   锚到包根后，**从哪个目录启动都指向同一个 `mindcraft/bots`**，`<repo>/bots` 再也不会被写。
 *   `MC_BOTS_ROOT` 覆盖行为不变（测试仍能各自隔离）。
 *
 * @returns {string} 绝对路径，形如 `E:/.../mindcraft/bots`，或 `MC_BOTS_ROOT` 给的值
 */
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
// ★ R8 P2-5：worldId 的唯一真相（见文件头「第三条理由被打破了一次」）。
import { currentWorldId } from '../../mindcraft/world_store.js';

/** `mindcraft/` 包根 —— 本文件在 `mindcraft/src/agent/library/`，向上三级 */
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** 默认 bots 根：绝对路径，锚在包根，**不随 cwd 变化**（见下方 botsRootOf 的说明） */
const DEFAULT_BOTS_ROOT = resolve(PKG_ROOT, 'bots').replace(/\\/g, '/');

export function botsRootOf() {
    const override = process.env.MC_BOTS_ROOT;
    if (typeof override === 'string' && override.trim()) return override.trim();
    return DEFAULT_BOTS_ROOT;
}

/** 该 bot 的地形库目录（terrain3d / path_3d / scanSphere 都用它）。
 * `username`（已登录） → `entity.name`（登录瞬间可能还没有 username） → `'agent'`。
 */
function botNameOf(agentOrBot) {
    const bot = agentOrBot?.bot ?? agentOrBot;
    return bot?.username || bot?.entity?.name || 'agent';
}

/* ============================================================================
 * R8 P2-5：地图必须按 **存档（worldId）** 与 **维度（dimension）** 隔离
 *
 * 缺陷（已核实）：旧实现只拼 `<bots>/<name>/map`，于是
 *   · 同名 bot 在 A 存档与 B 存档里共用同一份 `terrain3d.db`；
 *   · 主世界与下界共用同一份库，而 `surf` 主键只有 (x, z, y) —— 主世界 (0,64,0)
 *     的地面会被下界同一坐标的扫描覆盖，规划器读到的其实是**另一个维度**的地形；
 *   · 换维度时没有任何东西提示"这份数据现在没有意义了"。
 *
 * 修法：路径里同时带 worldId 与 dimension，一个 (存档, 维度) 一个库目录：
 *     `<bots>/<name>/worlds/<worldId>/<dimension>/map`
 *   · worldId 取 `world_store.currentWorldId()`（唯一真相，不自己造 id 来源）；
 *   · dimension 取 `bot.game.dimension`（mineflayer 换维度时会更新它，所以**每次调用
 *     都要重新读**，不能缓存到 bot 上，否则换到下界还在读主世界的库）。
 *
 * 为什么不改 `surf` 主键（加 world/dimension 列）：
 *   库里已有生产数据，改主键要重建表 + 迁移；而"一个库只属于一个 (存档,维度)"
 *   把隔离前移到**文件**上，坐标空间天然不重叠，旧库一个字节都不用动。
 *   而且目录是"这个库属于哪个世界"**看得见**的地方（面板、诊断工具、备份都按目录走），
 *   加列只会把同一件事藏进 SQL 里。
 * ========================================================================== */

/**
 * 维度名归一：去 `minecraft:` 前缀、小写、只留 `[a-z0-9_]`；解析不出用 `unknown`。
 *
 * 为什么要有 `unknown` 兜底而不是报错：地图目录是**读路径**，抛异常会把整条
 * walkTo 带崩；而 `unknown` 是一个独立命名空间，绝不会和真实维度混在一起
 * （"看不见 ≠ 可以合并"正是本轮要修的病）。
 */
function normalizeDimension(raw) {
    let s = String(raw ?? '').trim().toLowerCase();
    if (s.startsWith('minecraft:')) s = s.slice('minecraft:'.length);
    s = s.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
    return s || 'unknown';
}

/**
 * 该 bot 当前所在维度（`overworld` / `the_nether` / `the_end` …）。
 *
 * @param {object} agentOrBot Agent 实例（带 `.bot`）或 bot 本身
 * @param {string} [explicit] 显式指定（测试/诊断用，优先级最高）
 * @returns {string}
 */
export function dimensionOf(agentOrBot, explicit) {
    if (typeof explicit === 'string' && explicit.trim()) return normalizeDimension(explicit);
    const bot = agentOrBot?.bot ?? agentOrBot;
    return normalizeDimension(bot?.game?.dimension ?? bot?.dimension);
}

/** 上一次解析出来的 worldId（按环境变量缓存：换存档 = 换进程，不必每次读 sidecar）。 */
let worldIdCache = { key: null, id: null };

const worldEnvKey = () => [process.env.MC_BOTS_ROOT, process.env.MC_WORLD_DIR, process.env.MC_SERVER_DIR]
    .map((v) => String(v ?? '')).join('|');

/**
 * 地图归属的存档 id —— 取不到就**不编**（返回 null，调用方退回旧路径）。
 *
 * @param {string} [explicit] 显式指定（测试用）
 * @returns {string|null}
 */
export function worldIdOfMap(explicit) {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    const key = worldEnvKey();
    if (worldIdCache.key === key) return worldIdCache.id;
    let id = null;
    try {
        // quiet：\"世界目录原本不存在\"这条告警属于启动流程（world_store 自己会打），
        // 不该在每次取地图路径时刷屏。
        id = currentWorldId({ quiet: true });
    } catch (e) {
        // sidecar 坏了（存在但读不出合法 id）时 world_store **故意**抛错、不重新生成。
        // 这里不吞原因：说清"地图退回旧路径"，绝不静默把两个存档并成一份库。
        console.warn(`[地图] 取不到存档 world_id（${String(e?.message ?? e)}），`
            + `本次退回旧路径 ${legacyMapDirHint()} —— 地图不会按存档隔离，请先修 world-id.json。`);
    }
    worldIdCache = { key, id };
    return id;
}

/** 告警用：旧地图目录的形状（不依赖 bot 名）。 */
function legacyMapDirHint() {
    return `${botsRootOf()}/<bot>/map`;
}

/** 进程内已处理过"旧地图迁移"的 (bot, worldId) —— 避免每次取路径都 stat 一遍。 */
const LEGACY_CLAIMED = new Set();

/**
 * ★ 旧地图迁移策略：**首次取新路径时，把 `<bots>/<name>/map` 复制过来并留认领标记**。
 *
 * 为什么是"复制"而不是"搬家"：
 *   ① 仓库里还有一批**按旧路径硬编码**的工具/基准（`bench_real_map.mjs`、
 *      `test_path3d.mjs`、`verify_y_semantics.mjs` 的默认 `bots/deepseek/map`）。
 *      搬家会让它们突然读到空库（"数据看着丢了"），而且它们不在本轮可改范围内；
 *      复制只增不减，最坏多占一份磁盘，不会制造"数据不见了"。
 *   ② 复制失败（磁盘满/被占用）时旧数据完好，回滚只是换个路径读。
 *
 * 为什么旧库只归**第一个**访问到的维度：
 *   旧库里主世界/下界的数据混在同一个坐标空间里，**无法事后分离**。
 *   把旧库同时复制进所有维度 = 把主世界地形当下去给下界的规划器用 ——
 *   比"下界暂时没有旧数据"危险得多（会规划出根本不存在的路）。
 *   所以：旧数据归首次访问的那个维度，落 `LEGACY-MAP-MIGRATED.json` 认领标记
 *   （写明来自哪、落到哪个维度、什么时候、复制了哪些文件），并在日志里明说。
 *   旧目录**一个字节都不删**，人工分离或回滚都还有原始数据。
 *
 * @param {string} name bot 名
 * @param {string} worldId 存档 id
 * @param {string} dimension 首次访问的维度
 * @param {string} newDir 新库目录
 */
function migrateLegacyMapOnce(name, worldId, dimension, newDir) {
    const claimKey = `${name}\u0000${worldId}`;
    if (LEGACY_CLAIMED.has(claimKey)) return;
    LEGACY_CLAIMED.add(claimKey);           // 先标记：即使复制失败，本进程也不再反复试

    const legacy = `${botsRootOf()}/${name}/map`;
    if (!existsSync(legacy)) return;         // 没旧数据：新装的 bot，什么都不用做
    if (existsSync(newDir)) return;          // 新库已经在了（跑过一次）：绝不覆盖

    const worldDataDir = `${botsRootOf()}/${name}/worlds/${worldId}`;
    const claimFile = `${worldDataDir}/LEGACY-MAP-MIGRATED.json`;
    if (existsSync(claimFile)) return;       // 已被别的维度认领过：不重复复制（见上）

    try {
        mkdirSync(newDir, { recursive: true });
        const copied = [], skipped = [];
        for (const ent of readdirSync(legacy, { withFileTypes: true })) {
            if (!ent.isFile()) continue;                 // 子目录不属于地形库
            const to = `${newDir}/${ent.name}`;
            if (existsSync(to)) { skipped.push(ent.name); continue; }
            // 主文件 + `-wal` / `-shm` 一起复制：只复制主文件会丢掉 WAL 里已提交的页。
            copyFileSync(`${legacy}/${ent.name}`, to);
            copied.push(ent.name);
        }
        mkdirSync(worldDataDir, { recursive: true });
        writeFileSync(claimFile, `${JSON.stringify({
            schema: 1,
            worldId,
            dimension,
            source: legacy,
            copied,
            skipped,
            migratedAt: new Date().toISOString(),
            note: '旧地图（无存档/维度隔离时代）已复制到上面 dimension 的库里；旧目录未删除。',
        }, null, 2)}\n`, 'utf8');
        console.log(`[地图] 旧地图已迁移：${legacy} → ${newDir}`
            + `（dimension=${dimension}，${copied.length} 个文件；旧目录保留未删）`);
    } catch (e) {
        // 失败不阻断：新库可能是空的，但旧数据**一个字节都没动**，修好磁盘后重启会重试。
        console.warn(`[地图] 旧地图迁移失败（旧数据仍在 ${legacy}，本次先用空库）：${String(e?.message ?? e)}`);
    }
}

/**
 * 该 bot 的地形库目录（terrain3d / path_3d / scanSphere / 面板取图都用它）。
 *
 * 形状：`<bots>/<name>/worlds/<worldId>/<dimension>/map`。
 * 取不到 worldId（sidecar 坏了）时**退回旧路径** `<bots>/<name>/map`：
 * 统一的世界 id 不存在时不编一个、也不把两个存档并成一份库 ——
 * 退回旧路径至少让"她还能用她原来的地图"，同时 `worldIdOfMap` 会明确告警。
 *
 * @param {object} agentOrBot Agent 实例（带 `.bot`）或 bot 本身
 * @param {{worldId?:string, dimension?:string}} [opts] 显式指定（测试/诊断用）
 * @returns {string} 形如 `E:/.../minecraft/bots/HEAVENZEH/worlds/w-2026.../overworld/map`
 */
export function mapDirOf(agentOrBot, opts = {}) {
    const name = botNameOf(agentOrBot);
    const worldId = worldIdOfMap(opts.worldId);
    if (!worldId) return legacyMapDirOf(agentOrBot);
    const dimension = dimensionOf(agentOrBot, opts.dimension);
    const dir = `${botsRootOf()}/${name}/worlds/${worldId}/${dimension}/map`;
    migrateLegacyMapOnce(name, worldId, dimension, dir);
    return dir;
}

/**
 * 旧版（无存档/维度隔离）的地图目录 —— **迁移来源**，也是取不到 worldId 时的退路。
 * 保留成显式函数，禁止再出现手拼 `bots/<name>/map`。
 */
export function legacyMapDirOf(agentOrBot) {
    return `${botsRootOf()}/${botNameOf(agentOrBot)}/map`;
}

/**
 * 该 bot 的数据根目录（记忆、历史、日志都挂在它下面）。
 *
 * @param {object} agentOrBot Agent 实例或 bot
 * @returns {string} 形如 `./bots/HEAVENZEH`
 */
export function botDirOf(agentOrBot) {
    return `${botsRootOf()}/${botNameOf(agentOrBot)}`;
}

/**
 * 任务板库目录（**全系统同一个板库，不属于任何一只 bot**）。
 *
 * 为什么是 `bots/_board`：06 §3 定的位置。下划线开头表示"不是某只 bot 的名字"，
 * 免得跟 `bots/<botName>/` 混。加这个函数是为了不让板库路径散落成第三处
 * （前面已经有 mapDir 抄 11 遍、mode 列表三套的教训）。
 *
 * @returns {string} 形如 `./bots/_board`
 */
export function boardDirOf() {
    return `${botsRootOf()}/_board`;
}

/**
 * 存档维度下的板库目录（ADR D6 阶段 3）：一个存档一个板库。
 * `boardDirOf()` 保留为**旧位置**（迁移前 + 只读观察工具仍在用），别删。
 *
 * @param {string} worldId 存档 id（由 `world_store.js` 生成/校验）
 * @returns {string} 形如 `<bots>/_worlds/w-20261112-1a2b3c4d/_board`
 */
export function boardDirForWorld(worldId) {
    return `${botsRootOf()}/_worlds/${worldId}/_board`;
}

export { botNameOf };
