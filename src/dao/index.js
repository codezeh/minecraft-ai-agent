/**
 * dao 层出口。
 *
 * ★ 只 re-export 各域 DAO 的**数据动作**。不要在这里 re-export 数据库驱动/连接工厂：
 *   连接由装配点创建并注入（`handle`），DAO 不持有全局单例 —— 单例会让"测试里连到生产库"
 *   这种事变成可能（本仓的存档/板库都是真数据，出一次就是事故）。
 */

// P2 起 board DAO 的实体在 `./board.js`（`board_dao.js` 只是同一份的兼容 re-export）。
// P3 收口时把这一行直接改成 `./board.js` 并删掉兼容文件。
export { queryJobRows, findJobs, countJobsByState, JOB_COLUMNS } from './board_dao.js';
