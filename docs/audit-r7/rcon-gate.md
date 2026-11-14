# 第 1 项 RCON 门禁 —— 回归断言与验收证据

范围：`scripts/lib/rcon_exposure.ps1` + `scripts/deny-rcon-25575-in.ps1 -Verify` +
`scripts/start-panel.ps1` 门禁段。

本轮（t2）我只做三件事：**补回归断言、真跑取证、写这份证据**。
生产代码（`rcon_exposure.ps1` / `deny-rcon-25575-in.ps1` / `start-panel.ps1`）**一行未改** ——
落地部分由 ops-gate 在 t1 完成，且我复核后认为判据本身没有缺陷（理由见 §4「审查记录」）。

改动文件：仅 `scripts/tests/ops-regression.mjs`（追加，未重写任何既有断言）。

---

## 1. 断言分两类，别混着说

本仓明令禁止 text-regex 式门禁（R6 #56 的教训）。所以下面严格分成两组，
**第二组不证明运行期行为**，它只证明"这份判据被调用了、block 分支写的是 exit 而不是 warn"。

### A 组：行为证明（真 dot-source 判据库 / 真跑脚本，喂假事实）

| 断言 | 喂的事实 | 期望 |
|---|---|---|
| R7-1 RCON 未启用 ⇒ ok | `Enabled=$false` | `ok` |
| R7-1 已收窄网卡 ⇒ ok | `Enabled=$true, BindAll=$false` | `ok` |
| R7-1 启用+listen all+规则有效 ⇒ ok | `VerifyExitCode=0` | `ok` |
| R7-1 规则缺失/形态错/不生效/无法判定 ⇒ block | `1 / 2 / 3 / 4` | 逐条 `block` |
| R7-1 原因里带退出码可读原因 + 给出可照做修法 | 同上 | `Reasons>0` 且 `Hints>0` |
| R7-1 退出码 `$null`（自检没跑起来）⇒ block | `$null` | `block`（不得 `[int]$null = 0` 被当成"有效"） |
| R7-1 退出码是垃圾字符串 ⇒ block | `'not-a-code'` | `block` |
| R7-1 绑定未知 + 防火墙未验证 ⇒ block | `BindingKnown=$false, code=4` | `block` |
| R7-1 绑定未知 + 防火墙已验证 ⇒ ok | `BindingKnown=$false, code=0` | `ok`（另一道防线成立） |
| R7-1 退出码 3 把当前网络类别写进原因 | `ActiveProfiles=@('Public')` | 原因含 `Public` |
| R7-1 `Read-RconBinding` server-ip 空 ⇒ BindAll | 临时 `server.properties` | `{Enabled,BindAll,Port=25575}` |
| R7-1 `Read-RconBinding` server-ip 有值 ⇒ BindAll=false | 临时文件 | `BindAll=false, Port=25576` |
| R7-1 文件不存在 ⇒ `Known=false` + Reason 非空 | 不存在的路径 | 不假装"已关闭" |
| **R7-1 [行为] 门禁 block ⇒ 真跑 `start-panel.ps1 -DryRun` 在门禁处终止** | 临时仓库根 + 故意缺 `deny-rcon-25575-in.ps1` ⇒ 自检 `-1` | `exit 1` **且** 输出无 `[0/4]` |
| **R7-1 [行为] 门禁分支自己声明"演练同样以 exit 1 结束"** | 同上 | 该句必须出现（排除"别的段失败凑出来的 1"） |
| **R7-1 [行为] 阻塞时打印"拒绝启动"** | 同上 | 不是只 `Write-Warn2` |
| **R7-1 [行为] 自检脚本缺失被当成"无法判定"(-1)** | 同上 | `自检退出码：-1` + `找不到 RCON 自检脚本` |
| **R7-1 [行为] 阻塞发生在任何 spawn 之前** | 同上 | 没走到 `[0/4]` 构建段 |
| **R7-1 [行为] 逃生门打印风险声明** | `-AllowUnprotectedRcon` | `[风险] -AllowUnprotectedRcon 已生效` |
| **R7-1 [行为] 逃生门放行后确实继续往下走** | 同上 | 走到 `[0/4]` |
| **R7-1 [行为] 风险声明写清"仍监听 0.0.0.0:25575 / 不加密"** | 同上 | 两句都在 |
| **R7-1 [行为] 运行时真的用 `MC_NODE_EXE` 覆盖并打印版本+来源** | `MC_NODE_EXE=<本测试的 node>` | `来源=MC_NODE_EXE` + `版本=vX.Y.Z` |

带 **[行为]** 的 9 条是本轮新增；其余是上一轮已落地、我复核确认后**保留未改**的（`git diff` 可见只增不改）。

「真跑」怎么做到不需要真服务器/管理员/改防火墙：
把 `scripts/start-panel.ps1` 与 `scripts/lib/*.ps1` 复制进一个临时目录当作仓库根
（`$root = Split-Path -Parent $PSScriptRoot` 因此指向它），再造：
`server/server.properties`（`enable-rcon=true`、`server-ip=`）、`.tools/jdk-fake/bin/java.exe`（空文件，只过 `Test-Path`）、
`server/server.jar`（空文件）。**刻意不放** `deny-rcon-25575-in.ps1` ⇒ 自检退出码恒为 `-1`
⇒ 判据必然 block ⇒ 脚本必须 exit 1。全程 `-DryRun` + `MC_PANEL_NO_SPAWN=1`，一个真进程都不起。

