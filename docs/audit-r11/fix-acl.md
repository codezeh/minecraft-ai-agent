# fix-acl —— ACL 链闭合（SEC-01 / SEC-03 / OPS-07 / OPS-08 / OPS-09）

- 任务：`t1`（attempt 1，attempt_id `d72cd29e-5f14-4798-9a0b-c3687a5d3ae5`），执行者 `acl-ops`
- 依据：`docs/audit-r11/00-全局扫描报告.md` §2 P0-1、§3.1 P1-A、§4.1/§4 的 SEC-01/03 与 OPS-07/08/09
- 写域（只改这两个文件，其余人负责的脚本一律没碰）：
  - `scripts/harden-credentials-acl.ps1`
  - `scripts/start-panel.ps1`
- 验证环境：Windows 10 / **PowerShell 5.1**（`powershell.exe`）。**本机没有 `pwsh`**（`pwsh: command not found`），
  任务书给的语法检查命令按等价形式改为
  `[System.Management.Automation.Language.Parser]::ParseFile(...)`（只解析不执行，且能报行号）。
- **未执行 `-Apply`、未执行 provision/release/backup、未做任何 git 写操作**（理由见 §7）。

---

## 0. 结论速览

| ID | 状态 | 改动位置（最终行号） |
| --- | --- | --- |
| SEC-01 | 已修（含 `server\plugins` 覆盖 + 可选 Deny 纵深） | `scripts/harden-credentials-acl.ps1:79`（`$dirTargets`）、`:240-260`（默认纳入 + 目标清单）、`:334-348`（`-DenyPluginsWrite`） |
| SEC-03 | 已修（门禁化 + 对称逃生门 + `config\*.yml/.yaml`） | `scripts/start-panel.ps1:323-393`；`scripts/harden-credentials-acl.ps1:74-76` |
| OPS-08 | 已修（3/4/5/1/未知 分类处理 + 回放输出） | `scripts/start-panel.ps1:340-393` |
| OPS-07 | 已修（两步回滚 + `-Rollback` 开关 + 每次启动收紧 token + 父目录同构断言） | `scripts/harden-credentials-acl.ps1:23-35`、`:105-122`、`:262-311`、`:426-440`；`scripts/start-panel.ps1:626-648` |
| OPS-09 | 已修（0 字节文件不再判成"锁在外面"） | `scripts/harden-credentials-acl.ps1:367-433` |

回归：`scripts/tests/acl-regression.mjs` **ALL PASS 27 passed / 0 failed / 1 skipped**；
`scripts/tests/ops-regression.mjs` **ALL PASS 190 passed / 0 failed**（证明没把既有门禁/行为断言改坏）。

> ⚠ 上线顺序（**重要**）：本任务只改代码、没跑 `-Apply`。改完之后体检在本机仍是 `exit 3`
> （`server`/`config`/`backups`/`logs`/`web`/`scripts`/`profiles\*.json` 等都还没收口），
> 于是**新的 ACL 门禁会把 `启动面板.bat` 挡在启动前**。这是设计意图（fail closed），
> 但意味着**必须先由用户本人授权执行一次** `-Apply`，面板才能再启动。见 §7。

---

## 1. SEC-01 目录加固清单漏了 4 个可写目录 ⇒ `server/plugins` 可写 = 代码执行

**位置**：`scripts/harden-credentials-acl.ps1:79`（原 `:57`）、`:240-260`（原 `:189-197`）

**缺陷原貌**：`$dirTargets` 只有 `'mindcraft'`，且目录目标必须显式加 `-GuardParentWrites`/`-IncludeParents`
才会进 `$targets`。结果是 `server\`（含 `server\plugins`）、`config\`、`backups\`、`logs\` 一直对
`NT AUTHORITY\Authenticated Users` 可写，脚本却因为"文件都收口了"报成功。

**改法**

1. 目录清单补齐并默认生效：

```powershell
# scripts/harden-credentials-acl.ps1:79
$dirTargets = @('mindcraft', 'server', 'server\plugins', 'config', 'backups', 'logs', 'web', 'scripts')
```

2. 去掉"必须显式开开关"的前置（`scripts/harden-credentials-acl.ps1:240-251`）：
   `$dirMode = if ($IncludeParents) { 'lockdown' } else { 'writeguard' }` —— 目录**无条件**进目标清单；
   `-GuardParentWrites` 降级为兼容开关（带上只多打一行"已是默认行为"的说明）。
   `-IncludeParents` 仍是更强的整体锁定（三条 FullControl、不留 RX），语义不变。

3. **`server\plugins` 的覆盖是显式确认过的**：它既在 `$dirTargets` 里单独成项，又被打进一张
   "目标清单"（`:252-260`），所以"有没有覆盖"从此是输出里能 grep 的事实，而不是脚本内部知识。
   纵深另给一个开关（`:334-348`）：

```powershell
if ($DenyPluginsWrite -and ($t.Path -ieq (Join-Path $root 'server\plugins'))) {
    & icacls $t.Path /deny "NT AUTHORITY\Authenticated Users:(OI)(CI)(WD,AD,DE,DC)" | Out-Null
    ...
}
```

**为什么 Deny 默认不开（诚实边界）**：Deny 优先于任何 Allow，而 `Administrators` 属于
`Authenticated Users` ⇒ 一旦加了这条 Deny，**运营者自己也放不进 jar**（要 `takeown` 才能救回来）。
默认的 writeguard 已经让非白名单主体只剩 `RX`（读+遍历，无写/删/追加），足够挡住"投 jar"；
`-DenyPluginsWrite` 留给"插件集已定稿"的机器。

**验证输出**（真跑，只体检不 Apply）：

```
--- 目标清单（共 30 项：目录 8 / 文件 22）---
  [DIR /writeguard] E:\\我的世界ai\\mindcraft
  [DIR /writeguard] E:\\我的世界ai\\server
  [DIR /writeguard] E:\\我的世界ai\\server\\plugins
  [DIR /writeguard] E:\\我的世界ai\\config
  [DIR /writeguard] E:\\我的世界ai\\backups
  [DIR /writeguard] E:\\我的世界ai\\logs
  [DIR /writeguard] E:\\我的世界ai\\web
  [DIR /writeguard] E:\\我的世界ai\\scripts
  [FILE]     E:\\我的世界ai\\config\\backup.json
  [FILE]     E:\\我的世界ai\\config\\network.json
  [FILE]     E:\\我的世界ai\\config\\worldguard-regions.yml      ← SEC-03 新增的 yml 覆盖
  ...（22 个文件）
