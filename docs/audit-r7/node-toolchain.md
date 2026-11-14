# 第 5 项 Node 解析与版本检查 —— 回归断言与验收证据

范围：`scripts/lib/node_toolchain.ps1`（`Get-NodeCandidates` / `Resolve-NodeExe` / `Get-NpmCliPath`）
与 `scripts/start-panel.ps1` 里对它们的调用。

本轮（t2）只做三件事：**补回归断言、真跑取证、写这份证据**。
`node_toolchain.ps1` 与 `start-panel.ps1` 的 Node 相关改动**一行未改** ——
落地由 ops-gate 在 t1 完成，我复核后认为判据无缺陷（见 §4）。

改动文件：仅 `scripts/tests/ops-regression.mjs`（追加）。

---

## 1. 断言分两类

### A 组：行为证明（真 dot-source 判据库，喂真实文件系统与真 node.exe）

已落地（t1 期间写入，我复核保留）：

| 断言 | 做法 | 期望 |
|---|---|---|
| 候选里包含 `.tools\node*\node.exe` | 临时根造 `.tools/node-v22.0.0/node.exe` | 出现该路径 |
| 候选里包含 `.tools\node.exe` | 临时根造扁平布局 | 出现该路径 |
| 显式 Override 排第一位 | `-Override <tmp>\explicit-node.exe` | `candidates[0]` 就是它 |
| 解析出可用 node 且 major ≥ 22 | 真执行 `node --version` | `Ok=true, Major≥22` |
| 版本不够 ⇒ `Ok=false` 且 Reason 可照做 | `-MinMajor 999`（不可能满足） | `Ok=false`；Reason 含 `MC_NODE_EXE` 与 `Install Node.js 999+` |
| "存在但执行不了"的 node 被跳过 | `.tools\node.exe` 是 0 字节假文件 | 不选它，改用 PATH 上的真 node |
| npm CLI 从 node 兄弟目录解析 | 用真 node 路径 | 得到真实 `npm-cli.js` |
| 拿不到 npm CLI 时不编一个 | 给一个不存在的 node 路径 | 返回空/无效，不伪造路径 |

本轮新增（顺序契约，之前**没被钉住**）：

| 断言 | 喂的事实 | 期望 |
|---|---|---|
| **R7-5 [行为] 覆盖项（MC_NODE_EXE）永远是第一个候选** | `-Override` | `candidates[0]` 结尾是 `explicit-node.exe` |
| **R7-5 [行为] 覆盖项之后还有别的来源** | 同上 | 候选数 > 2（不是只有覆盖项） |
| **R7-5 [行为] PATH 上的 node 出现在候选里** | 真 `Get-Command node` | 其路径在候选表中 |
| **R7-5 [行为] 顺序为 覆盖 > PATH > .tools** | 同上 | `pathIdx=1` 且 `.tools` 的首次出现下标 > `pathIdx` |
| **R7-5 [行为] 本机 PATH 无 node ⇒ 明确 FAIL 而不是静默跳过** | PATH 清空 | 无法断言顺序时**报红**，不当作通过 |
| **R7-5 [行为] PATH 清空后仍能从 .tools 给出候选（降级可用，且只剩覆盖项+.tools）** | `$env:PATH=''` | 恰好 3 条：覆盖项 + 两种 .tools 布局 |

序号为什么重要：第 5 项要根治的是"静默用错 node"。如果 `.tools` 抢到 PATH 前面，
`Resolve-NodeExe` 会用旧版本（或干脆执行不了）的 node 而**不报错** —— 这正是原始缺陷的形态。
之前只断言了"覆盖项第一"和".tools 都在列表里"，**相对顺序没被钉住**，本轮补上。

实测（真 PowerShell，本机）：

