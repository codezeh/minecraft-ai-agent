# fix-net —— 网络暴露收敛（SEC-02 方案 A）+ RCON 口令断言（SEC-05）+ 环境核对（SEC-11）

- 任务：`t2`（attempt 1，attempt_id `3ec7a137-0fb9-41a2-b044-30ea43a9ed48`），执行者 `acl-ops`；依赖 `t1`（同一条 ACL/网络脚本链，已串行）
- 写域（只改这三个文件）：
  - `config/network.json`
  - `server/server.properties`
  - `scripts/deny-rcon-25575-in.ps1`
- 依据：`docs/audit-r11/00-全局扫描报告.md` §4.1 SEC-02 / SEC-05、§3.1 与 §6 SEC-11；`security.md:18,173,178`
- 验证环境：Windows / PowerShell 5.1（本机无 `pwsh`，语法检查改用等价的 `Parser::ParseFile`）
- **未执行**：`node mindcraft/tools/server-net.mjs apply`（按任务要求"只改输入配置、不执行脚本"）、任何备份/发布脚本、任何 git 写操作

---

## 0. 结论速览

| ID | 状态 | 改动位置（最终行号） |
| --- | --- | --- |
| SEC-02 | 已修（方案 A：`bind=localhost` + `server-ip=127.0.0.1`，并把"局域网连不上是代价，不是 bug"写进配置注释） | `config/network.json:9-10`（新增 `_为什么绑 localhost`）、`:4`（`_主服与测试服配置不同` 更正向）、`:8`（`_剩余风险` 收敛记录）、`:10`（`"bind": "localhost"`）；`server/server.properties:54`（`server-ip=127.0.0.1`） |
| SEC-05 | 已修（删除"已轮换为 48 位"的不可自证断言；改为运行时实测长度并告警） | `scripts/deny-rcon-25575-in.ps1:3-21`（头注释更正）、`:68-99`（`Get-RconPasswordAudit`）、`:264-272`（`-Verify` 调用）、`:392-399`（安装后调用） |
| SEC-11 | 环境核对完成：判定为**沙箱环境产物，不改** | 无代码改动（仅本文档 §4） |

回归：`scripts/tests/ops-regression.mjs` → **189 passed / 1 failed**，唯一失败项是 `P1-3 同级 environment 只出现一次`，
属 `mindcraft/docker-compose.yml`（**我没碰该文件，`git status` 显示它未被修改 ⇒ 缺陷在 HEAD 里就有**，属他人负责项）；
其余（含 R7-1 RCON 门禁的全部行为断言）全绿。`scripts/tests/acl-regression.mjs` 不受影响（未触碰 ACL 相关文件）。

---

## 1. SEC-02（方案 A，用户已拍板）：主服绑 localhost

**缺陷原貌**（`00-全局扫描报告.md` §4.1）

```
server.properties:38  online-mode=false
config/network.json:9   "bind": "all",          ← 监听 0.0.0.0
config/network.json:14  "players": [ "HEAVENZEH" ]
```

离线模式下客户端不验证 Mojang，服务端只认客户端自报的名字；而白名单校验的也是**名字**。
⇒ 同网段任何人把游戏名改成 `HEAVENZEH` 就成了"主人"，`ops.json` 里 341 个 bot 按名字查权限表
⇒ 拿到 bot 的 **OWNER** 级权限（含 `!newAction` = 沙箱内代码执行）。

**改法**

1. `config/network.json:10`：`servers.main.bind` 由 `"all"` 改为 `"localhost"`。
   `server-net.mjs` 对 `bind=localhost` 的唯一映射就是 `server-ip=127.0.0.1`（`mindcraft/tools/server-net.mjs:70`），
   所以 apply 后写入的值与第 2 步手改的值**同一个**，不会互相打架。
