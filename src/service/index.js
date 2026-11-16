/**
 * service 层出口：所有域的**门面**从这里 re-export。
 *
 * ★ 为什么要有这个 barrel：调用方（controller、未来的面板接线）只 import 一处，
 *   将来域改名/拆文件不必改调用点。**但只导出门面** —— 不许在这里 re-export
 *   `registry.js` 的 register 系列给外部随意调用：注册只应该发生在 `logic/assemble.js`。
 *   （自测需要 register/describe 时，直接 import `./registry.js`，让"谁在用注册 API"一眼可查。）
 *
 * ★ 部署形态判据（`./deployment.js`）也在这里出口：
 *   它是"选择器"的**判据部分** —— 合法值有哪些、这个值合不合法。
 *   选择动作本身（读配置 → 选 local/remote 实现 → 注册）必须在 `logic/assemble.js`：
 *   service 一旦 import logic 就形成反向依赖，双形态立刻退化成写死 local（lint 拦）。
 */

export { board } from './board.js';
export { terrain } from './terrain.js';
export { connection } from './connection.js';

export { describeRegistry, isRegistered } from './registry.js';

// 部署形态判据：合法值 / 结论来源 / 合法性判定（判据单一真源在 api/connection.js 的 zod 枚举）
export {
    DEPLOYMENT_MODES,
    DEPLOYMENT_MODE_VALUES,
    DEPLOYMENT_SOURCES,
    isDeploymentMode,
    describeDeploymentModes,
} from './deployment.js';