```
PASS R7-5 [行为] 候选顺序探针在真 PowerShell 下出结论 → status=0
PASS R7-5 [行为] 覆盖项（MC_NODE_EXE）永远是第一个候选 → ["explicit-node.exe","node.exe","node.exe","node.exe"]
PASS R7-5 [行为] 覆盖项之后还有别的来源（候选不止一条） → 候选数=4
PASS R7-5 [行为] PATH 上的 node 出现在候选里 → path_node=D:\\Node\\node.exe
PASS R7-5 [行为] 顺序为 覆盖 > PATH > .tools（PATH 排在 .tools 之前） → pathIdx=1 firstToolsIdx=2
PASS R7-5 [行为] PATH 清空后仍能从 .tools 给出候选（降级可用，且只剩覆盖项+.tools） → ["explicit-node.exe","node.exe","node.exe"]
```

### B 组：接线检查（读源码文本，**不证明运行期行为**）

- `start-panel 不再把 node 路径硬编码成常量`（找 `$node = 'D:\Node\node.exe'` 这种整行赋值）
- `start-panel 用 Resolve-NodeExe（Override 取 MC_NODE_EXE）`（正则匹配整条调用）
- `start-panel 解析失败时打印 Reason + exit 1`
- `start-panel 启动前打印 node 路径+版本+来源`（正则匹配那行拼接字符串）
- `start-panel 的 npm CLI 改走 Get-NpmCliPath`、`spawn 用解析出的 $node`
- `node_toolchain.ps1 不再有 D:\\Node 兜底常量（代码行）`（去注释后找字面量）
- `node_toolchain.ps1 是 ASCII-only`（编码门禁：PS 5.1 把无 BOM 的 UTF-8 按 ANSI 读）

> **这三类里有一条已升级成真执行**：`运行时真的用 MC_NODE_EXE 覆盖路径并打印版本+来源`
> （A 组，真跑 `start-panel.ps1 -DryRun`，输出 `来源=MC_NODE_EXE  版本=v24.16.0`）。
> 也就是说"Override 生效"和"打印出来了"两件事现在是运行期证据，不再是文本推断。
> 其余仍是文本断言：它们能证明"调用还在"，不能证明"调用在主路径上"。

---

## 2. 哪条断言会在判据退化时变红

| 退化形态 | 变红的断言 |
|---|---|
| `.tools` 抢到 PATH 前面 | `R7-5 [行为] 顺序为 覆盖 > PATH > .tools` |
| 覆盖项（MC_NODE_EXE）被忽略 | `R7-5 [行为] 覆盖项永远是第一个候选` + `运行时真的用 MC_NODE_EXE 覆盖` |
| 版本门禁被放宽/删掉（任何 node 都收） | `R7-5 版本不够 ⇒ Ok=false 且 Reason 可照做` |
| 只 `Test-Path` 不真的执行 `--version` | `解析出可用 node 且 major ≥ 22`（拿不到 `Version`/`Major` 就红）+ `存在但执行不了的 node 被跳过` |
| 找不到 node 时伪造路径/静默继续 | `拿不到 npm CLI 时不编一个` + `Resolve-NodeExe` 的 `Ok=false` 断言 |
| 把硬编码 `D:\Node\node.exe` 加回来 | `不再把 node 路径硬编码成常量` + `不再有 D:\\Node 兜底常量（代码行）` |

---

## 3. 真实命令结果（本机 2026-11-14）

### `node scripts/tests/ops-regression.mjs`

```
ALL PASS: 190 passed, 0 failed
```

第 5 项相关片段：

```
PASS R7-5 解析出可用 node 且 major >= 22 → {"ok":true,"path":"D:\\Node\\node.exe","major":24,"source":"PATH","version":"v24.16.0"}
PASS R7-5 版本不够 ⇒ Ok=false 且 Reason 可照做（含 MC_NODE_EXE / Install Node） → Too old: D:\\Node\\node.exe (reports v24.16.0, needs major >= 999). Not usable: ...\node-v22.0.0\node.exe (cannot be executed: Program 'node.exe' failed ...
PASS R7-5 npm CLI 从 node 兄弟目录解析到真实 npm-cli.js → {"exists":true,"path":"D:\\Node\\node_modules\\npm\\bin\\npm-cli.js"}
PASS R7-5 [行为] 运行时真的用 MC_NODE_EXE 覆盖路径并打印版本+来源 → node：D:\Node\node.exe   版本=v24.16.0   来源=MC_NODE_EXE
```

