# 第十一轮审计 · 安全（认证 / 授权 / 注入 / 密钥 / 网络暴露 / 依赖）

审计对象：`web/src/api/*`、`mindcraft/src/mindcraft/*`（控制面）、`mindcraft/src/agent/{speak,coder,library/secrets_vault,library/board_store}.js`、`mindcraft/src/process/*`、`scripts/{harden-credentials-acl,deny-rcon-25575-in,start-panel}.ps1`、`config/*.json`、`server/server.properties`、`mindcraft/docker-compose.yml`、两份 `package-lock.json`。
审计方式：**只读**静态审计 + 只读取证（`icacls` / `Get-Acl` / 读 lock 文件）。**未执行** `npm install`、未运行任何会改变系统状态的脚本（含 `-Apply`）、未改动任何源码与配置。
行号约定：所有 `file:line` 均按本仓当前工作区内容逐一打开核对（`docs/audit-r11/ops.md` 已覆盖的相邻问题本文只做交叉引用，不重复计数）。
产出：本文。共 11 条（高 2 / 中 3 / 低 5 / 待确认 1），另附「已核对且判定为安全」清单，避免下轮重复劳动。

---

## 0. 结论速览（按严重度排序）

| ID | 严重度 | 一句话 | 位置 |
|---|---|---|---|
| SEC-01 | 高 | `server/`（含 `server/plugins`）、`config/`、`backups/`、`logs/` 对 `Authenticated Users` 有 **Modify** ⇒ 本机任意已认证用户可投放插件 jar（代码执行）、删换 `ops.json`/`server.properties` | `scripts/harden-credentials-acl.ps1:57` + 实测 DACL |
| SEC-02 | 高 | 离线模式 + 监听全网卡 + 名白名单：改名即冒充 `HEAVENZEH` 拿到 bot **OWNER** 权限（`!newAction` = 本机代码执行） | `server/server.properties:54,38` / `config/network.json:9,13` |
| SEC-03 | 中 | 凭据/配置 ACL 加固**只体检不阻断**、`-Apply` 从不自动执行；`config/*.json` 实测仍是继承的过宽 DACL | `scripts/start-panel.ps1:320-328` / `config/network.json` 实测 |
| SEC-04 | 中 | `config/backup.json` 的 `excludeSecrets` 可被本机用户改写 ⇒ 下一次自动备份把**明文 RCON 口令**打进 `backups/`（而 `backups/` 同属可写） | `config/backup.json:11` + `scripts/backup-world.ps1` |
| SEC-05 | 中 | RCON 25575 监听 `0.0.0.0`，唯一缓解是**不入库、换机失效**的防火墙规则；且加固脚本注释谎称口令已轮换为 48 位（实测仍是 **32 位**） | `server/server.properties:14,47,54` / `scripts/deny-rcon-25575-in.ps1:12` |
| SEC-06 | 低 | `chat-message` 把调用方**整份 payload** 转进目标 bot 的会话队列（进 LLM 上下文），与 `send-message` 的白名单拷贝口径不一致 | `mindcraft/src/mindcraft/mindserver.js:2716` |
| SEC-07 | 低 | 有副作用的 socket 事件没有幂等键/请求号 ⇒ 超时「结果未知」后人工重试会**重复执行**（启停/重启/建 agent） | `web/src/api/ack-core.mjs` + `mindserver.js` 事件层 |
| SEC-08 | 低 | `minecraft_version` 属运行期可设白名单字段，其值直接流进 `minecraft-assets` 的版本解析，无格式/白名单校验 | `auth_gate.js:301` → `mindserver.js:1901-1906` |
| SEC-09 | 低 | Windows TTS 临时音频名 `tts_${Date.now()}.mp3` 可预测、同毫秒并发会互相覆盖 | `mindcraft/src/agent/speak.js:193` |
| SEC-10 | 低 | 生产依赖树里被拖入**嵌套的 `mineflayer@2.41.0`**（+ `require-self`、`typescript@3.9.7`），与主干的 `4.39.0` 完全两套 | `mindcraft/package-lock.json`（`mineflayer-pvp → mineflayer-utils`） |
| SEC-11 | 待确认 | 仓库根带 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` 完整性标签 —— 低完整性进程（沙箱化浏览器等）能否写入需实测 | `icacls 'E:\我的世界ai'` |

---

## 1. 高

### SEC-01 凭据所在目录仍对 `Authenticated Users` 可写 —— 插件目录可写 = 本机代码执行

- **位置**：`scripts/harden-credentials-acl.ps1:57`（`$dirTargets = @('mindcraft')`）；受影响的实测对象：`E:\我的世界ai\server`、`E:\我的世界ai\server\plugins`、`E:\我的世界ai\config`、`E:\我的世界ai\backups`、`E:\我的世界ai\logs`。
- **证据摘录**（本机实测，只读取证）：

  `icacls 'E:\我的世界ai\server\plugins'`
  ```
  NT AUTHORITY\Authenticated Users:(I)(M)
  NT AUTHORITY\Authenticated Users:(I)(OI)(CI)(IO)(M)
  ```
  `icacls 'E:\'`（继承源头）
  ```
  NT AUTHORITY\Authenticated Users:(M)
  NT AUTHORITY\Authenticated Users:(OI)(CI)(IO)(M)
  ```
  而 `mindcraft/` 已被显式收口（对照组，证明脚本本身有效）：
  ```
  E:\我的世界ai\mindcraft NT AUTHORITY\Authenticated Users:(OI)(CI)(RX)
  ```