2. `server/server.properties:54`：`server-ip=` → `server-ip=127.0.0.1`。
   为什么两处都要改：`server.properties` 是**运行期真值**（Paper 只读它），`network.json` 是**真源**
   （`server-net.mjs apply` 会按它覆写那四行）。只改一处就会出现"配置说 localhost、实际监听 0.0.0.0"。
   两处现在一致 ⇒ 以后跑 `apply` 是 no-op，不会把 our 改动覆盖回去。
3. 把"不要改回来"写进**文件内**（`config/network.json` 是 JSON，注释只能用 `_` 键，因此新增键）：

```json
"_为什么绑 localhost（SEC-02 方案 A，2026-11-15 用户拍板，勿改回 all）":
  "bind=localhost ⇒ server-net.mjs apply 会把 server-ip 写成 127.0.0.1 ⇒ 25565 与 25575
   （Paper 的 RCON 只能跟 server-ip 走，没有独立绑定参数）都只监听回环地址。
   **代价：局域网 / 手机 / 第二台电脑都连不进来 —— 这就是修法本身，不是 bug。**
   不要为了联机便利改回 \"all\"：离线模式 + 单名字白名单下，任何人把游戏名改成 HEAVENZEH
   就能冒名进服并拿到 bot 的 OWNER 级权限（含 !newAction = 沙箱内代码执行），白名单挡不住冒名。
   真要恢复局域网/手机联机，必须**同时**换掉身份判据（servers.main.onlineMode = true 或装离线登录插件），
   只改 bind 等于把这条高危风险原样打开。"
```

同时更正了两条**已过时**的文案，避免下一个人被旧说法带回 `bind:all`：
- `:4` `_主服与测试服配置不同`：原写"主服要绑所有网卡（局域网/手机能连）"，与现状矛盾 → 改为"主服与测试服都绑本机"。
- `:8` `_剩余风险`：原写"缓解三选一，需用户拍板" → 改为"2026-11-15 已按方案 A 收敛"，并把残余面收窄为
  ① 同机本地账户/进程仍可连回环（那是 ACL 问题，见 `fix-acl.md`）② 谁改回 `all` 风险立刻复活。

**验证（grep 实测）**

```
$ grep -n '"bind"' config/network.json
10:      "bind": "localhost",
21:      "bind": "localhost",

$ grep -n "^server-ip=\|^server-port=\|^enable-rcon=\|^rcon.port=\|^white-list=\|^enforce-whitelist=\|^online-mode=" server/server.properties
14:enable-rcon=true
17:enforce-whitelist=true
38:online-mode=false
47:rcon.port=25575
54:server-ip=127.0.0.1
55:server-port=25565
64:white-list=true

$ node -e "const c=require('./config/network.json'); ..."
JSON OK
main.bind = localhost
test.bind = localhost
```

一致性核对：`network.json` 的 `whiteList:true / enforceWhiteList:true / onlineMode:false` 对应
`server.properties` 的 `white-list=true / enforce-whitelist=true / online-mode=false` —— 四项全部相符，
所以（若用户之后跑 `server-net.mjs show`）会报 `✓ 已一致`。**没有执行该脚本**（任务要求），
一致性是用上面的 grep 手工核对的。

**残余风险（诚实边界）**
- 绑定只对"本机之外"生效。同一台 Windows 主机上的其他本地账户仍能连回环 —— 那里靠文件权限/ACL 收口（`fix-acl.md` 的 SEC-01/03）。
- 生效需要**重启 Minecraft 服务器**（`server-ip` 是启动期读取的）。
- 局域网/手机联机能力**就此失去**，这是用户拍板的代价；恢复联机的正路是换身份判据（`onlineMode:true` 或登录插件），不是改 `bind`。

---

## 2. SEC-05：删掉"口令已轮换 48 位"的不可自证断言，改成运行时实测

**缺陷原貌**：`scripts/deny-rcon-25575-in.ps1:12` 原文

```
#   · rcon.password 已从 32 位轮换为 48 位随机串（爆破不可行）
```

