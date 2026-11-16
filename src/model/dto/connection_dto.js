/**
 * connection 域的传输结构（DTO）。
 *
 * 背景（ADR-0002 §决策 3）：联机有两种形态 —— **局域网/本机直连** 与 **远程联机**。
 * service 层把"怎么连"抽象成接口，这里定义"对外怎么描述这件事"。
 * 两种形态共用同一套 DTO —— 这正是选 service 接口的意义：调用方不需要知道形态。
 */

/**
 * 部署形态。
 * · `local`  —— 面板与 MC 服务端在同一台机器（或同一台机器上的局域网直连）
 * · `remote` —— 服务端在别处，需要走远程通路
 *
 * @typedef {'local'|'remote'} DeploymentMode
 */

/**
 * 对"当前部署形态"的自描述（诊断/面板显示用，不参与任何协议）。
 *
 * @typedef {Object} DeploymentInfoDto
 * @property {DeploymentMode} mode 生效的形态
 * @property {string} source 这个结论是**从哪儿来的**（`env` / `config` / `default` / `explicit`）
 *   为什么要暴露：`mode` 一定有值，但"值从哪来"决定了排查方向（是配置文件没生效，还是环境变量覆盖了）。
 * @property {string} reason 人读的一句话解释（可直接贴面板/日志）
 * @property {string[]} warnings 配置自相矛盾时的告警（例如 mode=remote 但本机服务端只绑回环）
 * @property {string} impl 当前注册的实现名（例如 `connection/local`），便于一眼确认装配结果
 */

/**
 * 一次连接请求（远程形态才会真正用到；局域网形态下 host 就是本机地址）。
 *
 * @typedef {Object} ConnectionTargetDto
 * @property {string} host 主机名或 IP（**不要**在这里接受 `host:port` 的合串，分隔符解析属于 controller）
 * @property {number} port 1..65535
 * @property {string} [label] 人读标签（面板显示用，纯装饰，不参与协议）
 */

/**
 * 连接结果。
 * @typedef {Object} ConnectionResultDto
 * @property {boolean} ok
 * @property {DeploymentMode} mode 实际走的形态
 * @property {string} [detail] 失败原因（ok=false 时必有）
 */

export default {};