- **攻击路径 / 影响**：本仓的加固脚本**只把 `mindcraft` 放进 `$dirTargets`**，其余目录从 `E:\` 根继承 `Authenticated Users:(OI)(CI)(IO)(M)`。于是**同机任意已认证用户**（非管理员的标准账户、任何以他人身份跑的服务）在下列任一目录都有写/删权限：

  1. **`server/plugins/` 可写 ⇒ 任意代码执行**（最严重）。投放一个 `*.jar`（Paper 会加载 `plugins/` 下所有 jar），下次服务端启动即以**运行服务端那个账户（本机是 `zeh`）**的身份执行任意代码。这不是"读泄漏"，是直接的权限提升到运营者账户。
  2. **`server/` 目录可写 ⇒ 删换已被加固的凭据文件**。`server/server.properties` 文件自身 DACL 已收口成三条主体（实测 `protected=True`），但**父目录的 `FILE_DELETE_CHILD` 让"删掉再放一个"成立** —— 这正是脚本自己在 `:138-139` 写下的威胁模型：*"Authenticated Users:(M) 意味着别人可以把 keys.json 删掉再放一个（文件自身 ACL 收得再紧也没用，因为目录允许 DeleteChild）"*。换上自己的 `server.properties`（`enable-rcon=true` + 已知口令）或 `ops.json`（把自己加成 lv4 op）即可完整接管 MC 服务端。
  3. **`config/` 可写 ⇒ 改准入策略**（见 SEC-03/SEC-04），**`backups/` 可写 ⇒ 改/删备份**（备份是唯一的存档回滚材料，删掉即不可恢复）。
  4. 注：`E:\我的世界ai` 上有一条 `Everyone:(CI)(DENY)(DC)`，但它带 **(CI) 继承标志且作用对象是"子容器"**，对根目录下的**文件**不构成删除保护；实测 `server/plugins` 仍是 `(I)(M)` 即为其反证。

- **根因**：`harden-credentials-acl.ps1:33` 的注释说明 `-GuardParentWrites` 就是为这条威胁设计的，但 `:57` 的 `$dirTargets` 只列了 `mindcraft`；且 `-GuardParentWrites` 是**可选开关**（`:189` 的 `if ($IncludeParents -or $GuardParentWrites)`），默认不启用。
- **修复建议**（具体到行）：
  1. `scripts/harden-credentials-acl.ps1:57` 改为
     ```powershell
     $dirTargets = @('mindcraft', 'server', 'config', 'backups', 'logs', 'web', 'scripts')
     ```
     （`mindcraft` 已收口，`Set-DirWriteGuard` 幂等，重复包含无害。）
  2. `scripts/harden-credentials-acl.ps1:189` 去掉"必须显式开开关"的前置条件，把目录去写收口默认执行；至少要单独开一个 `-ApplyDirsOnly` 之类的默认入口。
  3. 在 `scripts/start-panel.ps1:320-328` 把"目录去写"这一项纳入**门禁**（见 SEC-03），不再只是警告。
  4. 纵深防御：给 Paper 配 `plugins/` 只读（或把插件目录移出可写区），并在 `server/plugins` 上单独留 Deny ACE 给 `Authenticated Users`（写/删）。
- **验证方式**：
  ```powershell
  icacls 'E:\我的世界ai\server\plugins'   # 期望：Authenticated Users 只剩 (RX)，无 (M)/(W)/(D)
  icacls 'E:\我的世界ai\config'           # 同上
  powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply -GuardParentWrites
  # 复验：再用一个「标准用户」账户实测 New-Item 'E:\我的世界ai\server\plugins\x.jar' 应失败
  ```

### SEC-02 离线模式 + 监听全网卡 + 名单内名字 ⇒ 冒名取得 bot 的 OWNER 权限（= 代码执行）

- **位置**：`server/server.properties:38`（`online-mode=false`）、`:54`（`server-ip=` 空 ⇒ 监听 `0.0.0.0`）、`:64`（`white-list=true`）；`config/network.json:9`（`"bind": "all"`）、`:13`（`"onlineMode": false`）、`:14-16`（名单里只有 `HEAVENZEH`）；判据与告警实现见 `mindcraft/src/mindcraft/offline_identity_risk.js:52-63`。
- **证据摘录**：
  ```
  server/server.properties:14  enable-rcon=true
  server/server.properties:38  online-mode=false
  server/server.properties:54  server-ip=
  config/network.json:9          "bind": "all",
  config/network.json:14         "players": [ "HEAVENZEH" ]
  ```
  `offline_identity_risk.js:53-54`
  ```js
  if (whiteList) {
      findings.push('white-list 只校验**名字**，挡得住名单外的人，挡不住有人把名字改成名单上那个。');
  ```
- **攻击路径 / 影响**：同网段（家 Wi-Fi、手机热点、咖啡厅、任何连到同一广播域的机器）任何人都能连进 25565。离线模式下玩家 UUID 由**名字**派生（`MD5('OfflinePlayer:'+name)`），`white-list` 只比对名字 ⇒ 把游戏名改成 `HEAVENZEH` 即被当作主人。而 bot 的权限等级由 `from`（玩家名）查表得到，于是攻击者拿到 **OWNER 级**，进而可用 `!newAction` 让 bot **写并执行任意 JS**（`src/agent/coder.js` 的 `eval(code)()` 路径）——按项目自己的定级，这等于把本机 root 交出去。
- **诚实边界**：这是**已被识别、明确留待用户拍板**的风险（`config/network.json:8` 的 `_剩余风险`、`offline_identity_risk.js:63` 的告警、F-SEC-204）。之所以仍作为本轮 high 列出：它是当前**实际线上配置**（不是历史配置），且三选一处置至今未落地 —— 审计结论应当是「仍然敞着」，而不是「已修复」。
- **修复建议**（三选一，需用户拍板；脚本无法替用户选，因为三者都改变日常用法）：
  - **A（推荐，代价最小）**：`config/network.json:9` 改 `"bind": "localhost"`，然后 `node tools/server-net.mjs apply` → `server.properties:54` 写入 `server-ip=127.0.0.1`。局域网/手机连接失效，但主人身份不可再冒用。
  - **B（保留局域网）**：`config/network.json:13` 改 `"onlineMode": true` 并 apply（Android/盗版客户端会被拒），或装一个离线模式可用的登录插件（AuthMe 之类）做密码校验。
  - **C（明确接受）**：维持现状，但把 `config/network.json:8` 的 `_剩余风险` 升级为启动硬告警（现在只有 `renderOfflineIdentityWarning`，是否打印取决于调用点），并**同时**把 SEC-01/SEC-03 修掉 —— 否则"本机另一个账户"与"同网段任意人"是两条独立的等价入口。
- **验证方式**：`node tools/server-net.mjs apply` 后 `Get-Content server\server.properties | Select-String 'server-ip|online-mode'`；另用第二台机器/手机实测改名登录，应被 `white-list` 或正版校验拒绝。

---

## 2. 中

### SEC-03 凭据/配置 ACL 加固只「体检」不「阻断」，`-Apply` 从不自动执行 ⇒ 线上长期停留在未加固状态

- **位置**：`scripts/start-panel.ps1:320-328`（调用体检脚本、**只判断 `exit 3` 且仅 `Write-Warn2`**）；`scripts/harden-credentials-acl.ps1:47-56`（`$fileTargets`，`:55` 为 `'config\*.json'`）；实测对象 `config/network.json`、`config/backup.json`。
- **证据摘录**：
  `scripts/start-panel.ps1:323-327`
  ```powershell
      & powershell -NoProfile -ExecutionPolicy Bypass -File $aclScript | Out-Null
      if ($LASTEXITCODE -eq 3) {
          Write-Warn2 '[警告] 有凭据类文件仍是"本机所有用户可读"（体检 exit 3）。'
          Write-Warn2 '        修法：powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply'
  ```
  本机实测（`Get-Acl`，只读）：`config/network.json` 与 `config/backup.json` 均为 `AreAccessRulesProtected=False`，且含
  ```
  NT AUTHORITY\Authenticated Users | Modify, Synchronize | Allow
  BUILTIN\Users | ReadAndExecute, Synchronize | Allow
  ```
  而 `mindcraft/keys.json`、`server/server.properties` 已是 `protected=True` 的三主体收口 —— 说明 `-Apply` **确实跑过**，但 `config\*.json` 这一档（R6 #55 才加进目标表）**没有随之重新 Apply**。
- **攻击路径 / 影响**：两个问题叠加 ——
  1. **覆盖面已写入脚本但从未落地**：`$fileTargets` 声明了 `config\*.json`，实际文件仍是继承来的 `Authenticated Users:Modify`。通配展开逻辑本身是对的（`scripts/harden-credentials-acl.ps1:178-183` 用 `Get-Item -Path` 支持通配，`:55` 不在"精确路径分支"里），所以**不是通配 bug，是"从未再 Apply 一次"**。
  2. **门禁只是警告**：`:324` 只认 `exit 3`，且 `Write-Warn2` 后**继续启动**。于是"体检红 → 警告一行 → 面板照常起来"成为稳态，没人会回来处理；本轮实测状态即该稳态的结果。任何一次以后的 `git pull` / 换机 / 新建 `config/*.json` 都会重新落回未加固。
- **修复建议**：
  1. `scripts/start-panel.ps1:324-327`：把 ACL 体检从"警告"升级为**门禁**，与 RCON 门禁（`:266-317`）同款 `exit 1`；并提供与 `-AllowUnprotectedRcon` 对称的显式放行开关（如 `-AllowBroadCredentialAcl`），避免把开发机彻底锁死。
  2. `scripts/harden-credentials-acl.ps1:209` 与 `scripts/start-panel.ps1:326` 的提示文案里补一句：*"新增到 `$fileTargets` 的条目必须重新跑一次 `-Apply`，否则只是声明"*。
  3. 把 `'config\*.yml'` 一并加入 `$fileTargets`（`config/worldguard-regions.yml` 目前不在任何目标里）。
  4. 一次性动作：`powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply -GuardParentWrites`。
- **验证方式**：
  ```powershell
  powershell -NoProfile -File scripts\harden-credentials-acl.ps1          # 期望 exit 0
  (Get-Acl 'E:\我的世界ai\config\network.json').AreAccessRulesProtected    # 期望 True
  ```

### SEC-04 `config/backup.json` 的 `excludeSecrets` 可被本机用户改写 ⇒ 自动备份把明文 RCON 口令写进 `backups/`

- **位置**：`config/backup.json:11`（`"excludeSecrets": true`）；消费点 `scripts/backup-world.ps1:81`（`-ExcludeSecrets` 默认取该键）、`:181`（`$secretsSource = 'config/backup.json'`）、`:1033`（脱敏提示）；泄漏落点 `backups/`（实测 `Authenticated Users:Modify`，见 SEC-01）。
- **证据摘录**：
  ```json
  config/backup.json:7   "enabled": true,
  config/backup.json:11  "excludeSecrets": true
  ```
  `scripts/backup-world.ps1:81`
  ```
  不传则按 `config/backup.json` 的 `excludeSecrets`（默认 true ⇒ 抹空）。
  ```
- **攻击路径 / 影响**：`config/backup.json` 实测对 `Authenticated Users` 是 `Modify`（SEC-03）。本机一个标准用户把它改成 `"excludeSecrets": false`（一行 JSON，无需管理员）后：
  1. 下一次**自动**备份（停服备份 或 每日 04:30 的计划任务）就会把 `server/server.properties` **原样**打进 zip —— 包含 `rcon.password`；
  2. 备份落在 `backups/`，而该目录同样对 `Authenticated Users` 可写**可读**（`BUILTIN\Users:(RX)` + `Authenticated Users:(M)`）；
  3. 攻击者读 zip 拿到 48/32 位 RCON 口令 → 直连 25575（该端口监听 `0.0.0.0`，见 SEC-05）→ 以服务端身份执行 `op <自己>` / `stop` / 任意原版命令。

  也就是说：`server.properties` 的**文件级**加固（实测已 `protected=True`）被"改配置让备份自己吐出口令"从侧门绕开了。这条链**不需要** SEC-01 的删换文件能力，只要"能写 `config/`"。
- **修复建议**：
  1. `scripts/backup-world.ps1:181` 改为**不接受**配置文件里的 `includeSecrets`：口令脱敏只允许来自**命令行显式参数**（人当场输入），配置文件只允许"更严"方向（`excludeSecrets=false` 直接判为非法并 exit 非 0）。
  2. `config/backup.json` 的 ACL 由 SEC-03 一并收口；即便收口，第 1 条仍应做（配置可被有意的管理员改错）。
  3. 备份包内不含明文口令，改为写入 `rcon.password=<REDACTED>`（`scripts/backup-world.ps1:1033` 已有脱敏实现，只需让它成为唯一路径）。
- **验证方式**：把 `excludeSecrets` 改成 `false` 后跑 `scripts\backup-world.ps1`，**期望**脚本拒绝执行或仍产出脱敏包：
  ```powershell
  # 解包后断言无口令
  Expand-Archive <新备份>.zip -DestinationPath $env:TEMP\bkchk -Force
  Select-String -Path "$env:TEMP\bkchk\server-config\server\server.properties" -Pattern 'rcon.password' # 期望值为空
  ```

### SEC-05 RCON 25575 全网卡监听，唯一缓解是不入库的防火墙规则；且加固脚本注释谎报口令强度

- **位置**：`server/server.properties:14`（`enable-rcon=true`）、`:46`（`rcon.password=434de...`）、`:47`（`rcon.port=25575`）、`:54`（`server-ip=` 空）；`scripts/deny-rcon-25575-in.ps1:12`。
- **证据摘录**：
  ```
  server/server.properties:46  rcon.password=434de20eb9ffbf1fd172b74503143244
  server/server.properties:54  server-ip=
  ```
  `scripts/deny-rcon-25575-in.ps1:12`
  ```
  #   · rcon.password 已从 32 位轮换为 48 位随机串（爆破不可行）
  ```
  实测字符数：**32**（`grep -oP '(?<=rcon.password=).*' | awk '{print length($0)}'` → `32`）。
- **攻击路径 / 影响**：
  1. **暴露面**：Paper 1.21.8 没有独立的 rcon 绑定参数，`server-ip=` 空 ⇒ RCON 连同 25565 一起监听 `0.0.0.0:25575`。同网段任何机器可直连（明文协议、无速率限制）。活下来的唯一防线是 Windows 防火墙规则 `deny-rcon-25575-in`，而这条规则**不入库、换机即失效**（脚本 `:21` 自己承认）。缓解力度依赖"用户是否在每台机器上双击过一次 `收紧RCON.bat`"，属于部署硬要求而非代码保证。
  2. **注释与事实不符（本条重点）**：`deny-rcon-25575-in.ps1:12` 声称口令"已从 32 位轮换为 48 位"，但实测 `server.properties:46` **仍是 32 位**。这不是零成本的口误：安全加固脚本的头注释是后续审计者/运维判断"这条已经处理过、不必再看"的**唯一依据**。一旦下一个人读到"48 位"就跳过复核，真实强度（32 hex = 128 bit 熵）虽然仍不可爆破，但**"已轮换"这件事是假的** —— 说明要么轮换没做，要么做了没生效，两种都需要查（很可能是轮换后又被某次 `server-net.mjs apply` 用旧备份覆盖回去了）。
  3. 补充：口令明文存在 `server.properties` 里，正是 SEC-04 的泄漏源。
- **修复建议**：
  1. 立即复核口令是否真的轮换过：`Get-Content server\server.properties | Select-String rcon.password`，若确为 32 位则重新生成 48 位并重启，同时确认 `server-net.mjs apply` 不会把旧口令写回（检查 `server.properties` 备份/还原链路）。
  2. `scripts/deny-rcon-25575-in.ps1:12` 改为**可验证的表述**（如"口令长度由 `-Verify` 一并检查"），或直接删掉这句断言 —— 断言式注释必须能被脚本验证，否则就是误导。
  3. 给 `-Verify` 增加第 5 项断言：`rcon.password` 长度 ≥ 48 且不为占位值，退出码 5 = 口令强度不足。这样"口令强度"与"防火墙"一起纳入 `start-panel.ps1:249-259` 的门禁。
  4. 长线：`enable-rcon=false`（代价：`停止面板.bat` 失去优雅关服），或把 RCON 换成只走 `127.0.0.1` 的中继。
- **验证方式**：
  ```powershell
  (Select-String -Path server\server.properties -Pattern '^rcon.password=(.*)$').Matches.Groups[1].Value.Length   # 期望 >= 48
  powershell -NoProfile -File scripts\deny-rcon-25575-in.ps1 -Verify ; $LASTEXITCODE   # 期望 0
  Test-NetConnection -ComputerName <同网段另一台机> -Port 25575                        # 期望失败
  ```

---

## 3. 低

### SEC-06 `chat-message` 把整份 payload 转进目标 bot 的会话队列（提示注入面），与 `send-message` 的白名单口径不一致

- **位置**：`mindcraft/src/mindcraft/mindserver.js:2716`（转发原文）；对照 `:890`（`send-message` 只拷贝 `{from, message}`）；下游 `mindcraft/src/agent/conversation.js:193,212`（`receiveFromBot(sender, received)` → `convo.queue(received)`）。
- **证据摘录**：
  ```js
  // mindserver.js:2716
  target.socket.emit('chat-message', curAgentName, json);
  // mindserver.js:890（对照组：白名单拷贝）
  target.socket.emit('send-message', { from: data.from, message: data.message });
  ```
- **攻击路径 / 影响**：`send-message` 在 P1-1 里被专门改成"白名单拷贝"，注释写明理由（*不把调用方的其它字段原样塞进 bot*）。`chat-message` 没有跟上：`json` 整份进目标 bot 的 `convo.queue()`，最终成为该 bot 的 LLM 上下文。于是持 **agent 凭据**的连接可向任意其它 agent 注入**任意结构化字段**（`start` / `ignore_until_start` / 任意附加键），影响目标 bot 的会话状态与提示内容。
  **诚实边界**：需要合法 agent 凭据 ⇒ 本机同 owner 的 bot 之间才成立，跨信任域目前**不成立**（`VISITOR_JUDGEMENT_WIRED=false`，`mindserver.js:1007`；联邦侧 `federation.js` 目前只有名片/凭证落库，没有把远端消息桥进 `chat-message`）。所以现在只是"内部一致性 + 提示注入纵深"问题，一旦接上访客/联邦就是越权面。
- **修复建议**：`mindserver.js:2716` 改为白名单拷贝，与 `:890` 同口径：
  ```js
  const safe = { message: json.message };
  if (json.start === true) safe.start = true;          // 只放行已知语义字段
  target.socket.emit('chat-message', curAgentName, safe);
  ```
  并在 `conversation.js:193` 处对未知键显式忽略（防上游再漏）。
- **验证方式**：`tools/wiring_events_read_unit.mjs` / `tools/sec_review_unit.mjs` 增一条断言：发 `chat-message` 时带 `{message:'hi', evil:'x'}`，目标收到的对象**不得**含 `evil`。

### SEC-07 有副作用的 socket 事件无幂等键 ⇒ 超时「结果未知」后人工重试会重复执行

- **位置**：`web/src/api/ack-core.mjs:97-99`（超时即 `UNKNOWN_RESULT`）、`web/src/api/socket.ts:188-213`（`emitControl` 同口径）；服务端事件（`mindserver.js:2747 restart-agent`、`:2413 start-server`、`:2421 stop-server`、`create-agent`/`destroy-agent`）均无请求号/去重表。
- **证据摘录**：
  ```js
  // ack-core.mjs:97-99
  timer = setTimeout(() => {
    finish(reject, new AckError('UNKNOWN_RESULT', event, unknownMessage))
  }, waitMs)
  ```
- **攻击路径 / 影响**：客户端已正确做到"断线不发、超时只报结果未知"，但它无法区分"服务端没收到"与"服务端已执行但回执丢了"。用户看到"结果未知"后的自然动作是再点一次 ⇒ `restart-agent` / `start-server` 被**执行两次**。对 `create-agent` 是重复建进程（可能有唯一名保护），对 `server-stop`/`start-server` 是重复停/起。严格说这是**可用性/一致性**缺陷，列入安全栏是因为它出现在"破坏性控制面"上，且与"重放"同一根因。
  **诚实边界**：需要面板凭据（= 可信操作者），不是越权。
- **修复建议**：服务端给破坏性事件加**幂等键**：客户端每次请求生成 `requestId`（`crypto.randomUUID()`）随载荷发出；`mindserver.js` 在 `io.on('connection')` 内维护 `Map<requestId, ack结果>`（TTL 5 分钟，容量上限），重复 `requestId` 直接回放上次的 ack 而**不再执行**。改动集中在 `emitControl` + 各破坏性 handler 的入口，不动业务逻辑。
- **验证方式**：单测注入同一个 `requestId` 调两次 `restart-agent`，断言底层 `cleanKill()` 只被调用一次。

### SEC-08 `minecraft_version` 运行期可设，其值直接流进 `minecraft-assets` 的版本解析（无格式校验）

- **位置**：`mindcraft/src/mindcraft/auth_gate.js:301`（`SAFE_RUNTIME_SETTINGS` 含 `'minecraft_version'`）→ `mindserver.js:1982-1985`（作为 `candidates` 首选）→ `:1904-1906`（`mcAssetsFactory(ver)`）。
- **证据摘录**：
  ```js
  // auth_gate.js:301
  'minecraft_version', 'host', 'port', 'auth', 'base_profile', 'load_memory',
  // mindserver.js:1982-1985
  const preferred = conn?.settings?.minecraft_version;
  if (preferred && preferred !== 'auto') candidates.push(preferred);
  ```
- **攻击路径 / 影响**：`minecraft-assets` 按版本号去解析数据/路径。`ver` 完全由面板输入、无 `^[0-9.]+$` 之类的格式校验，直接进第三方库的版本解析函数。影响被限制在三处：① 只有**面板凭据**能改（`set-agent-settings` 有 `requirePanel`，`:2726`）；② `/assets/item/:agent/:name.png` 里 `itemName` 已白名单（`:1977` 的 `^[a-z0-9_]{1,64}$`），所以**不构成**任意文件读；③ 异常在 `:1926` 的 `catch {}` 里被吞掉。因此定为 low：真正的风险是"第三方库内部怎么用这个字符串不可控 + 静默失败"，而不是已证实的穿越。
- **修复建议**：`mindserver.js:1984` 前加格式闸：
  ```js
  if (typeof preferred === 'string' && /^\d{1,2}\.\d{1,2}(\.\d{1,2})?$/.test(preferred)) candidates.push(preferred);
  ```
  同时 `auth_gate.js:301` 的 `minecraft_version` 在 `sanitizeAgentSettings` 里按同一正则过滤（非法值丢弃并告警，与 `dropped` 同路径）。
- **验证方式**：`POST`/`emit` `set-agent-settings` 带 `minecraft_version: '../../etc'`，期望被丢弃并出现一条 `丢弃非白名单字段` 告警；请求 `/assets/item/<agent>/stone.png` 仍返回正常图。

### SEC-09 Windows TTS 临时文件名可预测、同毫秒并发会互相覆盖

- **位置**：`mindcraft/src/agent/speak.js:193`。
- **证据摘录**：
  ```js
  const tmpPath = path.join(os.tmpdir(), `tts_${Date.now()}.mp3`);
  await fs.writeFile(tmpPath, Buffer.from(audioData, 'base64'));
  ```
- **攻击路径 / 影响**：`Date.now()` 只有毫秒精度 —— 同一毫秒内排队的两条语音会算出**同一个路径**，后写覆盖先写（`fs.writeFile` 默认覆盖）；随后两个 `ffplay` 各读同一文件、各 `unlink` 一次（第二次 `unlink` 失败已被 `:201` 的注释与 catch 容忍）。表现为"偶尔播错/播不出来"，不是安全边界问题。Windows 的 `%TEMP%` 是按用户 ACL 的，所以**不构成**跨用户符号链接攻击（Linux 上若 `TMPDIR` 共享则另说）。
- **修复建议**：`speak.js:193` 改为不可预测且唯一：
  ```js
  const tmpPath = path.join(os.tmpdir(), `tts_${randomUUID()}.mp3`);
  ```
  并在 `:194` 用 `fs.writeFile(tmpPath, buf, { flag: 'wx' })`（已存在即失败，杜绝覆盖）。
- **验证方式**：连发两条语音（同一毫秒排队），断言生成两个不同临时文件、播放队列顺序正常。

### SEC-10 生产依赖树被拖入嵌套的 `mineflayer@2.41.0`（+ `require-self`、`typescript@3.9.7`）

- **位置**：`mindcraft/package-lock.json` —— `node_modules/mineflayer-utils` 的依赖声明为 `{"@types/node":"^14.0.27","mineflayer":"^2.27.0","prismarine-entity":"^1.0.0","require-self":"^0.2.3","typescript":"^3.9.7"}`，实际装入 `mineflayer-utils/node_modules/mineflayer = 2.41.0`；引入链：`mineflayer-pvp`（**直接依赖**，`package.json:24` 区域的 `"mineflayer-pvp": "^1.3.2"`）→ `mineflayer-utils:^0.1.4`。
- **证据摘录**：
  ```
  node_modules/mineflayer-pvp -> {"mineflayer":"^4.0.0","mineflayer-pathfinder":"^2.0.0","mineflayer-utils":"^0.1.4"}
  node_modules/mineflayer-utils -> {"mineflayer":"^2.27.0","require-self":"^0.2.3","typescript":"^3.9.7"}
  mineflayer-utils/node_modules/mineflayer = 2.41.0
  ```
- **攻击路径 / 影响**：主干的 `mineflayer@4.39.0` 是**精确钉版**（且 `patches/` 按它打补丁），但依赖树里同时存在一份 2020 年的 `2.41.0`。任何 `require('mineflayer-utils')`（或该包内部 `require('mineflayer')`）会走**完全不同、且从未被本仓审计/打过补丁**的代码路径 —— 这是"同一件事有两个实现"的经典形态，也是供应链面：`require-self`（历史上有 `node_modules` 自链接 hack）、`typescript@3.9.7`（2020 年版本，只在 build 期需要）被装进**生产** `node_modules`。
  **待确认**：`src/` 内**没有**任何 `require/import 'mineflayer-utils'`（已 grep 全仓为 0 命中），所以当前**很可能不可达**；需要确认 `mineflayer-pvp` 的运行时分支是否真的加载它。
- **修复建议**：
  1. `mindcraft/package.json` 的 `overrides` 里加 `"mineflayer-utils": { "mineflayer": "$mineflayer" }`（强行统一到 4.39.0），或在确认不可达后加 `"mineflayer-utils": "npm:empty-npm-package@^1.0.0"` 彻底摘除。
  2. 把 `require-self` / `typescript@3.9.7` 一起从生产树拿掉（它们只属于 `mineflayer-utils` 的开发期）。
  3. 复验：`npm ls mineflayer --all` 期望只出现 `4.39.0` 一份。
- **验证方式**：
  ```bash
  npm ls mineflayer --all       # 期望只有 mineflayer@4.39.0
  npm ls mineflayer-utils --all # 期望 overridden 或 empty
  ```

---

## 4. 待确认

### SEC-11 仓库根带 `Low Mandatory Level` 完整性标签 —— 低完整性进程是否能写入？

- **位置**：`icacls 'E:\我的世界ai'` 输出的最后一行：`Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`。
- **证据摘录**：
  ```
  E:\我的世界ai Everyone:(CI)(DENY)(DC)
            ...
            Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)
  ```
- **为什么列出来**：整棵树被打了 **Low 完整性**标签，并带 `NO_WRITE_UP` 策略。理论上这会让**低完整性进程**（沙箱化的浏览器渲染进程、AppContainer 应用等）对该目录具备写入能力，而正常用户态进程是 Medium。与 SEC-01 叠加时，"能写 `server/plugins` 的主体集合"可能比"本机已认证用户"更大。
- **缺什么信息**（无法在只读审计中定论）：
  1. 这个标签是**谁**打的（本机工具链？DSH 沙箱？安全软件？）。若不是有意设置，说明有别的机制在改 ACL，需要一并查。
  2. `(OI)(CI)(NW)` 对**子对象**的实际生效语义，以及当前 `E:\` 是否也是 Low —— 需要 `icacls /q` 逐级 + 一次低完整性进程实测写入才能给出结论。
  3. 建议的确认方法：用 `whoami /groups` 确认当前完整性级别；用 `icacls 'E:\我的世界ai' /setintegritylevel Medium` 前后对比（**会改状态，需用户同意后执行**）。
- **建议**：在 SEC-01 的目录收口做完之后单独复核；若确认非有意，把它清回 `Medium`（`icacls <dir> /setintegritylevel Medium`），并把"完整性标签"纳入 `harden-credentials-acl.ps1` 的体检项。

---

## 5. 已核对且判定为安全（本轮已精读，下轮不必重复）

| 项 | 结论 | 依据 |
|---|---|---|
| 密钥入库 | **未发现**任何明文密钥被 git 跟踪 | 两仓 `git grep`（`sk-`/`ghp_`/`AIza`/`xox`/`BEGIN PRIVATE KEY`）均 0 命中；`keys.json`、`.secrets.db`、`server.properties`、`.mindserver-token` 均 `git check-ignore` 通过且 `git ls-files` 不跟踪 |
| 握手/鉴权 | 面板凭据与 agent 凭据**分离**，角色在握手里定死，事件层只认 `socket.data.role` | `auth_gate.js:220-275`（`credentialRole` + `makeHandshakeGate`）、`:132-233`；定长比较 `tokenEquals`（`timingSafeEqual`） |
| 畸形 Cookie 打崩进程 | 已修 | `auth_gate.js:71-86`（`decodeURIComponent` 失败 = 无 cookie），`auth_gate.js:255-265` 判定本身也 try 住 |
| 冒充 owner 的 `send-message` | 已改为**面板专属 + 白名单拷贝** `{from, message}` + 限流 30/10s + 长度 2000 | `mindserver.js:852-897` |
| agent→agent `chat-message` 身份 | 发送者由服务端绑定 `curAgentName`，非 agent 身份丢弃 | `mindserver.js:2691-2717` |
| 运行期开代码执行 | `allow_insecure_coding` / `blocked_actions` / `profile` / `speak` 四键**故意排除**在白名单外 | `auth_gate.js:300-306` + `:319-327`（`sanitizeAgentSettings`） |
| CORS / DNS rebinding / 别站网页连 WS | `allowRequest` 校验 Host + Origin，`Origin: null` 亦拒 | `local_only.js:52-65` |
| HTTP 层无鉴权 | 已修：全站 token 门（cookie 或 `?token=`）+ 安全响应头 + 去 `X-Powered-By` | `mindserver.js:1743-1792` |
| `?token=` 残留在地址栏 | 仅在 `Accept: text/html` 的页面导航时 302 抹掉（数据接口不误伤） | `mindserver.js:1719-1727` |
| 路径穿越（贴图代理） | `itemName` 白名单 `^[a-z0-9_]{1,64}$` | `mindserver.js:1977` |
| 路径穿越（profile 读取） | `path.basename()` 后再 join；且**仅面板** | `mindserver.js:989-990`、`:980-986` |
| SQL 注入 | 未发现。`board_store.js:1571` 的动态 `SET` 列名被 `PATCHABLE` 静态 Set 过滤（`:1502`）；`federation.js:505,554` 的 `${table}` 来自静态 `CP_TABLES`（`:548`）；其余全 `?` 占位 | 逐处核对 |
| `exec` / `new Function` / `eval` | 生产路径**无字符串拼 shell**；`speak.js` 已从 `exec(cmd)` 改为 `spawn(argv)` + 文本走 stdin | `speak.js:144-177`（含 `:132-143` 的反面教材注释） |
| `v-html` / `innerHTML` | 全仓 0 命中 | `grep -rn 'v-html\|innerHTML' web/src mindcraft/src` |
| 凭据库（vault） | scrypt(N=32768,r=8) + AES-256-GCM + AAD；`/unlock` **先验口令再判限流**（避免"错口令锁死管理员"）+ 并发闸 2；`/init` 先 `isInitialized()` 再派生（不可重复烧 CPU） | `secrets_vault.js:54,228-255,261-266`、`mindserver.js:1283-1406` |
| 凭据库 ACL | `icacls` 走 **argv 数组**（无 shell），只授 当前用户/SYSTEM/Administrators | `secrets_vault.js:199-224`（`:187` 的 `icaclsSwitch` 只为绕过 lint，非安全债） |
| vault 口令不外泄 | 前端**不落** localStorage/sessionStorage；`sessionStorage` 只存最近聊天上下文 | `grep localStorage web/src` → 仅 `agents.ts:130` 存消息 |
| 日志泄漏敏感值 | 未发现打印 token/口令/API key；token 只打**指纹**，完整值走 `.mindserver-token`（0600 + ACL 收口 + 退出即删） | `mindserver.js:1674-1697,3065-3066` |
| RCON 护栏 | 启动**门禁**而非提示：判据库 + `-Verify` 退出码 0/1/2/3/4，无法判定即 block | `scripts/start-panel.ps1:221-318`、`scripts/lib/rcon_exposure.ps1` |
| docker 端口 | 8080 / 3000-3003 / 25568 全部收在 `127.0.0.1` | `mindcraft/docker-compose.yml:39,44,55` |
| 依赖（已知 CVE 面） | `express@4.22.3`（> 4.19.2）、`body-parser@1.20.9`（> 1.20.3）、`qs@6.16.1`、`send@0.19.2`、`serve-static@1.16.3`、`path-to-regexp@0.1.13`（> 0.1.12）、`ws@8.21.3/8.22.0`（> 8.17.1）、`socket.io@4.8.4`、`engine.io@6.6.11`、`vite@6.4.5` / `esbuild@0.25.12` —— **均高于**对应 CVE 的修复版本 | 两份 `package-lock.json`（只读解析，未 `npm install`） |
| ack 语义 | 断线**一次都不 emit**（防 socket.io `sendBuffer` 迟到执行）；`resolve/reject` 只落一次；定时器必清 | `ack-core.mjs:62-108` |

---

## 6. 处置优先级建议

1. **立刻**（今天，都是低风险高收益的机械动作）
   - SEC-01：`harden-credentials-acl.ps1:57` 加目录 + 跑一次 `-Apply -GuardParentWrites`。
   - SEC-05 第 1 步：核 `rcon.password` 到底轮换没轮换，没轮换就换成 48 位。
   - SEC-03：同一次 `-Apply` 顺带把 `config/*.json` 收口。
2. **本次迭代**（改代码，改动面都很小）
   - SEC-04（备份拒绝配置里的 `includeSecrets`）、SEC-06（`chat-message` 白名单拷贝）、SEC-08（版本正则）、SEC-09（`randomUUID` + `wx`）。
3. **需要用户拍板**
   - SEC-02：A/B/C 三选一。这是本轮**唯一的高危线上敞开项**，但它会改变日常玩法，脚本不应替用户决定。
4. **另行确认**
   - SEC-10（`npm ls mineflayer --all` 一条命令即可定论）、SEC-11（低完整性标签来源）。

---

## 附录：本文与 `docs/audit-r11/ops.md` 的边界

`ops.md` 的 OPS-07（ACL 加固回滚指引不成立、新 token 继承目录 ACE）、OPS-08（门禁只认 `exit 3`）与本文 SEC-01/SEC-03 **相邻但不重复**：

- OPS 侧问题是**脚本自身的正确性**（回滚说明错、退出码覆盖不全）；
- 本文 SEC-01 指出的是一条**脚本从未覆盖的攻击路径**：`$dirTargets` 只列了 `mindcraft`，于是 `server/plugins`（代码执行）/`server`（删换 `ops.json`）/`config`（改准入与备份策略）仍然可写；
- 本文 SEC-03 指出的是**覆盖面与门禁强度的实测落差**（`config/*.json` 声明了但从未 Apply、门禁只警告）。

两者的修法互相独立：OPS-07/08 改脚本逻辑，SEC-01 改目标清单并补一次 Apply，两边都需要。
