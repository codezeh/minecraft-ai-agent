/**
 * 身份相关的**协议常量**（叶子模块，不 import 任何业务代码）。
 *
 * ★ 为什么单独一个文件（2026-11-17）：
 *   面板消息的发言人标识（PANEL_SOURCE）原来定义在 `agent/agent.js` 里，
 *   而 `agent/mindserver_proxy.js` 要用它 ⇒ proxy → agent 的 import，
 *   于是与 agent.js → mindserver_proxy.js 形成**循环依赖**（module_cycle_unit 立刻红）。
 *
 *   放这里之后两边都从叶子取，环消失。
 *   这也是 ADR-0002 的分层意图：常量属于 model 层，谁都能 import 它，它不 import 谁。
 */

/**
 * 面板消息的**发言人标识**。
 *
 * 为什么不能用真实游戏名：那样她会以为你就在服务器里，去 `!goToPlayer("你")`、
 * 甚至说「你不在服务器里呀」——实测日志里就出现过这种误判。
 * 为什么它不可能是 MC 玩家名：中文 + 玩家名只允许 [A-Za-z0-9_]，天然不会撞名。
 */
export const PANEL_SOURCE = '面板';
