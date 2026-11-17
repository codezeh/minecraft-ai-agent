/**
 * 公频消息的**接话判据**（纯函数，叶子模块，不 import 任何业务代码）。
 *
 * ★ 为什么抽出来（2026-11-17）：
 *   原实现内联在 `agent.js` 的 `bot.on('chat')` 回调里，要验它必须**真起两只 bot、
 *   真有人在公频说话**。而离线服务器里没法"假装成玩家"（`say`/RCON 的消息源是 `Rcon`，
 *   走的是 whisper 路径，压根不到这条判据）。
 *
 *   抽成纯函数后可以离线穷举边界，比真机验证更可靠也更快。
 *   这也是 ADR-0002 的意图：判据是叶子，谁都能测，不用拖起整个世界。
 *
 * 语义（用户决策 ③：多 bot 时按名字路由）：
 *   · 只有一只 bot（无其他 agent 在线）⇒ **所有公频都接**（保持原行为，别让单机用户感觉变差）
 *   · 有多只 bot ⇒ 只接**消息里出现我名字**的（不区分大小写）
 *   · 名字为空 / 消息为空 ⇒ 不接（fail-closed，宁可漏接也不要抢话）
 */

/**
 * @param {object} p
 * @param {string} p.myName             我这只 bot 的名字
 * @param {string} [p.message]          公频消息正文
 * @param {number|boolean} [p.otherAgentsOnline] 其他在线 agent 数（>0 即多 bot）
 * @returns {boolean} 是否该接这条公频消息
 */
export function shouldRespondToPublicChat({ myName, message, otherAgentsOnline = 0 } = {}) {
    const multi = Number(otherAgentsOnline) > 0;
    if (!multi) return true;                      // 单 bot：全接（原行为）

    const me = String(myName ?? '').trim();
    const text = String(message ?? '');
    if (!me || !text) return false;               // 多 bot：信息不全就不接
    return text.toLowerCase().includes(me.toLowerCase());
}