### B 组：接线检查（读源码文本，**不证明运行期行为**）

这些只是"判据被调用了 / block 分支写的是 exit"，行为由 A 组保证：

- `start-panel 引入 RCON 判据库`、`用 Read-RconBinding + Resolve-RconExposureGate`
- `把自检退出码与 Facts 一起喂给判据`（`-VerifyExitCode $rconVerifyExit` + `BindingKnown`）
- `门禁 block 时 exit 1`（正则 `Resolve-RconExposureGate[\s\S]{0,3000}?exit 1`）
- `缺判据库时 Write-Bad + exit 1`、`自检脚本缺失 ⇒ rconVerifyExit = -1`
- `有显式逃生门 -AllowUnprotectedRcon`（`[switch]` + `[风险]` 文案）
- `deny-rcon -Verify 判定 Profile 覆盖`、`枚举真实网络类别并核对每类 Enabled`、
  `install 分支也做有效性核对`、`保留 four-state 退出码`、`-Verify 分支在管理员检查之前`
- `rcon_exposure.ps1 是 ASCII-only`（编码门禁，PS 5.1 会把无 BOM 的 UTF-8 按 ANSI 读）

> 其中三条**已经被 A 组升级成真执行**：`block 时 exit 1`、`缺自检脚本按无法判定处理`、
> `逃生门会打印风险声明`。B 组里那三条仍然留着（防止有人把调用整个删掉却让行为测试恰好还是绿的），
> 但**结论以 A 组为准**。

---

## 2. 哪条断言会在"改回警告后继续"时变红

直接答案（按灵敏度排序）：

1. **`R7-1 [行为] 门禁 block ⇒ 真跑 start-panel -DryRun 在门禁处终止（exit 1 且没继续往下走）`**
2. **`R7-1 [行为] 阻塞发生在任何 spawn 之前（没走到 [0/4] 构建段）`**
3. A 组判据表里的 8 条（`1/2/3/4/$null/垃圾字符串/BindingKnown=$false` 逐条 `block`）——
   如果有人把 `switch ($code)` 的 `1/2/3/4` 分支改成写一条 reason 但 `Action='ok'`，这一组立刻红。

### 变异试验（真的做了，不是推演）

把 `start-panel.ps1` 复制到临时目录，把门禁段那一行 `exit 1`（第 316 行）换成
`Write-Host '[MUTATED] warn-and-continue, not exiting'`，再跑同样的临时仓库根：

```
mutating line 316 '        exit 1'
MUTANT_EXITCODE=1
拒绝启动: 1
24:[MUTATED] warn-and-continue, not exiting
27:[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...
```

发现（很重要，已回写进断言）：**只看 `exit code == 1` 抓不到这个变异** ——
临时根里没有 `release.ps1`，退化成"警告后继续"后脚本会在那一步同样以 1 退出。
所以这两条断言必须组合成「exit 1 **且** 输出里没有 `[0/4]`」：
变异体打印了 `[0/4]`（第 27 行），组合条件为假 ⇒ **FAIL**。
单独一条 `status===1` 是假绿，已在代码注释里写明理由，避免后人又把它拆回去。

变异试验只在临时目录的副本上做，仓库内文件未被改动（`git status` 可核：`scripts/start-panel.ps1` 的改动是 t1 的）。

---

## 3. 四条命令的真实结果（本机 2026-11-14）

### (1) `node scripts/tests/ops-regression.mjs`

```
ALL PASS: 190 passed, 0 failed
```

（本轮前基线 175；新增 15 条：A 组 9 条 + 第 5 项 6 条，见 `node-toolchain.md`。）

### (2) `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deny-rcon-25575-in.ps1 -Verify`

**退出码 = 0**

```
      当前网络类别 Public：该类防火墙 Enabled=True，规则 Profile=Any 适用于该类=True
  [ok] 防火墙规则 deny-rcon-25575-in 在位，且在当前网络类别下生效：TCP 25575 入站 block、已启用
      实际: Enabled=True Direction=Inbound Action=Block Protocol=TCP LocalPort=25575 Profile=Any
```

只读、无管理员、无副作用（未改防火墙）。

### (3) `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun`

**退出码 = 0**，33 行输出，关键片段：

```
      node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
      RCON 门禁：enable-rcon=true 且 server-ip 为空，但防火墙规则 deny-rcon-25575-in 已在当前网络下验证生效（端口 25575）
[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...
      [DRYRUN] 本应启动（已短路，不会 spawn）
      [DRYRUN] Start-Process -FilePath "E:\我的世界ai\.tools\jdk-21.0.12.1+1\bin\java.exe" ...（未执行）
[2/4] mindserver + bot
      [DRYRUN] 本应启动（已短路，不会 spawn）
[4/4] 打开面板（演练：不打开浏览器）
```

