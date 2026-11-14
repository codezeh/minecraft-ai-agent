/**
 * bots 路径的**最底层原语** —— 零依赖叶子模块（R9：拆掉 bot_paths ↔ world_store 的环）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 为什么单独拆出这个文件（2026-11-14，第九轮）
 *
 * R8 P2-5 把地图目录改成 `<bots>/<name>/worlds/<worldId>/<dimension>/map` 后，
 * `bot_paths.js` 需要 worldId 的**唯一真相**（`world_store.currentWorldId()`），
 * 于是 `bot_paths → world_store`；而 `world_store` 又需要 `botsRootOf` /
 * `boardDirOf` / `boardDirForWorld`，于是 `world_store → bot_paths`。两条边构成环。
 *
 * 那条环**当时是安全的**（两个模块顶层都只定义函数，没有任何 import 阶段读取
 * 对方导出值的语句），但它是**靠约定维持的**：任何一方将来在模块顶层加一行
 * `const X = otherThing()`，就会在某个 import 顺序下拿到 `undefined` 并抛错 ——
 * 而且只会在**一种**顺序下抛，另一种顺序全绿，属于最难查的那类偶发。
 *
 * 拆法：把 worldId **无关**的纯路径拼接（bots 根、板库目录）下沉到这里。
 *   · 本文件不 import 任何业务模块（只有 node 内置）⇒ 它永远不会是环的一环；
 *   · `world_store` 改为从本文件取那三个函数（它需要的本来就只是路径拼接）；
 *   · `bot_paths.js` 从本文件 import 后**原样 re-export**，调用方零改动。
 * 这样"worldId 唯一真相"的决策（R8 的取舍，仍然正确）完全没动，
 * 只是把"路径原语"和"存档 id"这两件事分开，环自然消失。
 * ═══════════════════════════════════════════════════════════════════
 */
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/** `mindcraft/` 包根 —— 本文件在 `mindcraft/src/agent/library/`，向上三级 */
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** 默认 bots 根：绝对路径，锚在包根，**不随 cwd 变化**（理由见 bot_paths.js 的长注释） */
const DEFAULT_BOTS_ROOT = resolve(PKG_ROOT, 'bots').replace(/\\/g, '/');

/**
 * **bots 根目录** —— 所有 `bots/<name>/…` 的共同前缀，**唯一可取处**。
 *
 * `MC_BOTS_ROOT` 优先（测试用它给每个进程独立的 bots 根，避免并行测试互删地标）；
 * 生产不设该变量，行为与以前逐字节一致。
 *
 * @returns {string} 绝对路径，形如 `E:/.../mindcraft/bots`，或 `MC_BOTS_ROOT` 给的值
 */
export function botsRootOf() {
    const override = process.env.MC_BOTS_ROOT;
    if (typeof override === 'string' && override.trim()) return override.trim();
    return DEFAULT_BOTS_ROOT;
}

/**
 * 任务板库目录（**旧位置**，全系统同一个板库）。
 *
 * 为什么是 `bots/_board`：06 §3 定的位置。下划线开头表示"不是某只 bot 的名字"，
 * 免得跟 `bots/<botName>/` 混。
 *
 * @returns {string} 形如 `<bots>/_board`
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