```

`server\plugins` 的判定符合预期（当前确实敞着）：

```
--- E:\\我的世界ai\\server\\plugins
  DACL: 继承父目录（需要收口）
  提示：本目标的 DACL 与父目录完全一致 ⇒ 看不出任何收口痕迹（很可能声明了但从未 -Apply）
  ok BUILTIN\Administrators | FullControl | Allow | 继承=True
  ok NT AUTHORITY\SYSTEM | FullControl | Allow | 继承=True
  !! NT AUTHORITY\Authenticated Users | Modify, Synchronize | Allow | 继承=True
  !! NT AUTHORITY\Authenticated Users | -536805376 | Allow | 继承=True
  ro BUILTIN\Users | ReadAndExecute, Synchronize | Allow | 继承=True
  !! BUILTIN\Users | -1610612736 | Allow | 继承=True
```

总判定（`exit 3`，即"还有 50 条过宽 ACE 待收口"）：

```
[体检结果] 发现 50 条过宽 ACE。跑一次加 -Apply 收口：
            powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply
            ★ 新增目标（新目录 / 新配置 / 新 token）必须**重跑** -Apply：本脚本是时点快照，不是常驻策略。
```

---

## 2. SEC-03 ACL 只体检不阻断（`config/*.json` 声明了从未 Apply）

**位置**：`scripts/start-panel.ps1:323-393`；`scripts/harden-credentials-acl.ps1:74-76`

**缺陷原貌**：`start-panel.ps1` 里 `& powershell ... -File $aclScript | Out-Null` + `if ($LASTEXITCODE -eq 3)`
—— 只认 3，其它码静默放过；输出还被 `Out-Null` 吞掉。于是"体检红 → 一行黄字 → 照常启动"成为稳态。

**改法**（与既有 RCON 门禁同款 fail closed）

1. 体检**升级为门禁**：非 0 一律 `exit 1`，且**不再吞输出**（去掉 `| Out-Null`，原始输出直接回放）。
2. 对称逃生门 `-AllowUnprotectedAcl`（`start-panel.ps1:25`，判定在 `:376-392`）：默认不放行；带上才打印
   红字风险声明后继续。与 `-AllowUnprotectedRcon` 完全同款语义。
3. `config\*.yml` / `config\*.yaml` 一并纳入（`harden-credentials-acl.ps1:74-76`）——
   `config/worldguard-regions.yml` 实测存在却没有被覆盖。
4. 修法提示补"新增目标必须重跑 -Apply"（`harden-credentials-acl.ps1:320`、`start-panel.ps1:369`）。

**验证输出（真仓库 `start-panel.ps1 -DryRun`，一进程未起）**：

```
      node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
      RCON 门禁：enable-rcon=true 且 server-ip 为空，但防火墙规则 deny-rcon-25575-in 已在当前网络下验证生效（端口 25575）
--- 前置门禁：凭据/配置 ACL 体检（只读，不改 ACL）---
...（30 个目标的逐条判据）...
[体检结果] 发现 50 条过宽 ACE。跑一次加 -Apply 收口：
      [门禁] 有凭据/配置仍对"本机其他账户"可读可写，或提权目录仍可写（体检 exit 3）。
              这一类里最危险的是 server\plugins 可写 —— 往里投一个 jar 就能以你的身份执行任意代码。
              上面是体检的原始输出 —— 它列出的每个目标就是本脚本认定需要收口的范围。

              修法：
                1) ...harden-credentials-acl.ps1          # 先看清单与判据
                2) ...harden-credentials-acl.ps1 -Apply   # 真的收口（由你本人执行）
                3) 之后**新增**的目标（新配置 / 新目录 / 每次重建的 token）都要重跑一次 -Apply
                4) 回滚必须两条都做（只做第一条会**更宽**）：
                   icacls <目标> /inheritance:e
                   icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"
                   或一条命令：...harden-credentials-acl.ps1 -Rollback

              拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
              [DRYRUN] 这是门禁的真实结论（与是否 spawn 无关），因此演练同样以 exit 1 结束。
```

进程退出码 `1`，且**没有**出现 `[0/4]`（= 没走到构建/发布段，零副作用）。

逃生门行为（临时仓库模板，`-AllowUnprotectedAcl`）：

```
134:  [风险] -AllowUnprotectedAcl 已生效：正在明确接受"凭据/配置/提权目录未收口"。
140:[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...        ← 放行后确实继续往下走
```

体检脚本缺失分支（临时仓库模板）——只告警不阻断（缺文件属仓库完整性，另有检出/发布链负责），
但**明说"这次没验证"**：

```
      [注意] 找不到 ACL 体检脚本，本次**没有**验证凭据/配置的收口状态：
             修法：从仓库重新检出 scripts\harden-credentials-acl.ps1。
[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...
```

---

## 3. OPS-08 门禁只认 `exit 3`，`4/5/1` 静默放过

**位置**：`scripts/start-panel.ps1:340-393`（`switch ($aclCode)`）

**改法**：按退出码分类，**每一类都给出"是什么 / 为什么危险 / 怎么修"**，并且都 `exit 1`：

| 退出码 | 含义（脚本里的分类文案） |
| --- | --- |
| `0` | 已收口 → `Write-Ok` 放行 |
| `3` | 有凭据/配置对"本机其他账户"可读可写，或提权目录仍可写；点名 `server\plugins` 可写 = 投 jar 即执行 |
| `4` | 加固跑过但没修干净（复验后仍有过宽 ACE） |
| `5` | 加固把应用自己锁在外面了（当前账户丢了读或写权限） |
| `1` | 体检没能完成：可读性未知，不能当作"已收口" |
| 其它 | 未知退出码，同样按"未收口／无法判定"处理 |

**验证输出**（临时仓库模板里放一个只 `exit N` 的假体检脚本，逐个码真跑面板）：

```
=== exit-code=1 → panel rc=1
   FAKE-CHECK-OUTPUT marker
         [门禁] ACL 体检**没能完成**（exit 1）：可读性未知，不能当作"已收口"。
                 拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
   未走到 [0/4]（正确阻断）
=== exit-code=4 → panel rc=1
   FAKE-CHECK-OUTPUT marker
         [门禁] 加固跑过但**没修干净**：复验后仍有过宽 ACE（体检 exit 4）。
                 拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
   未走到 [0/4]（正确阻断）
=== exit-code=5 → panel rc=1
   FAKE-CHECK-OUTPUT marker
         [门禁] 加固把**应用自己**锁在外面了：当前账户丢了读或写权限（体检 exit 5）。
                 拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
   未走到 [0/4]（正确阻断）
=== exit-code=7 → panel rc=1
   FAKE-CHECK-OUTPUT marker
         [门禁] ACL 体检返回未知退出码 7：同样按"未收口／无法判定"处理。
                 拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
   未走到 [0/4]（正确阻断）
```

`FAKE-CHECK-OUTPUT marker` 每一轮都出现在控制台上 ⇒ **体检输出不再被吞掉**（这一条就是
`| Out-Null` 被删掉的行为证据）。

---

## 4. OPS-07 回滚指引不完整 + 收尾提示只给危险的那一半 + token 每次重建继承目录 ACE

**位置**：`scripts/harden-credentials-acl.ps1:23-35`（文件头指引）、`:105-122`（父目录同构断言）、
`:262-311`（`-Rollback` 实现）、`:426-440`（失败分支与收尾提示）；`scripts/start-panel.ps1:626-648`（token 收紧）

**缺陷原貌**

- `:24`/`:25`/`:270` 只教了 `icacls <文件> /inheritance:e`。那只把父目录的 ACE 接回来，
  **脚本自己写下的三条显式 Allow 还在** ⇒ 回滚后的 DACL 是"父目录的宽规则 ∪ 脚本的窄规则"，
  比加固前**更宽**（"回滚反而更危险"）。
- `.mindserver-token` 每次启动由 mindserver 重建，新文件继承 `mindcraft\` 的目录 ACE ⇒
  文件级加固对它只是时点快照。
- 体检没有"目标 DACL 与父目录完全一致 ⇒ 从未收口"这条独立判据。

**改法**

1. **两步回滚成为唯一表述**（文件头 `:23-35`、收尾 `:435-440`、失败分支 `:426-431`、门禁提示 `start-panel.ps1:371-374`）：

```
1) icacls <目标> /inheritance:e
2) icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"
```

2. 新增 `-Rollback` 开关（`:262-311`）：对当前清单里每个目标**执行上面两步**，然后逐项复验
   - 继承必须已恢复（`AreAccessRulesProtected -eq $false`）
   - 这四个主体不得再留显式 Allow
   任一目标不满足 ⇒ 红字 + 失败计数 ⇒ `exit 4`（与"没修干净"同码，语义一致）。

3. `start-panel.ps1:626-648`：拿到 token 后立刻用同一判据收紧它的 DACL
   （`/inheritance:r` + `/grant:r 当前账户/SYSTEM/Administrators:F`）。失败**不阻断启动**
   （token 已读到、面板马上要用），但一定打印告警 + 修法 —— 静默失败 = 以为收紧了其实没有。

4. 体检加独立断言 `Test-MirrorsParent`（`:105-122`）：目标 DACL 与父目录**完全一致** ⇒
   打印"看不出任何收口痕迹（很可能声明了但从未 -Apply）"。只作提示，不重复计数。

**验证输出 A —— `-Rollback` 真可逆**（在 `/tmp` 里的**模拟仓库**做，不碰生产 ACL）：
先把 4 个目标改成"非继承 + 三条 FullControl"（模拟加固后的状态），再跑 `-Rollback`：

```
--- 回滚 C:\\Users\\zeh\\AppData\\Local\\Temp\\aclrepo\\server\\server.properties
  ok 继承已恢复，脚本加的显式 ACE 已移除
--- 回滚 C:\\Users\\zeh\\AppData\\Local\\Temp\\aclrepo\\config
  ok 继承已恢复，脚本加的显式 ACE 已移除
...（10 个目标全部 ok）...
[回滚完成] 所有目标已恢复继承，脚本写的显式 ACE 已清除。
EXIT=0
```

独立复验（`Get-Acl` 直读，不信任脚本自己的结论）—— 继承已恢复、只剩继承 ACE、父目录的宽规则
（含沙箱主体）**原样回来**，且**没有**脚本留下的显式项：

```
--- config\network.json  protected=False
    LAPTOP-GDE992NS\CodexSandboxUsers | Modify, Synchronize | inh=True
    S-1-5-21-1187440756-224918337-3960735183-547431511 | Modify, Synchronize | inh=True
    LAPTOP-GDE992NS\zeh | FullControl | inh=True
    NT AUTHORITY\SYSTEM | FullControl | inh=True
    BUILTIN\Administrators | FullControl | inh=True
--- config  protected=False
    ...（同上，全部 inh=True）
```

对照"只做第一步"的实测（同一临时目录）：`/inheritance:e` 之后 DACL 里同时存在
`Authenticated Users | ReadAndExecute | inh=False`（脚本写的）+ 父目录继承回来的 `Modify`
—— 正是报告说的"回滚反而更宽"。

**验证输出 B —— token 收紧命令**（隔离目录，模拟"新写出的 token"）：

```
--- BEFORE ---
  LAPTOP-GDE992NS\CodexSandboxUsers | Modify, Synchronize | inh=True
  ...（6 条继承 ACE）...
icacls exit=0
--- AFTER (start-panel OPS-07 block) ---
protected=True
  NT AUTHORITY\SYSTEM | FullControl | inh=False
  BUILTIN\Administrators | FullControl | inh=False
  LAPTOP-GDE992NS\zeh | FullControl | inh=False
PASS: token 只剩 当前账户/SYSTEM/Administrators
```

---

## 5. OPS-09 合法 0 字节文件被误判成"把自己锁在外面"

**位置**：`scripts/harden-credentials-acl.ps1:367-433`（原 `:245-266`）

**缺陷原貌**

```powershell
$bytes = [System.IO.File]::ReadAllBytes($t.Path)
if ($bytes.Length -eq 0) { throw '读到了空文件' }     # ← 合法空文件被当成"锁在外面"
```

后果不是"少一条日志"：`exit 5` 会驱动一次**危险回滚**（把刚做完的加固撤掉）。

**改法**：判据从"内容"改成"权限"，只开句柄（`Test-FileReadWrite`）：

- 读句柄开不了（`UnauthorizedAccessException` / `SecurityException`）⇒ 读权限丢了 ⇒ 失败
- 写句柄开不了（同上）⇒ 写权限丢了 ⇒ 失败
- 其它异常（Sharing violation：别的进程正持有该文件）⇒ **不是权限问题**，只提示、不判失败
- 不再 `ReadAllBytes`：既不按内容误判，也不会把整个文件读进内存；0 字节在输出里明说
  "空文件是合法内容，不算异常"

**验证输出**（从生产脚本里用 AST 抽出 `Test-FileReadWrite` 本体执行，不复制一份实现）：

```
zero-byte (legal)        size=0   Readable=True  Writable=True  Note=
normal file              size=6   Readable=True  Writable=True  Note=
read-denied (real lockout) size=6   Readable=False Writable=False Note=
OPS-09 PASS: zero-byte file no longer judged as locked-out
OPS-09 PASS: real read-denial still fails (criterion not loosened)
```

即：空文件不再报错，而**真读不到时仍然失败**（判据没被改松）。

---

## 6. 语法与回归（真跑输出）

**语法解析**（`pwsh` 不存在，用等价的 `Parser::ParseFile`，不执行）：

```
E:\\我的世界ai\\scripts\\harden-credentials-acl.ps1 -> PARSE OK
E:\\我的世界ai\\scripts\\start-panel.ps1 -> PARSE OK
```

两个文件仍是 **UTF-8 + BOM + CRLF**（PS 5.1 读无 BOM 的 UTF-8 会按 ANSI 解析，
中文注释里"半个汉字吃掉引号"会直接把脚本解析崩掉；这一点本轮实测踩到过）：

```
BOM ok: scripts/harden-credentials-acl.ps1
  crlf lines: 441 total lines: 441
BOM ok: scripts/start-panel.ps1
  crlf lines: 678 total lines: 678
```

> 实测记录：编辑工具写回时剥掉了 BOM，随后 `Parser::ParseFile` 立刻报
> `Unexpected token 'APPLY锛堜細鐪熺殑鏀癸級'`（= 中文被按 ANSI 解）。补回 BOM 后 `PARSE OK`。
> 说明"BOM 是硬约束，不是风格"。

**回归套件**

```
$ node scripts/tests/acl-regression.mjs
ALL PASS: 27 passed, 0 failed, 1 skipped（运行时产物：干净仓库不该有，不计红）
  其中含：B 脚本带 UTF-8 BOM → ef bb bf / B 脚本语法可解析 → OK / B 脚本给出回滚方式

$ node scripts/tests/ops-regression.mjs
ALL PASS: 190 passed, 0 failed
  其中含：R7-1 [行为] 门禁 block ⇒ 真跑 start-panel -DryRun 在门禁处终止（exit 1 且没继续往下走）
        R7-1 [行为] 逃生门放行后确实继续往下走（走到了 [0/4] 构建段）
```

（`acl-regression` 里"脚本必须含 `ReadAllBytes`"这条断言，现在匹配到的是 OPS-09 的说明性注释
——即"为什么不再用 `ReadAllBytes`"那句；真正的自检逻辑已改成开句柄。测试文件不在本任务写域内，未改。）

---

## 7. 未做的事 / 需要用户授权的动作

1. **没有跑 `-Apply`**（任务书明令禁止：会改本机 ACL）。
   ⇒ 本机现在仍然是"未收口"状态，**新的 ACL 门禁会挡住 `启动面板.bat`**。
   用户授权后按这个顺序做（顺序不可反）：
   1. `powershell -NoProfile -File scripts\harden-credentials-acl.ps1` —— 先看清单与判据；
   2. `powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply` —— 收口；
   3. `powershell -NoProfile -File scripts\harden-credentials-acl.ps1` 应返回 `exit 0`；
   4. 再正常启动面板（门禁应打印 `ACL 门禁：凭据/配置/提权目录都已收口（体检 exit 0）`）。
2. **本机 ACL 有个非生产因素，必须先说清**：当前会话的 ACL 里存在
   `S-1-4-48068235-1068318981`（`DeleteSubdirectoriesAndFiles, Write, Delete`）、
   `-536805376` / `-1610612736` / `268435456` 这类**数字权限**主体，报告 §6 也记了"本机 ACL 被
   会话沙箱影响"。`-Apply` 会把这些一并收掉（它们不在白名单里）——这既可能是"正好该收"的东西，
   也可能是**当前沙箱会话能读写这些目录的前提**。建议由用户在**正常的交互式会话**（非沙箱环境）
   里执行 `-Apply`，并在执行前后各跑一次只读体检做对比。
3. **`server\plugins` 的 Deny 纵深默认关闭**（`-DenyPluginsWrite` 才开），理由见 §1：
   Deny 会同时挡住运营者/管理员。
4. `SEC-02`（离线模式 + 监听全网卡 + 单名白名单）按团队决定走**方案 A（绑 localhost）**，
   属配置侧、不在本任务写域内，本文不改。
5. `scripts/tests/*` 一行没动（不在写域内）。

---

## 8. 复现全部验证的命令（只读，零副作用）

```powershell
# 1) 语法
powershell -NoProfile -Command "$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('E:\我的世界ai\scripts\harden-credentials-acl.ps1',[ref]$null,[ref]$e); if($e.Count){$e|%{$_.Extent.StartLineNumber.ToString()+': '+$_.Message}}else{'PARSE OK'}"

# 2) 体检（不改任何 ACL；exit 3 = 还有待收口项）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1

# 3) 门禁行为（在门禁处 exit 1，不构建、不起进程）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-panel.ps1 -DryRun

# 4) 回归
node scripts/tests/acl-regression.mjs
node scripts/tests/ops-regression.mjs
```

**禁止**在本任务范围内执行：`-Apply`、对生产目标的 `-Rollback`、`provision.ps1`、`release.ps1`、`backup-world.ps1`。

---

# t13 复核返工（R7 / OPS-19：`start-panel.ps1` 的 EAP 与裸 `Read-Host`）

- 任务：`t20`（attempt 1，attempt_id `7479423b-5815-40ea-827d-af68bef4cb05`），执行者 `acl-ops`
- 起因：verifier 在 t13 的 R7 项复核中判 `needs_revision` —— OPS-19 只修了 `scripts/stop-panel.ps1`，
  **`scripts/start-panel.ps1` 的同类缺陷仍在**：`$ErrorActionPreference = 'Continue'` + 6 处裸 `Read-Host`。
- 写域：`scripts/start-panel.ps1`（本任务只动这一处脚本 + 本节台账）
- 口径：与 `scripts/stop-panel.ps1` 已落地的写法**完全一致**（先修的那份是参照，不另立一套）

## R7-1 `$ErrorActionPreference`：`Continue` → `Stop`

**位置**：`scripts/start-panel.ps1:38`（原 `:31`）

**缺陷**：`Continue` 让**非终止错误**被吞掉继续执行。`scripts/lib/*.ps1` 全部 dot-source 且都不自设
`$ErrorActionPreference`（随调用方），于是 lib 与内联逻辑里的任何失败都表现为"打印一行红字然后继续"，
最后仍可能打印「已启动完成」—— 这正是"中间失败、结尾报成功"的假象。
全仓其它主脚本（`stop-panel` 上一轮已修）都是 `Stop`，`start-panel` 是最后一个例外。

**改法**：改 `'Stop'`（fail fast），并把**确实允许失败继续**的位置逐个显式标注（不做全局放宽）。
逐个判断的清单如下（每条都写了"为什么这里可以继续"）：

| 位置 | 处理 | 理由 |
| --- | --- | --- |
| `:75-88` 创建 `logs\` | `try/catch -ErrorAction Stop` → 红字 + 修法 + `exit 1` | 建不出日志目录 = 后面所有诊断信息都没有（本脚本"日志全部重定向到文件"是设计前提），必须硬失败，但要给人话而不是裸异常 |
| `:106-116` `Write-SpawnContext` 读 `logs\latest.log` | 内层 `try/catch` | 纯上下文打印（`t34` 的证据链），读不到不该拒绝启动 |
| `:196-202` `Wait-ServerReady` 读 `server\logs\latest.log` | `$f = $null; try {...} catch { $f = $null }` + `if ($f -and ...)` | 这是**等待循环**：Paper 轮转 `latest.log` 与 `Get-Item` 之间有竞态，单轮读不到应继续轮询，不是启动失败 |
| `:676-678` 读 `.mindserver-token` | `try { Get-Content -Raw -ErrorAction Stop } catch { $raw = $null }` | 这是**重试循环**（20×500ms）：文件正被 `writeFileSync` 重建时读失败应重试，不能打断启动 |
| `:601-604` `npm ci` | 已有 `try/catch`（原样保留） | 它本来就捕获了异常并转成 `$ciCode`，与 EAP 无关，未改 |
| `Test-Port` / `Find-Java` / `Show-Tail` | 已有 `try/catch` / `-ErrorAction SilentlyContinue`（原样） | 同上，本来就有显式容错，未改 |

## R7-2 裸 `Read-Host` × 6 → 单一封装 `Wait-EnterIfInteractive`

**位置**：`scripts/start-panel.ps1:41-68`（封装），调用点 `:594`、`:605`、`:612`、`:646`、`:718`、`:737`

**缺陷**：`Read-Host` 在非交互环境（计划任务、CI、把 `.bat` 挂到别的调度器、stdin 被重定向、
远程/无控制台会话）会**永久阻塞**或读到空串。6 处裸调用意味着**每一条失败路径**都可能在没人看的
窗口上挂死 —— 卡死比报错难查得多（这一点与 `stop-panel` 上一轮的结论相同）。

**改法**：收口到一个实现（与 `stop-panel.ps1:18-26` 同款，判据三条）：

```powershell
function Wait-EnterIfInteractive {
    param([string]$Prompt = '按回车关闭')
    if ($dryRun) { ...跳过并说明...; return }                       # 演练不问
    try {
        if ([Console]::IsInputRedirected) { ...跳过并说明...; return }        # stdin 被重定向不问
        if (-not [Environment]::UserInteractive) { ...跳过并说明...; return } # 非交互会话不问
    } catch { ...跳过并说明...; return }
    try { Read-Host $Prompt | Out-Null } catch { }
}
```

**跳过时一定打印一行**（`[跳过等待] … 不阻塞：<原提示>`）：不静默消失，否则"为什么没停"又要靠猜。

6 个调用点与语义（全部替换为 `Wait-EnterIfInteractive` / 带自定义提示的版本）：

| 行 | 原语义 |
| --- | --- |
| `:594` | 找不到 npm CLI（`npm ci` 无法进行） |
| `:605` | `npm ci` 失败 |
| `:612` | 无 `package-lock.json`、无法严格安装 |
| `:646` | bot 没进游戏（节点已起，告知别重复启动） |
| `:718` | 拿不到握手 token（未打开面板，告知别重复启动） |
| `:737` | 启动完成，关闭窗口（`Wait-EnterIfInteractive '按回车关闭这个窗口（不影响后台运行）'`） |

## R7-3 **没有**动的东西（明确边界）

`-AllowUnprotectedRcon` / `Resolve-RconExposureGate`（RCON 门禁）与
`-AllowUnprotectedAcl` / `harden-credentials-acl.ps1` 调用与 `switch ($aclCode)`（ACL 门禁）
**一行未改** —— 那是 SEC-03/OPS-08 的成果，本任务只做 EAP 与 `Read-Host` 收口。

> 说明：`git diff scripts/start-panel.ps1` 里能看到 ACL 门禁相关行，是因为该 diff 相对 **HEAD**，
> 而 ACL 门禁是 t1 的改动；本轮的编辑只落在 EAP 行、封装函数、三处容错、以及 6 个 `Read-Host` 调用点。

## R7 验证（真跑，PS 5.1；本机无 pwsh）

**1) 语法解析**

```
$ [System.Management.Automation.Language.Parser]::ParseFile('...\scripts\start-panel.ps1', ...)
PARSE OK
```

**2) 编码：UTF-8 + BOM + CRLF（编辑会剥 BOM，必须复核）**

```
BOM前3字节: 00000000: efbb bf                                  ...
CRLF=737 总行=737
```

> 实测踩到过：编辑工具写回时把 BOM 剥掉，随后 `ParseFile` 立刻报
> `Unexpected token 'APPLY锛堜細鐪熺殑鏀癸級'`（中文被按 ANSI 解）。补回 BOM 后 `PARSE OK`。

**3) grep 断言：裸 `Read-Host` 只剩封装内那一处**

```
$ grep -n 'Read-Host' scripts/start-panel.ps1
42:#   为什么必须收口：Read-Host 在非交互环境（…）        ← 注释
43:#   远程/无控制台会话）会**永久阻塞**…本脚本原来有 6 处裸 Read-Host   ← 注释
66:    try { Read-Host $Prompt | Out-Null } catch { }        ← 唯一的真实调用（封装内）

$ grep -n '^\$ErrorActionPreference' scripts/start-panel.ps1
38:$ErrorActionPreference = 'Stop'
```

**4) 封装的分支行为（AST 抽出函数本体执行，不复制实现；stdin 用 `< /dev/null` 模拟 CI）**

```
--- A) dryRun=$true ---
      [跳过等待] 演练模式（-DryRun / MC_PANEL_NO_SPAWN=1），不阻塞：按回车退出
dryRun 分支耗时 10 ms（应当很小，不阻塞）
--- B) dryRun=$false, stdin 被重定向 ---
      [跳过等待] stdin 被重定向（非交互调用），不阻塞：按回车退出
 redirected=True UserInteractive=True 耗时 1 ms
PASS: 非交互环境未阻塞
EXIT=0
```

诚实边界：本会话里 `[Environment]::UserInteractive` 是 `True`，**"交互式 ⇒ 真的阻塞"分支无法在
无控制台环境里伪造**（喂 stdin 就变成 redirect=True，走的是跳过分支）。所以第 3 条判据（非交互会话）
只能由代码审查保证，行为上验证的是"演练"与"stdin 重定向"两条 —— 而这两条正是计划任务/CI 的实际形态。

**5) `-DryRun` 真跑：门禁行为与本轮修完时一致（exit 1 是预期，不是回归）**

```
$ timeout 240 powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun < /dev/null
304:      [门禁] 有凭据/配置仍对"本机其他账户"可读可写，或提权目录仍可写（体检 exit 3）。
317:              拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
EXIT=1
```

- `EXIT=1`、停在 **ACL 门禁**、**没有**出现 `[0/4]`（未构建、未 spawn）—— 与 t1 完成时的行为**逐字一致**；
- 这次是在 `stdin=/dev/null`（非交互）下跑的，**没有挂死**（240s 超时未触发，进程立刻退出）——
  这正是 OPS-19 要证明的那件事。

**6) 回归：EAP=Stop 没有把任何既有行为改坏**

```
$ node scripts/tests/ops-regression.mjs
ALL PASS: 195 passed, 0 failed
  （含 R7-1 [行为] 门禁 block ⇒ 真跑 start-panel -DryRun 在门禁处终止（exit 1 且没继续往下走）
        R7-1 [行为] 逃生门放行后确实继续往下走（走到了 [0/4] 构建段））

$ node scripts/tests/acl-regression.mjs
ALL PASS: 27 passed, 0 failed, 1 skipped（运行时产物：干净仓库不该有，不计红）
```

## R7 结论 / 残余

- `scripts/start-panel.ps1` 现在与 `stop-panel.ps1` 同口径：**默认 `Stop`**、**交互确认只有一处实现**。
- 残余风险（诚实说明）：`$ErrorActionPreference = 'Stop'` 只覆盖 PowerShell 的**错误**语义，
  不改变"外部命令非 0 退出码"—— 那些仍靠 `$LASTEXITCODE` 显式判定（本脚本里 RCON 自检、`icacls`、
  `npm ci`、构建都已显式判码，未依赖 EAP）。这不是本次遗漏，而是 PowerShell 的固有边界。
- 未执行：`-Apply`、`provision/release/backup`、任何 git 写操作。

---

# r12 真机验证：面板门禁与启动

- 任务：`t24`（attempt 1，attempt_id `8a30ccac-5a20-4e84-9d23-4f32664f3e5b`），执行者 `acl-ops`
- 目的：把复核报告 §10 里「没跑过 `-Apply`，所以不知道门禁在真机上怎样」里**可控的那部分**变成证据
- 严格边界：**只验证门禁与启动行为**；**没有**跑 `-Apply`（未改任何 ACL）、没有改脚本、没有 commit、
  没有跑 provision/release/backup（说明见 §R12.5 关于"停止面板自带冷备"的诚实交代）
- 环境：Windows / PowerShell 5.1；验证前 8080 无监听、无 java、无面板进程

## R12.1 步骤 1：fail closed 真的挡住（exit 1）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun
EXIT=1    （输出 318 行）
```

开头（RCON 门禁这次是**放行**的，因为 t2 已把 `server-ip` 收到 `127.0.0.1`）：

```
      node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
      RCON 门禁：server-ip 已收窄到具体网卡（端口 25575），不是 0.0.0.0，无需防火墙规则
--- 前置门禁：凭据/配置 ACL 体检（只读，不改 ACL）---
```

结尾（ACL 门禁把 `exit 3` 翻译成中文分类 + 修法 + 拒绝启动）：

```
[体检结果] 发现 50 条过宽 ACE。跑一次加 -Apply 收口：
            powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply
            ★ 新增目标（新目录 / 新配置 / 新 token）必须**重跑** -Apply：本脚本是时点快照，不是常驻策略。

      [门禁] 有凭据/配置仍对"本机其他账户"可读可写，或提权目录仍可写（体检 exit 3）。
              这一类里最危险的是 server\plugins 可写 —— 往里投一个 jar 就能以你的身份执行任意代码。
              上面是体检的原始输出 —— 它列出的每个目标就是本脚本认定需要收口的范围。

              修法：
                1) powershell -NoProfile -File scripts\harden-credentials-acl.ps1          # 先看清单与判据
                2) powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply   # 真的收口（由你本人执行）
                3) 之后**新增**的目标（新配置 / 新目录 / 每次重建的 token）都要重跑一次 -Apply
                4) 回滚必须两条都做（只做第一条会**更宽**）：
                   icacls <目标> /inheritance:e
                   icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"
                   或一条命令：powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Rollback

              拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。
              [DRYRUN] 这是门禁的真实结论（与是否 spawn 无关），因此演练同样以 exit 1 结束。
```

**关键断言**：`grep -n '\[0/4\]|\[1/4\]|\[2/4\]|\[3/4\]|\[4/4\]'` → **无任何命中**
⇒ 一个启动阶段都没进入（没构建、没 spawn、没读 token）。

## R12.2 步骤 2：逃生门真的能放行到"准备启动"（exit 0，且不 spawn）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun -AllowUnprotectedAcl
EXIT=0    （输出 348 行）
```

```
  ============================================================
  [风险] -AllowUnprotectedAcl 已生效：正在明确接受"凭据/配置/提权目录未收口"。
         等于承认：同机的其他 Windows 账户可能读到控制台令牌 / API Key / RCON 口令，
         也可能往 server\plugins 投 jar，从而以你的身份执行任意代码。仅供排障时短暂使用。
         正路：跑一次 scripts\harden-credentials-acl.ps1 -Apply，再不带本参数重跑。
  ============================================================

[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...
      [DRYRUN] powershell ... -File "E:\我的世界ai\scripts\release.ps1" -SkipDocker
[1/4] Minecraft 服务器
      [DRYRUN] 本应启动（已短路，不会 spawn）
      [DRYRUN] Start-Process -FilePath "E:\我的世界ai\.tools\jdk-21.0.12.1+1\bin\java.exe" ... -jar "E:\我的世界ai\server\server.jar" nogui
[2/4] mindserver + bot
      [DRYRUN] Start-Process -FilePath "D:\Node\node.exe" -ArgumentList "main.js" ...
[3/4] 等她进游戏
      [DRYRUN] 本应等待 bot 进游戏（Wait-BotSpawned 120s，已跳过）
[4/4] 打开面板（演练：不打开浏览器）
------------------------------------------------------------
  [DRYRUN] 演练完成：前置检查全部通过，未启动任何进程、未打开浏览器。
------------------------------------------------------------
```

**不 spawn 的证据**：跑完立刻复查 `netstat -ano | findstr :8080` → 空；
`tasklist` 的 node PID 集合与基线**完全相同**（3780/27080/31020/22480/1080，仅内存列有抖动）。

## R12.3 步骤 3：真起一次面板再干净停掉（核心证据）

### 3.1 启动前基线

```
8080：空
java：空
node PIDs：1080 22480 27080 31020 3780        ← 都是 harness 自带进程，不是面板
```

### 3.2 真启动（不加 `-DryRun`）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -AllowUnprotectedAcl
```

```
正在启动（冷启动约 15~40 秒）
......      Minecraft 端口已就绪（12s）
...      服务器已完全加载（6s）
[2/4] mindserver + bot
......      mindserver 端口已就绪（12s）
[3/4] 等她进游戏
........................      bot entered the game (48s)          ← bot 真的进游戏了
[4/4] 打开面板
------------------------------------------------------------
  已启动完成。

  · 停止：双击 停止面板.bat（RCON 优雅关服，不会损坏存档）
  · 日志：E:\我的世界ai\logs
------------------------------------------------------------

      [跳过等待] stdin 被重定向（非交互调用），不阻塞：按回车关闭这个窗口（不影响后台运行）
```

**这一行本身就是 t20 修复的真机证据**：脚本走到最后一步时，在**非交互**（`stdin` 重定向）环境下
它**打印一行说明就返回**，而不是像以前那样在 `Read-Host` 上永久挂死。启动脚本随即正常 `exit 0`。

服务端日志同时佐证 bot 进服：

```
[22:51:34 INFO]: UUID of player deepseek is d44c22a0-5412-38a0-9d92-59e6f0fc81b9
[22:51:35 INFO]: deepseek joined the game
```

### 3.3 监听地址（顺带证实 SEC-02 方案 A 生效）

```
$ netstat -ano | findstr ":8080"
  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       22572
```

绑的是 **127.0.0.1**（不是 `0.0.0.0`）—— 与 t2 把 `server-ip` 收到回环、`bind=localhost` 的结论一致。

### 3.4 首页状态码与产物文件名核对

**裸访问**（不带 token）：

```
$ curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:8080/
HTTP 401
$ curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:8080/console
HTTP 401
$ curl ... http://127.0.0.1:8080/console/assets/index-BM0GJk5J.css
HTTP 401   (165 B 的拒绝响应体)
```

这是 **F-WEB-201 的设计**（HTTP 层也要 token），不是故障：不带 token 只能拿到 401。

**带 token**（token 从 `mindcraft/.mindserver-token` 读，36 字符）：

```
$ TOK=$(tr -d '\r\n' < mindcraft/.mindserver-token)
$ curl -s -L -c /tmp/cj.txt -w "HTTP %{http_code}  final=%{url_effective}\n" \
       "http://127.0.0.1:8080/console?token=$TOK"
HTTP 200  final=http://127.0.0.1:8080/console/?token=0192cf0a-f77a-49ac-bd32-0778b792fedd
```

**首页 HTML 里引用的产物**：

```
$ grep -o 'assets/[^"]*' /tmp/home2.html | sort -u
assets/index-BM0GJk5J.css
assets/index-Dmm8aOHf.js
```

**与产物清单逐字相符**：

```
$ python -c "... MANIFEST.json ..."
entryAssets = ['assets/index-BM0GJk5J.css', 'assets/index-Dmm8aOHf.js']
artifact    = {'files': 17, 'hash': 'sha256:430f7a976d10b555f45cfec0f301db21b6ae3c35494403c07cd34549c7b05971'}
generatedAt = 2026-11-15T14:49:46Z      ← 就是本次启动时 release.ps1 刚构建的
```

**静态资源真的能取到字节**（带 token / 或用 token 换来的 cookie 会话）：

```
$ curl -s -o /dev/null -w "css(带token): HTTP %{http_code} size=%{size_download}\n" \
       "http://127.0.0.1:8080/console/assets/index-BM0GJk5J.css?token=$TOK"
css(带token): HTTP 200 size=14558

$ curl -s -L -c /tmp/cj3.txt -o /dev/null "http://127.0.0.1:8080/console?token=$TOK"
$ curl -s -b /tmp/cj3.txt -o /dev/null -w "css(仅cookie): HTTP %{http_code} size=%{size_download}\n" \
       "http://127.0.0.1:8080/console/assets/index-BM0GJk5J.css"
css(仅cookie): HTTP 200 size=14558
```

⇒ 首页 200、entryAssets 与清单一致、静态资源 200 且有真实字节（14558 B）：
**"被服务的产物 = 清单里被校验的产物"这条链路在真机上成立**。

### 3.5 干净停止

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stop-panel.ps1        (STOP_EXIT=0)
============================================================
    停止面板 / 优雅关服
============================================================

node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
1) 优雅停止 Minecraft 服务器（RCON stop）...
   已发出停止指令，等它自己刷盘退出（5~15 秒）
   已确认 Minecraft 退出（25565 端口已关闭）
2) 停止 agent 并关闭 mindserver...
完成。
...
自动备份：
  · 自动备份：服务端已停，开始冷备（keep=7，excludeSecrets=True）
  · 自动备份：完成
```

### 3.6 清理复查（硬要求）

```
$ netstat -ano | findstr ":8080"
(空)                                                  ← ✅ 端口已释放

$ 三个端口的 LISTENING 检查
  :8080   ✅ 无 LISTENING
  :25565  ✅ 无 LISTENING
  :25575  ✅ 无 LISTENING

$ 按 PID 复核我启动的进程
PID 22572 已退出 ✓      （mindserver / 8080 监听者）
PID 37236 已退出 ✓      （面板侧 node）
PID 34616 已退出 ✓      （Minecraft java）
PID 33580 已退出 ✓      （启动脚本自身）

$ java 复查
(空)  ⇒ 无孤儿 java
```

`25565/25575` 上残留的是 `TIME_WAIT`（连接关闭后的正常 TCP 残影，**不是 LISTENING**），已在上面的
LISTENING 检查里逐个确认。

**关于"多出来的 node PID"**（不能想当然，逐个查明）：

```
PID 13532   node.exe  "D:\Node\node.exe" tools/unit_all.mjs    ParentPID 35496   Created 22:55:42
PID 2000    已自行退出（瞬时进程）
```

`13532` 的 command line 是 **`node tools/unit_all.mjs`** —— 那是**另一位队友当时正在跑的测试**，
创建时间 22:55:42 晚于面板停止（22:53），且不监听任何端口；与本次面板启动**无关**，也不是孤儿。
面板自身的 node（22572/37236）已按 PID 逐个确认退出。

## R12.4 这次证明了什么 / 仍没证明什么

**已证明（真机证据）**

1. **fail closed 在真机上成立**：ACL 体检 `exit 3` ⇒ 门禁翻译成中文分类 + 修法 ⇒ `exit 1`，
   且**一个启动阶段都没进入**（无任何 `[n/4]`）。
2. **逃生门是"显式才放行"**：带 `-AllowUnprotectedAcl` 才越过，并打印红字风险声明；不带就不放行。
3. **DryRun 真的零副作用**：跑完 8080 仍空、node PID 集合与基线逐字相同。
4. **启动全链路可用**：Minecraft 12s 就绪 → 完全加载 → mindserver 12s → **bot 真的进游戏（48s）**
   → 打印"已启动完成"，退出码 0。
5. **t20 修复在真机上生效**：脚本最后一步在非交互环境**不挂死**，打印
   `[跳过等待] stdin 被重定向（非交互调用），不阻塞` 后正常返回。
6. **监听口径与 SEC-02 方案 A 一致**：8080 绑 `127.0.0.1`（非 `0.0.0.0`）。
7. **产物链路一致**：首页 200；`entryAssets` 的两个文件名与首页引用逐字一致；
   静态资源带 token/cookie 取到 200 + 14558 B 真实字节；`generatedAt` 是本次启动时刚构建的。
8. **停止干净**：RCON 优雅关服（`已确认 Minecraft 退出`）、8080/25565/25575 全部无 LISTENING、
   无孤儿 java、面板 node 按 PID 逐个确认退出。

**仍没证明（诚实边界）**

1. **`-Apply` 之后的真实 ACL 形态**：本次**完全没跑 `-Apply`**，所以"收口完成后 DACL 长什么样、
   应用是否仍可读写、门禁是否转为 `exit 0` 放行"**仍是未验证**。这正是留给用户亲手做的那一步
   （且本机 ACL 含 agent 沙箱主体，`-Apply` 会把它们一并收掉 —— 见 §7 的风险说明）。
2. **交互式（有控制台）下"真的会停下等回车"**：本次全程 `stdin` 重定向，
   走的是"跳过等待"分支；`[Environment]::UserInteractive = True` 且非重定向的那条分支无法在
   无控制台环境里伪造（与 t20 台账里的说明一致）。
3. **"同机其他账户读不到凭据"**：这取决于 `-Apply` 的落地结果，本次未验证（同第 1 条）。
4. **停止面板的自动冷备内容正确性**：它在 `stop-panel.ps1` 的设计流程里自动触发（不是本次主动调用
   `backup-world.ps1`），本次只确认"跑完了"，没有校验备份包内容（属 backup 链的验证范围）。

## R12.5 诚实交代：本次唯一一次"非验证性写入"

`scripts/stop-panel.ps1` 的**设计行为**里包含"服务端已停 ⇒ 自动冷备（keep=7, excludeSecrets=True）"，
所以按任务要求用"停止面板"停服时，它自动做了一次冷备（写到 `backups/`）。
这**不是我另跑的 backup 脚本**，而是停止流程自带的步骤；考虑到任务要求"用 `停止面板.bat` 停掉"，
无法两全，故如实记录。除此之外本次没有任何写操作：没跑 `-Apply`、没改 ACL、没改脚本、没 commit。
