/**
 * session 域的 **controller**（协议适配层）。
 *
 * ── 这一层放什么 ──────────────────────────────────────────────────────
 * 协议（socket 事件）进来 → 解析/校验 → 调能力 → 组装回执。**不写业务**。
 *
 * ── 本文件在 P1 阶段的真实状态（诚实说明）─────────────────────────────
 * P1 是 **move-only**：下面这些处理器是**从 `mindcraft/mindserver.js` 的
 * `io.on('connection')` 里整段搬来的，一个字符都没改**（含注释与缩进）。
 * 业务逻辑**尚未**下沉到 service/logic —— 那属于 P2/P3。
 * 所以"只做协议适配"是**这一层的目标与边界**，不是它今天已经达到的水平。
 *
 * ── 为什么外面套一个裸块 `{ … }` ─────────────────────────────────────
 * 原代码在 `io.on('connection')` 里是 8 空格缩进。裸块让搬过来的正文
 * **保持原缩进**，这样 `sha256` 可以与拆分前逐字节比对（见台账
 * `docs/audit-r11/fix-probe-rest.md` 的「P1 controller 拆分」小节）。
 * 不要"顺手"把它缩进到 4 空格 —— 那会让等价性证明失效。
 *
 * ── 依赖怎么来的 ──────────────────────────────────────────────────────
 * 历史目录（`src/mindcraft/**`）**不许**被 controller import（eslint
 * `no-restricted-imports` + ADR-0002）。所以本文件**不 import 任何业务实现**：
 * 需要的名字由装配点 `mindserver.js` 通过 `deps` 注入。
 * 这样这一层天然可以在离线单测里用假 deps 驱动。
 *
 * 负责的事件：（无：本文件不是事件注册器）
 */

export function createSession(socket, host) {
    const { ROLE_PANEL, knownAgentName, requirePanelRole, socketRole } = host;

    // ⚠️ 以下是从 mindserver.js **原样搬来**的正文（move-only）。
    //    裸块 + 原缩进 = 逐字节可对比，别改。
    {
        /**
         * ★★★ R6 #2：是不是**面板**连接。
         *
         * 旧判据（已废）：`!isAgentIdentity(socket) && handshake.auth?.token == null`
         *   —— 也就是「**没发** auth.token 就算面板」。可 agent 也可以不发、面板也可以发，
         *   所以只要换一种携带方式（query/header/cookie）就能换一个身份；
         *   这根本不是鉴权，是一条语义标签。报告的结论是：
         *   「同一个 bearer token 区分不了两类主体」。
         *
         * 新判据：**握手时出示的凭据种类**（见 auth_gate.js 的 credentialRole）。
         *   面板凭据（?token=/cookie）⇒ socket.data.role = 'panel'；
         *   agent 凭据（子进程 env 继承）⇒ 'agent'。
         *   `null`（未知）一律当「不是面板」：管理面事件要求**明确证明**自己是面板。
         *
         * @returns {boolean} 这条连接能不能签发/查看/解绑身份、能不能执行管理面动作
         */
        const isPanelConnection = () => socketRole(socket) === ROLE_PANEL;

        /**
         * ★★★ R6 #2：管理面事件的统一闸门。
         *
         * 「管理面」= 会 spawn/杀进程、关服、改别的 agent 的东西：
         *   server-status/start/stop/log、create-agent、destroy-agent、restart-agent、
         *   start-agent、stop-agent、stop-all-agents、set-agent-settings、listen-to-agents、shutdown。
         * 这些以前**全部只落在握手门后**，而握手门对面板与 agent 是同一道 ——
         * 于是一个被提示注入的 bot 就能关掉整台机器上的控制面、批量杀 bot、起新进程。
         *
         * 现在：只有 `role==='panel'` 的连接能进来；agent 连接一律拒绝并留日志，
         * 同时回一个 `control-denied`（面板页面据此能说清"这次为什么没生效"）。
         *
         * @param {string} event 事件名（只用于日志/回执）
         * @param {Function} [ack] 可选 ack（有 ack 的事件既回 control-denied 也回 ack）
         * @returns {boolean} 放行 = true
         */
        // 统一闸门已抽到模块级（requirePanelRole）：单测才能**离线**证明"拿不到面板角色 ⇒ 拒"，
        // 而不是靠读源码。行为与原来一字不差（同样的日志与 control-denied 回执）。
        const requirePanel = (event, ack) => requirePanelRole(socket, event, ack);

        /**
         * 只接受已注册的 agent 名；返回规范化名字或 null。
         * （不是"任意字符串"—— 否则可以拿它当路径拼接的入口去碰别的目录。）
         */
        // 判据只有一处：模块级 knownAgentName（P1-1 抽出去的投递实现也在用它）。
        const knownAgent = knownAgentName;

        // 五个控制事件的统一回执：客户端没传 callback 时**静默**（裸调用会抛 TypeError 打挂控制面）。
        const ackFn = (callback) => (payload) => {
            if (typeof callback !== 'function') return;
            try { callback(payload); } catch (e) {
                console.warn(`[mindserver] 控制事件回执失败（客户端可能已断开）：${e?.message ?? e}`);
            }
        };
        return { isPanelConnection, requirePanel, knownAgent, ackFn };
    }
}