实测 `server/server.properties:46` 是 **32** 个十六进制字符（`434de20b…3244`，本文不复述口令）。
危害不在强度（32 hex = 128 bit 熵，爆破不可行），而在于**这句谎话是下一个人"跳过复核"的唯一依据**。

**改法**

1. **删除该断言**，头注释改为可验证表述（`:3-21`）：说明"旧注释声称 48 位、实测 32 位、断言已删除"，
   并指出真实长度由运行时自检打印；同时把"当初为什么用防火墙而不是收 server-ip"的历史前提更新为
   **现状**（方案 A 之后 25575 已随 `server-ip` 收窄，本规则降级为纵深/回退保护），
   并保留"Windows 防火墙不过滤 loopback ⇒ 不会误伤 bot"这条仍然成立的事实。
2. 新增只读判据 `Get-RconPasswordAudit`（`:68-99`）：从 `server.properties` 读出 `rcon.password`
   **只核对长度、绝不打印口令本身**：

| 实测长度 | 处理 |
| --- | --- |
| 取不到文件/取不到该行 | **告警**（"无法自证" / "RCON 没有口令，比长度更糟"） |
| < 16 字符 | **告警**（弱于 64 bit），提示换成 >= 32 位随机串后重启 |
| 16–47 | 只陈述实测长度 + 旧断言已删除，**不告警** |
| >= 48 | 陈述达到 48 位口径 |

   熵只在"值全是十六进制"时才敢下结论（`32 hex ⇒ 约 128 bit`），非十六进制不做假设 —— 避免又写一句不可自证的话。
3. 两个调用点：`-Verify` 路径（`:264-272`，**在规则判定之前**打印，所以任何退出码下都能看到）、
   安装成功后（`:392-399`）。
4. **不新增退出码**（报告建议的 `exit 5` 没采纳），理由写进代码注释：
   本脚本的退出码契约是 `0/1/2/3/4`（四种"规则是否生效"的结论），`start-panel` 的门禁按它分流；
   把"口令强度"塞进同一套码会让门禁在"规则其实没问题"时误报，
   且任务口径是"**告警**"。真正换口令是运行期操作（改值 + 重启），**留给用户**。

**验证 A：真实只读路径真跑**（本机，`-Verify` 不写任何东西）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deny-rcon-25575-in.ps1 -Verify
      rcon.password 实测 32 个字符，全十六进制 ⇒ 约 128 bit 熵；旧注释曾声称「已轮换为 48 位」，与事实不符，该断言已删除。>= 16 位不告警
      当前网络类别 Public：该类防火墙 Enabled=True，规则 Profile=Any 适用于该类=True
  [ok] 防火墙规则 deny-rcon-25575-in 在位，且在当前网络类别下生效：TCP 25575 入站 block、已启用
      实际: Enabled=True Direction=Inbound Action=Block Protocol=TCP LocalPort=25575 Profile=Any