未 spawn 的证据：每个 spawn 点都是 `[DRYRUN] 本应启动（已短路，不会 spawn）`；
命令跑完后 `tasklist | grep -ci java.exe` = `0`。
门禁段确实被走到并给出了 ok 结论（第 6 行）。

### (4) 同上加 `-AllowUnprotectedRcon`

**退出码 = 0**，输出与 (3) **逐字节相同**，仅两处 `[ctx] 启动者=… 时间=…` 时间戳不同：

```
14c14  <  [ctx] 启动者=zeh   时间=2026-11-14T13:54:35.0833400+08:00
       >  [ctx] 启动者=zeh   时间=2026-11-14T13:55:30.4497038+08:00
```

**这是诚实结论，不是"逃生门坏了"**：本机门禁结论是 `ok`（上面 (2) 的自检退出码 0），
`-AllowUnprotectedRcon` 只在 block 分支里起作用，所以这里它必然是个 no-op。
逃生门路径的**行为证明**由 A 组临时仓库根那两条断言提供（那里自检缺失 ⇒ 必然 block）：

```
PASS R7-1 [行为] 逃生门 -AllowUnprotectedRcon 打印风险声明 → true
PASS R7-1 [行为] 逃生门放行后确实继续往下走（走到了 [0/4] 构建段） → 含[0/4]=true status=1
PASS R7-1 [行为] 风险声明写清"仍监听 0.0.0.0:25575 / 不加密" → 0.0.0.0=true 不加密=true
```

---

## 4. 审查记录（判据本身有没有缺陷）

复核 `rcon_exposure.ps1` 后**未发现需要改的缺陷**，两处容易踩的坑都已经正确处理，值得留档：

- `$null` 退出码：`[int]$null -eq 0`，而 0 = "有效"。代码先判 `if ($null -ne $VerifyExitCode)` 才转
  `[int]`，否则 `$code = -1` 走 `default` 分支 block。断言 `nullcode` 钉住了这点。
- `Facts` 既可能是 hashtable 也可能是 `ConvertFrom-Json` 出来的对象：hashtable 的键**不**出现在
  `PSObject.Properties` 里，直接读属性会静默丢掉 `BindingKnown` 从而把"未知"放行成 ok。
  代码有 `Get-RconFact` 双路读取，断言 `unknown_nofw` / `unknown_fwok` 钉住了这条。

唯一"读起来像 bug"但其实是对的：`BindingKnown=$false` 且**自检有效（0）**时返回 `ok`。
这不是放行未验证状态，而是"另一道防线已验证生效" —— 25575 确实被防火墙挡住，行为上安全。
反方向（`BindingKnown=$false` 且 verify≠0）仍 block，且断言与文档都在。

---

## 5. 诚实的边界（未覆盖的部分）

1. **本机只有 Public 一个网卡 profile**（自检输出：`当前网络类别 Public`）。
   因此 `deny-rcon-25575-in.ps1 -Verify` 里"Domain / Private 各自 Enabled 且规则适用"的分支
   **未被真机覆盖**，只有代码路径与文本断言。要真覆盖需要一台接入域网络或把当前网卡改成
   Private 的机器（改网络 profile 属于改系统状态，本轮不做）。
2. **退出码 1/2/3/4 的真实触发只覆盖了 1 和 -1**。真机上规则在位且生效（=0），
   所以 1/2/3/4 靠判据表喂假事实证明，不是靠"真把规则删了/禁了防火墙"证明的 ——
   后者会改本机安全状态，越界。
3. **`-AllowUnprotectedRcon` 在本机无法端到端触发**（门禁本来就过），见 §3(4)。
   该路径的行为证据来自临时仓库根（自检缺失 ⇒ block ⇒ 逃生门）。
4. **B 组接线检查全部是文本判定**，包括 `exit 1` 的正则位置断言。
   它们能抓到"调用被删掉"，抓不到"调用还在但被丢进 `if ($false)`"。
   后一类风险由 A 组的真跑覆盖，但 A 组只覆盖本次构造的两条路径（block / 逃生门），
   不覆盖 3/4 号退出码在真机上的实际走向。
5. **门禁只覆盖 RCON 25575 这一条入站路径**。规则只管 Windows 防火墙栈：
   路由器端口映射、VPN、非 Windows 防火墙路径都不在它的射程内 —— 风险声明原文里也这么写。
6. `start-panel.ps1` 的门禁段在 `java` / `node` / `server.jar` 三个前置检查**之后**，
   所以"机器上什么都没装"时看到的是缺 JDK 而不是 RCON 门禁。这是既有顺序，本轮未改。

---

## 6. 复跑方法

```bash
node scripts/tests/ops-regression.mjs                  # 期望 ALL PASS（当前 190）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deny-rcon-25575-in.ps1 -Verify   # 期望 0
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun          # 期望 0，全 [DRYRUN]
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun -AllowUnprotectedRcon
```

`ops-regression.mjs` 会自己建临时仓库根、自己清理，不依赖本机防火墙状态、
不依赖管理员、不改任何系统配置；新增段落约多花 6~8 秒（三次 PowerShell 冷启动）。
