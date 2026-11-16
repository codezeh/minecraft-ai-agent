/**
 * federation 域的 **controller**（协议适配层）。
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
 * 负责的事件：`federation:grant-issue`、`federation:grant-revoke`、`federation:grant-list`、`federation:card-accept`、`federation:card-list`、`federation:relations-since`、`federation:relations-push`、`federation-status`、`events:since`、`events:stats`
 */

export function registerFederationController(socket, deps) {
    const {
        federationAcceptCard, federationIssueGrant, federationListCards, federationListGrants,
        federationRelationsPush, federationRelationsSince, federationRevokeGrant, federationStatus,
        normalizeEmitArgs, readEventsSince, readEventsStats, requirePanel, safeFederationCall, sourceIpOf,
        takeToken,
    } = deps;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        // ---- 阶段 4 联邦（t1 接线）：访问凭证 / 名片 / 关系增量 / 只读视图 ----
        //
        // 全部 requirePanel：这些动作会**签出能进服的凭证**、**钉住对端公钥**（TOFU），属管理面。
        // 每个事件**独立限流桶**（label = 事件名）：不给"一个桶刷全表"的机会（同 takeToken 的口径）。
        // 统一走 safeFederationCall：实现抛错翻成 reason:'internal'，不许把异常抛进 socket.io 回调。
        const fedCtx = () => ({ sourceIp: sourceIpOf(socket) });
        const fedOn = (event, capacity, run) => {
            socket.on(event, (...raw) => {
                // 面板可能用 emit(ev, cb)（payload 是函数）或 emit(ev, payload, cb) —— 归一后再判
                const { payload, callback } = normalizeEmitArgs(raw[0], raw[1]);
                const cb = typeof callback === 'function' ? callback : () => { };
                if (!requirePanel(event, cb)) return;
                if (!takeToken(socket, event, capacity, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
                cb(safeFederationCall(event, () => run(payload, fedCtx())));
            });
        };
        fedOn('federation:grant-issue', 5, federationIssueGrant);
        fedOn('federation:grant-revoke', 10, federationRevokeGrant);
        fedOn('federation:grant-list', 20, federationListGrants);
        fedOn('federation:card-accept', 10, federationAcceptCard);
        fedOn('federation:card-list', 20, federationListCards);
        fedOn('federation:relations-since', 30, federationRelationsSince);
        fedOn('federation:relations-push', 20, federationRelationsPush);
        // 面板只读视图（grants 不含 token/hash；identity-status 的旧字段形状一个没动）
        fedOn('federation-status', 30, federationStatus);
        // 面板只读：events 时间线 / kind 统计（复用 fedOn 的闸门 + 独立桶 + 异常兜底 + arg 归一）
        fedOn('events:since', 30, readEventsSince);
        fedOn('events:stats', 20, readEventsStats);
    }
}