### `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun`

**退出码 = 0**，Node 相关行：

```
      node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
      [DRYRUN] Start-Process -FilePath "D:\Node\node.exe" -ArgumentList "main.js" -WorkingDirectory "E:\我的世界ai\mindcraft" ...
```

即：解析结果被真的用于 spawn 命令行（DryRun 只打印不执行），**不是**脚本里另写了一份常量。

### `powershell ... scripts/deny-rcon-25575-in.ps1 -Verify`

与本项无关，退出码 0（见 `rcon-gate.md`）。

---

## 4. 审查记录（判据有没有缺陷）

复核 `node_toolchain.ps1` 后**未改其一行**。三处值得留档的"看起来怪但是对的"：

1. `ConvertTo-NodeFullPath` 对不存在/非法路径用 `try/catch` 兜住并返回原串 —— 
   它只做规范化，存在性由 `Resolve-NodeExe` 的 `Test-Path` 负责，职责没混。
2. `Get-NodeCandidates` 内部定义嵌套函数 `Add-Candidate` 并用 `$seen` 去重（大小写不敏感）——
   所以 Override 与 PATH 指向同一个 node.exe 时不会出现两条，避免了"顺序"被重复项搅乱。
3. `Resolve-NodeExe` 对"存在但执行不了"的候选是**跳过并记录原因**，不是直接失败：
   本机实测里那个 0 字节假 `node.exe` 会报 `cannot be executed`，然后继续用 PATH 上的真 node。
   这是对的（多候选环境要能降级），但意味着"存在 = 可用"这条假设在测试里被显式否定过。

唯一我认为可以更好但**不属于本轮范围**的点：`Resolve-NodeExe` 现在只校验 major，
不校验 minor/patch（例如某个 Node 24.x 早期版本破坏了某个 API）。第 5 项的要求就是
"major ≥ 22"，所以没改 —— 记在这里，避免将来有人以为漏了。

---

## 5. 诚实的边界

1. **`.tools` 布局的"真实可用性"没被真机验证**：测试里 `.tools\node*\node.exe` 是 0 字节假文件，
   只用来证明"候选顺序"和"执行不了会被跳过"。本机没有 provision 出来的真 `.tools\node-*`，
   所以"从 `.tools` 成功启动面板"这条路径**未被真机覆盖**。
2. **PATH 上的 node 是 `D:\Node\node.exe`（v24.16.0）** —— 恰好是原始缺陷里硬编码的那个路径。
   也就是说本机 PATH 与旧常量指向同一个文件，因此"换机后 PATH 上没有 node"的真实场景
   只能靠 `$env:PATH=''` 那一组断言模拟（已验证降级不报假成功）。
3. **`Get-NpmCliPath` 只验证了"找到真实 npm-cli.js"**，没有真跑 `npm ci`（会联网、会写 node_modules）。
   `npm ci` 是否成功不在本轮断言范围。
4. **`来源=MC_NODE_EXE` 的端到端证据**来自临时仓库根（那里没有 `.tools\node`），
   真机的 `-DryRun` 走的是 PATH（`来源=PATH`）。两条都记录在此，别混用。
5. **B 组文本断言**依然只能证明调用存在，不能证明"在主路径上"。真正的行为证据只有那一条真跑。

---

## 6. 复跑方法

```bash
node scripts/tests/ops-regression.mjs      # 期望 ALL PASS（当前 190）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun | grep 'node：'
```

只想看第 5 项：

```bash
node scripts/tests/ops-regression.mjs | grep 'R7-5'
```