VERIFY_EXIT=0
```

`-Verify` 仍保持只读、仍返回四态退出码（0）、且分支位置仍在"管理员检查与 netsh 之前"
（`ops-regression` 的该项断言仍绿）。

**验证 B：判据的分支覆盖**（用 AST 抽出 `Get-RconPasswordAudit` 本体，喂夹具文件跑，不复制实现）

```
missing file         ok=False len=0   warn=True  | 无法核对 rcon.password：找不到 <tmp>\server.properties
no rcon line         ok=False len=0   warn=True  | 无法核对 rcon.password：文件里没有这一行（= RCON 没有口令，比长度不足更糟）—— 请人工确认
weak 8 hex           ok=True  len=8   warn=True  | rcon.password 实测只有 8 个字符，全十六进制 ⇒ 约 32 bit 熵 —— 弱于 64 bit，建议换成 >= 32 位随机串后重启服务器
current 32 hex       ok=True  len=32  warn=False | rcon.password 实测 32 个字符，全十六进制 ⇒ 约 128 bit 熵；旧注释曾声称「已轮换为 48 位」，与事实不符，该断言已删除。>= 16 位不告警
non-hex 20           ok=True  len=20  warn=False | rcon.password 实测 20 个字符；旧注释曾声称「已轮换为 48 位」，与事实不符，该断言已删除。>= 16 位不告警
strong 48 hex        ok=True  len=48  warn=False | rcon.password 实测 48 个字符，全十六进制 ⇒ 约 192 bit 熵 —— 达到 48 位口径
```

**没做**：没有改 `rcon.password` 的值（任务明令：改口令属运行期操作，留给用户）。
如果用户要换成 48 位：生成随机串 → 改 `server/server.properties:46` → 重启服务器；
之后 `-Verify` 会自己打印"实测 48 个字符 —— 达到 48 位口径"。

---

## 3. 语法与回归

```
$ Parser::ParseFile('scripts/deny-rcon-25575-in.ps1') → PARSE OK
UTF-8 BOM 保留（ef bb bf）；行尾保持该文件原有的 LF（未强制转 CRLF）
config/network.json → node -e require() 解析通过（JSON OK）
server/server.properties → 保持 CRLF、无 BOM（Paper 自己写的格式）

$ node scripts/tests/ops-regression.mjs
FAIL P1-3 同级 environment 只出现一次（原缺陷是 2 次） → 2 次
HAS FAILURES: 189 passed, 1 failed
```

`P1-3` 的失败**与本任务无关**，证据：
- 断言对象是 `mindcraft/docker-compose.yml`（`ops-regression.mjs:339-345`），本任务三处写域都不含它；
- `git status --porcelain mindcraft/docker-compose.yml` 输出为空 ⇒ 该文件**未被任何人修改**，
  `grep -c "^    environment:"` = 2 ⇒ 缺陷在 HEAD 里就有，属其他人负责的 P1-3 项；
- 上一轮（t1）跑同一套时该项是绿的，说明这中间没人动过 compose（也提示该项曾处于不同的工作区状态，
  但当前 HEAD 值是 2，结论一致：**不是本次改动引入的**）。

---

## 4. SEC-11（环境核对项）：`config/` 上的未登记 SID 与 Low Mandatory Level —— **判定为沙箱环境产物，不改**

**现象**（`icacls config`）

```
config Everyone:(I)(CI)(DENY)(DC)
       S-1-4-48068235-1068318981:(I)(OI)(CI)(W,D,DC)
       BUILTIN\Administrators:(I)(F)
       NT AUTHORITY\SYSTEM:(I)(F)
       NT AUTHORITY\Authenticated Users:(I)(M)
       BUILTIN\Users:(I)(RX)
       Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)
