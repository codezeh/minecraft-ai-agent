/**
 * 日志的唯一实现。
 *
 * 为什么单独放一个文件：`skills.log` 和（将来的）其它模块都要写日志，
 * 如果各写一份，"undefined 加固"这类细节就会分裂成两个真相。
 *
 * 加固的三点都是实测踩过的：
 * 1) `bot.output` 可能是 undefined —— `undefined + '文字'` 会静默产出
 *    "undefined文字"，把日志头污染成乱码（实测出现过）。
 * 2) `message` 可能是 undefined（调用方少传），同样会写出字面量 "undefined"。
 * 3) ★ R11 PERF-10：**写入侧原来没有上限**。
 *
 * 历史注记：这个文件曾经还提供 fail()/runSkill()/asBool()，
 * 用来把技能返回值统一成 { ok, code, message, data }。
 * 后来实测发现按 .code 分支的调用方是 0 个（code 在命令层就被丢掉了），
 * 于是回滚，只保留日志实现。规则见 docs/技能返回值契约.md
 */

/**
 * `bot.output` 的**硬上限**（字符数）。
 *
 * ═══════════════════════════════════════════════════════════════════
 * ★★ R11 PERF-10：为什么必须有一个数字，而不是"通常不会太长"
 *
 * 缺陷原貌：`logLine` 只有唯一一条实现 `bot.output += …`，**没有任何上限**。
 * 长动作（挖矿循环、逐格行走）每步都可能写一行 ⇒ 字符串按 O(n²) 反复拼接
 * 并整段复制；`bot.output` 本身还会被 `getBotOutputSummary()` 整段读出来，
 * 于是"一行日志"的成本随动作时长线性上升，总成本平方上升。
 *
 * 为什么是 64KB：技能输出里最长的是 9×9 ASCII 地图（~1000 字符）与
 * 结构化结果摘要，正常一次动作几十行、几 KB。64KB 是"正常用不到、
 * 出问题时也不会把进程拖死"的那一档 —— 而且它让**单次拼接的最大拷贝量**
 * 从"无界"变成 64KB 常数（约几十微秒）。
 *
 * 截断为什么是"头 1/4 + 尾 3/4"：日志的**头**（她在干什么）和**尾**
 * （最新、最接近失败现场）最有价值，中间那块重复度最高。
 * ═══════════════════════════════════════════════════════════════════
 */
export const MAX_LOG_CHARS = 64 * 1024;

/**
 * 触发生效的**软阈值**（= 2 × 硬上限）：超过它就截回 `MAX_LOG_CHARS`。
 *
 * ★ 为什么不是"每写一行就判一次"（这是实测出来的，不是想当然）：
 *   V8 的 `s += x` 用的是 rope（拼接树），追加本身是 O(1)，**不拷贝**；
 *   真正让它变成 O(n) 的是"把 rope 摊平"—— 也就是每次截断时的 slice。
 *   探针实测（`tmp/r11_terrain_perf_probe.mjs`，20000 行长日志）：
 *     · 每行都截断：**1314 ms**（每行 65µs，等于把 O(n²) 从拼接搬到了截断）；
 *     · 涨到 2× 上限才截断：与不加上限的耗时同量级（见验收数字）。
 *   所以上限要"硬"，但检查频率要有滞后：**稳态 ≤ 64KB，瞬时峰值 ≤ 128KB**，
 *   每增收 64KB 才付一次摊平成本 ⇒ 总成本仍是 O(n)，单次拷贝量是常数。
 */
const LOG_SOFT_LIMIT = MAX_LOG_CHARS * 2;

/**
 * 「头 1/4 + 尾 3/4」截断（`outcome.logLine` 与 `action_manager` 的模型输出截断共用）。
 *
 * 调用方注意：返回值长度 **≤ max**（省略标记本身也算在上限里），
 * 所以"先截断再判断是否超限"不会出现"截完仍然超"的二次循环。
 *
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function truncateHeadTail(text, max = MAX_LOG_CHARS) {
    const s = String(text ?? '');
    const limit = Math.max(16, Math.floor(Number(max) || MAX_LOG_CHARS));
    if (s.length <= limit) return s;
    const headLen = Math.floor(limit / 4);
    const tailLen = limit - headLen;
    // 标记按"最坏情况 20 位数字 + 固定文案"预留，避免为了精确而再算一遍长度
    const marker = `\n...[中间已省略 ${s.length - headLen - tailLen} 字符]...\n`;
    const tailBudget = Math.max(0, tailLen - marker.length);
    return s.slice(0, headLen) + marker + s.slice(s.length - tailBudget);
}

export function logLine(bot, message) {
    if (typeof bot.output !== 'string') bot.output = '';
    bot.output += (message === undefined ? '' : String(message)) + '\n';
    // ★ PERF-10：写入侧上限。放在这里而不是只依赖 `getBotOutputSummary()` 的
    //   `MAX_OUT` —— 那个是**读**的时候截断（给模型看的），而这里管的是
    //   **内存与拼接成本**：一次长动作期间 `bot.output` 不允许无限增长。
    //   阈值用 `LOG_SOFT_LIMIT`（2×），理由见该常量的注释（每行都截断会自己变成新热点）。
    if (bot.output.length > LOG_SOFT_LIMIT) {
        bot.output = truncateHeadTail(bot.output, MAX_LOG_CHARS);
    }
}
