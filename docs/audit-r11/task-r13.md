# r13 收口任务说明（t31 原文）

> 本文件是任务正文。任务描述只指向本文件，避免超长 payload 触发 provider 400。
> 执行者：scribe。只读源码，唯一写入是 docs/。

## 背景

用户决定：**启动路径零门禁**。t30 已把 ACL 门禁从 `start-panel.ps1` 彻底移除，RCON 门禁降为一行警告，`harden-credentials-acl.ps1` 降级为「可选人工工具」。

这导致**已提交的文档与新行为矛盾**——必须清干净，否则下次有人读文档又会去跑那些手动步骤（用户明确反感这件事）。

## 要做四件事

### 1. 清理文档里所有「必做 / 前置」的错误指令

重点文件：`docs/audit-r11/fix-00-修复台账.md`

- §4.1「收紧 ACL —— **必做**，且要跑两次」→ 改为「**可选加固**（不跑不影响使用）」，并写清代价：会收掉未登记 SID、只收紧本仓库属局部修补（`E:\` 根仍给 `Authenticated Users:(M)`）、可能影响其它工具账户（沙箱 SID）。
- §4.2 RCON 轮换 → 标注「可选，建议但非必须」。
- 全篇搜索这些词，凡是指向「启动前必须先做」的表述一律改正：
  `-Apply`、`AllowUnprotected`、`门禁`、`必做`、`拒绝启动`、`逃生门`
- `fix-acl.md`、`fix-verify.md` 里同理。若与 t30 写的新叙事冲突，**以 t30 为准**（它是最新事实）。

### 2. 复核 t30 是否真清理干净（看代码 + grep，不信台账）

- `scripts/start-panel.ps1`：
  - 确无 ACL 门禁段、无 `-AllowUnprotectedAcl` / `-AllowUnprotectedRcon` / `-StrictAcl`、无 `[门禁]` 阻断、无对 `harden-credentials-acl` 的调用；
  - `param()` 应只剩 `[switch]$DryRun`；
  - RCON 判据接线仍在（`lib/rcon_exposure.ps1` 未删），但只警告不 exit。
- `scripts/provision.ps1` / `scripts/release.ps1`：确认无 ACL 相关调用。
- `scripts/tests/ops-regression.mjs`：确认断言已**反向改写**（不是删掉），即「start-panel 不再引用 harden」「RCON block 不再 exit 1 而是继续到 `[0/4]`」。这条要在报告里明确写「这是需求变更导致的契约变更」，避免后人误以为是有人改坏了。
- 全仓 grep 上述关键词，列出**剩余引用**并逐条判断合理性：脚本自身注释、测试、文档里的引用可以留；**启动路径里不允许**。
- 真跑一次 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun`，确认 exit 0 且输出无阻断字样。

### 3. 重跑全量证据（注意 CWD）

- `cd mindcraft && node tools/unit_all.mjs`（**必须在 mindcraft/ 下**，从仓库根跑会因相对路径全部 ENOENT）
- 根仓：`scripts/tests/ops-regression.mjs`、`scripts/tests/acl-regression.mjs`、`scripts/tests/compat-lock-unit.mjs`、`scripts/compose-gate.mjs`
- `cd web && npm run typecheck`
- `cd mindcraft && node tools/test_codes.mjs`

逐条贴结果行，不许只写「全绿」。

### 4. 台账加一节「r13：启动路径零门禁（用户决策）」

写给用户看，不是写给审计看。要包含：

- **为什么删**：发现问题的成本很低，把问题变成用户负担的成本很高；本机能交互账户只有 `zeh` 与 `Administrator`，**两个都是管理员**，ACL 对管理员无效；真正常见威胁（以 `zeh` 身份跑的恶意程序）ACL 一点用没有。
- **现在的行为**：双击 `启动面板.bat` 直接起，不检查任何东西、不问任何问题。
- **保留了什么**：`harden-credentials-acl.ps1` 作为可选体检工具，手动跑才有用，不跑完全正常。
- **敞着的风险**：`server\plugins` 对**非管理员**本机账户仍可写 ⇒ 可投 jar 以运营者身份执行代码。触发前提是「存在非管理员的本机账户」。当前不满足，所以可接受。
- **什么情况下该去收口**：将来若新增非管理员账户（家人/远程登录/新服务账户），跑一次 `harden-credentials-acl.ps1 -Apply`（或指向 provision 的指引）。

## 约束

- 只读源码（t30 是别人改的），唯一写入 `docs/`。
- 不跑 `-Apply` / provision / release / backup / restore-drill / compose-smoke。
- 不起容器，不启停面板（真机启停由 t30 做过并已留证）。
- 不 `git commit`。

## 产出

上述文档更新 + `docs/audit-r11/fix-verify.md` 追加「r13 复核」小节（含四态复核与全量证据）。