```

**来源链（逐层核对，不是猜测）**

1. `config/` 上的这三项都带 `(I)` = **继承**，不是 config 自己的。
2. 往上追一层到仓库根 `E:\我的世界ai`，它们是**显式**的（无 `(I)`）：
   ```
   . Everyone:(CI)(DENY)(DC)
     S-1-4-48068235-1068318981:(OI)(CI)(W,D,DC)
     LAPTOP-GDE992NS\zeh:(WO,S)
     BUILTIN\Administrators:(I)(F)
     ...
     Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)
   ```
   ⇒ 注入点是**仓库根**，不是 `config/`，也不是卷。
3. 再往上一层 `E:\` **完全干净**：`grep -c "S-1-4\|Mandatory Label"` = **0**。
   ⇒ 不是磁盘/系统级策略推下来的。
4. `S-1-4-48068235-1068318981` **解析不出账户名**（`Translate(NTAccount)` 抛错）。
   `S-1-4` 是 `SECURITY_NON_UNIQUE_AUTHORITY` —— 未登记主体，典型的**能力/沙箱标记 SID**，不是用户或组。
5. 决定性证据：本机存在 `CodexSandboxOffline`、`CodexSandboxOnline` 两个本地账户 + `CodexSandboxUsers` 本地组；
   我建的任何临时目录（如 `%TEMP%\acltest`）都会带上 `CodexSandboxUsers:(M)`。
   ⇒ 这套 ACE/IL 标签来自 **agent 沙箱环境**（它给工作区根加"代理可写 + 禁止删除子项 + Low 完整性标签"是标准做法）。

**性质判断**

- `Everyone:(CI)(DENY)(DC)` = 拒绝删除子项 → 保护工作区不被整体删掉（沙箱的"圈地"）。
- `S-1-4-…:(OI)(CI)(W,D,DC)` = 允许该沙箱主体写/追加/删子项 → 代理能在工作区里干活。
- `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` = 给树打 Low 完整性标签（No-Write-Up）：
  低完整性进程（沙箱里跑的子进程）**可以**写，中等/高完整性进程也能写（NW 只限制"往更高标签对象写"）。
  在**生产机**上这确实是一条弱化（浏览器/沙箱渲染进程之类的低完整性进程能改 `config/`），
  但在本机它只是沙箱让代理能工作的必要条件。

**结论：不改。** 判断依据（可复核）
1. 与项目内容无关：同一个 SID/标签在 `%TEMP%`、在仓库根、在我随手新建的目录上都出现，且父目录 `E:\` 没有；
   它是**会话环境**的属性，不是这份代码的配置。
2. 不可移植：ACE 与 IL 标签都不入 git（`git status` 里看不到 ACL 变化），换机/换会话即不同。
   在 `config/` 里"修"它，只会改掉本机沙箱的边界，对用户的生产机毫无作用。
3. 已被覆盖：这条风险在**生产语义**上由 `fix-acl.md` 的 SEC-01/03 处理 —— `harden-credentials-acl.ps1`
   会把 `config/` 收口成"非继承 + 当前账户/SYSTEM/Administrators + Authenticated Users 只读"，
   顺带把未登记 SID 与 Low 标签一起去掉（它们不在白名单里）。所以正确动作是"跑一次 -Apply"，
   不是手工动 `config/` 的 ACL。
4. 现在的只读体检已经能看见它：`harden-credentials-acl.ps1` 会把 `S-1-4-…:(W,D,DC)` 判成 `!! too-broad`
   （`fix-acl.md` §1 的实测输出里有这一行），所以它不会被悄悄放过。

**如果将来在用户的生产机上真的看到这两样（判定流程）**
- 先看父目录：`icacls <父目录>` 里有没有？有 ⇒ 系统/组策略推的，找管理员；
  没有 ⇒ 是某个工具直接在项目根注入的（沙箱、备份软件、同步盘都可能）。
- 再看 `S-1-4-…` 能否解析：解析不出名字 + 带 `(W,D,DC)` ⇒ 未登记主体在写你的配置目录，**该收**。
- 需要动时的最小动作（**本次不执行**，且应由用户在正常会话里做）：
  ```
  icacls config /remove:g "S-1-4-48068235-1068318981"     # 去掉未登记主体的写/删
  icacls config /setintegritylevel (OI)(CI)Medium         # 去掉 Low 标签（恢复默认 Medium）
  ```
  但更推荐只跑 `scripts\harden-credentials-acl.ps1 -Apply`（一套动作、可复验、可回滚）。

---

## 5. 未做 / 需用户处置

1. **`server-ip` 改动要重启 Minecraft 服务器才生效**（启动期读取）。重启前，25575/25565 仍按旧值监听。
2. **没有执行 `node mindcraft/tools/server-net.mjs apply`**（任务要求不执行）。
   现在两处已经一致，所以 apply 会是 no-op —— 但如果用户先改了 `network.json` 再跑 apply，
   会以 `network.json` 为准覆写 `server.properties` 的四行（这是设计，不是 bug）。
3. **没有改 `rcon.password` 的值**（运行期操作，留给用户）。32 位 hex = 128 bit，不告警。
4. **没有动 `mindcraft/docker-compose.yml`**（P1-3 失败项所在，属他人写域）。
5. SEC-02 的"绑定后局域网连不上"已写进 `config/network.json` 的 `_为什么绑 localhost…` 键；
   该文件是 JSON，没有真正的注释语法，`_` 前缀键是这个仓库既有的约定（`_说明`/`_剩余风险` 同一形态）。

### 5.1 ⚠ 发现的**新缺口**（本任务写域之外，需路由给对应负责人）

**`server/server.properties` 被 gitignore**（`.gitignore:74`），所以本任务的 `server-ip=127.0.0.1`
**不会进版本库**。干净 clone 的配置来自受跟踪的模板：

```
$ git ls-files server/ | grep properties
server/server.properties.example

