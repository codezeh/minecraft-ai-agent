/**
 * service 层出口：所有域的**门面**从这里 re-export。
 *
 * ★ 为什么要有这个 barrel：调用方（controller、未来的面板接线）只 import 一处，
 *   将来域改名/拆文件不必改调用点。**但只导出门面** —— 不许在这里 re-export
 *   `registry.js` 的 register 系列给外部随意调用：注册只应该发生在 `logic/assemble.js`。
 *   （自测需要 register/describe 时，直接 import `./registry.js`，让"谁在用注册 API"一眼可查。）
 */

export { board } from './board.js';
export { terrain } from './terrain.js';
export { connection } from './connection.js';

export { describeRegistry, isRegistered } from './registry.js';
