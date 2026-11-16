/**
 * board 域 DAO —— **兼容出口**（P1 骨架期文件名，P2 起实体在 `./board.js`）。
 *
 * ══ 为什么这个文件还在 ══
 * P1（t32）建骨架时 board DAO 叫 `board_dao.js`，里面只有**签名占位**（抛
 * `NotImplementedError`），并被 `dao/index.js` re-export。P2 收口时按任务书把 SQL
 * 落到了 `src/dao/board.js`。为了让"一个域一个 DAO 模块"这条**只有一处真相**成立：
 *   · 实体（SQL + 数据动作）**只在 `board.js`**；
 *   · 本文件**只做 re-export**，不再写任何 SQL、也不再新增函数。
 *
 * ★ 不在这里留"第二份实现/第二份 SQL"：两份 SQL 必然漂移，而漂移的表现是
 *   "某条查询在新层修了、老层没修" —— 本仓有过 `chests.json` 与 `flow_store` 两份账本并存的先例。
 *
 * ★ 也别在这里加"兼容包装"（比如把参数顺序换一下）：那会让 `dao/index.js` 的调用方
 *   与 `board.js` 的调用方看到**两套语义**。P3 收尾时应把 `dao/index.js` 直接指向
 *   `./board.js`，然后删掉本文件（那时才是真正没有第二个名字）。
 */

export * from './board.js';
export { default } from './board.js';