$ grep -n '^server-ip=' server/server.properties.example
54:server-ip=          ← 空 = 监听所有网卡
```

而 `scripts/provision.ps1:485,547` 只是把 `.example` 复制成 `server.properties`
（顺带把 `rcon.password` 换成随机 **32** 位十六进制，注意不是 48 位），
**全程没有调用 `server-net.mjs apply`**（`grep -n "server-net" scripts/provision.ps1` 无结果）。

⇒ 结论：**新机器按 README 走完 provision 之后，`server-ip` 仍是空的、25565/25575 仍监听 0.0.0.0**，
SEC-02 在"首次部署路径"上**仍未收敛**。本机上之所以收敛，是因为我改了 `server.properties`（不入库）
+ `network.json`（入库，但没人 apply 就不会落地）。

三种可选收口方式（**都不在本任务写域内**，留给对应负责人/用户拍板）：
- **A（推荐，改动最小）**：`provision.ps1` 生成 `server.properties` 之后追加一步
  `node mindcraft/tools/server-net.mjs apply`（幂等，且它以 `network.json` 为真源）；
- **B**：把 `server.properties.example` 的 `server-ip=` 直接写成 `127.0.0.1`
  （注意：这会让"bind=all"的用户跑一次 apply 前先短暂只绑本机，属可接受的 fail-closed 方向）；
- **C**：`start-panel.ps1` 的 RCON 门禁已经覆盖了这条（`server-ip` 为空 ⇒ `bindAll=true` ⇒
  必须防火墙规则验证生效才放行），所以"漏配"不会静默 —— 但那是**启动时**拦截，不是配置收敛。

本机当前状态是安全的（两处一致、且门禁会拦住任何回到 `0.0.0.0` 的配置），
但**干净 clone + provision 的新机器不继承这条修复**，必须显式补一步。

---

## 6. 复现命令（全部只读）

```powershell
# 1) SEC-02 新值
grep -n '"bind"' config/network.json
grep -n '^server-ip=' server/server.properties
node -e "console.log(require('./config/network.json').servers.main.bind)"

# 2) RCON 只读自检（不改任何东西；退出码 0/1/2/3/4）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deny-rcon-25575-in.ps1 -Verify

# 3) 语法
powershell -NoProfile -Command "$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('E:\我的世界ai\scripts\deny-rcon-25575-in.ps1',[ref]$null,[ref]$e); if($e.Count){$e|%{$_.Extent.StartLineNumber.ToString()+': '+$_.Message}}else{'PARSE OK'}"

# 4) SEC-11 证据链
icacls .            # 仓库根：显式 S-1-4-… 与 Low 标签
icacls config       # 同上，全部带 (I)
icacls E:\\          # 父目录：干净（0 处）
Get-LocalUser | Where-Object { $_.Name -like '*Sandbox*' }
Get-LocalGroup | Where-Object { $_.Name -like '*Sandbox*' }

# 5) 回归
node scripts/tests/ops-regression.mjs
```

**禁止**：`server-net.mjs apply`、改 `rcon.password`、`harden-credentials-acl.ps1 -Apply`、任何备份/发布脚本。
