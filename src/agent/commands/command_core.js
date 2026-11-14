/**
 * 命令识别的**叶子模块**（R10：环依赖拆解，与 `library/bot_paths_core.js` 同一手法）。
 *
 * 为什么单独一层：
 *   `containsCommand` 有两个消费者 —— `commands/index.js`（对外导出）和
 *   `conversation.js`（判断"别的 bot 发来的这句话是不是一条命令"，见 `_scheduleProcessInMessage`）。
 *   而 `commands/index.js` 又必须 import `actions.js`（actionsList）与 `queries.js`（queryList）来汇总命令表，
 *   同时 `actions.js` 又要 import `conversation.js`（convoManager）。
 *   于是有了这条环：`commands/index → actions → conversation → commands/index`。
 *
 *   这类环的**性质**是"只复用了一个纯函数"（正则判定），两边并没有真的需要双向的行为调用。
 *   所以正确解法是把它下沉成叶子：`conversation → command_core ← commands/index`，谁也不欠谁。
 *
 * 本模块**不许** import 任何业务模块（它必须是叶子）。这不是洁癖：
 *   只要它将来 import 了 commands/ 或 conversation 里的任何东西，那条环就会原样长回来
 *   —— 而且是"看起来能跑"的环（两个模块顶层都只定义函数时，ESM 活绑定会兜住），
 *   只有在"某个模块顶层开始读对方导出值"的 import 顺序下才会炸。
 *   `tools/module_cycle_unit.mjs` 里有断言守着这一条。
 */

/**
 * 一条命令的**词法形状**：`!name` 或 `!name(arg1, arg2)`，
 * 参数只允许数字 / true / false / 双引号字符串。
 *
 * 注意：这里刻意保持与 R10 之前**逐字一致**（含 `[^"]*` 这类宽松处），
 * 因为 `parseCommandMessage` 的报错文案与"哪一段算命令"的边界都被下游依赖着。
 * 改这里等于改命令协议，要按协议变更处理，不能当重构顺手改。
 */
export const commandRegex = /!(\w+)(?:\(((?:-?\d+(?:\.\d+)?|true|false|"[^"]*")(?:\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|"[^"]*"))*)\))?/;
export const argRegex = /-?\d+(?:\.\d+)?|true|false|"[^"]*"/g;

/**
 * 消息里是否含一条命令；有则返回 `"!name"`，否则 `null`。
 *
 * 两套判据是有意的：
 *   · 玩家聊天 —— 只认「以命令开头」，避免「用 !buildPlatform 命令铺平台」这种句子被误当命令；
 *   · 模型输出 —— 允许「先说一句话，再另起一行给命令」，那是它的正常播报格式。
 *
 * @param {string} message
 * @param {{fromModel?: boolean}} [opts]
 * @returns {string|null}
 */
export function containsCommand(message, { fromModel = false } = {}) {
    // ★ R10：这里原来有一句 `if (commandMatch.index === 0 && trimmed === text.trimStart())`，
    //   两项都与前一行已算过的 `trimmed` 同名同值（trimStart 是纯函数）——保留语义、去掉重复计算。
    const text = String(message ?? '');
    const trimmed = text.trimStart();
    const commandMatch = trimmed.match(commandRegex);
    if (!commandMatch) return null;
    if (fromModel) return "!" + commandMatch[1];
    // 玩家聊天：命令必须**从第一个非空白字符**开始（index 是相对 trimmed 的，所以只判 0 即可）
    if (commandMatch.index === 0) return "!" + commandMatch[1];
    return null;
}
