/**
 * system 域的 **controller**（协议适配层）。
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
 * 负责的事件：`get-profiles`、`get-profile`
 */

export function registerSystemController(socket, deps) {
    const { readProfileFile, readProfilesList } = deps;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        // ---- 配置向导：profile 列表 / 读取（纯文件操作，不涉及 agent）----
        // ★ P2-6：两个入口都是**管理面**（profile 里有 api/model/permissions）；实现见模块级 readProfilesList/readProfileFile。
        socket.on('get-profiles', (callback) => {
            readProfilesList(socket, callback);
        });

        // 读单个 profile 全文（前端"选 profile 即填表单/创建 agent"要用）
        socket.on('get-profile', (file, callback) => {
            readProfileFile(socket, file, callback);
        });
    }
}
