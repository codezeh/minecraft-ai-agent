# W5 隔离 Paper 真机 E2E（服务器 → mindserver → bot 上线 → 动作 → 优雅关服）

第十轮 · 2026-11-14 23:06–23:09 · 仓库根 `E:\我的世界ai`

前九轮反复写着"未启动/停止正式 Minecraft、未做真机 E2E"。这一轮补上了，而且**全程在隔离实例里**：
正式 `server/world` 没有被写过（逐项证据见 §6），正式 RCON 25575 全程未被连接。

## 1. 结论

| 要做到的 | 结果 | 硬证据 |
|---|---|---|
| 服务器起得来并 `Done` | **通过** | `Done (12.497s)!` / `Done (12.208s)!`（restart 两次起服）；`Done (14.647s)!`（claims） |
| mindserver 起得来 | **通过** | `MindServer running on port 18093 on host localhost` + 任务板库落在 `tmp/e2e/claims/...`（隔离） |
| 目标 bot 真的上线 | **通过** | `e2eRestart7811 joined the game`、`t37ent961 joined the game`（服务端原文，不是单测断言） |
| 至少一条真实动作 | **通过** | 真 bot `blockAt` 读方块 + `openContainer` 逐项比对 3 种物品 + `openFurnace` 读产物槽；真 bot 读到实体 `uuid=1da0de9f-…` 后由 RCON `tp`/`kill` 驱动 |
| 优雅关服 | **通过** | `Stopping server` → `Saving worlds` → `All dimensions are saved`，RCON `stop` 后 java 自己退 |
| 关服后无残留 java | **通过** | `Get-Process java` = **0**；25566/25576/18093/25575 监听数全 0；无 `e2e_server_ctl` 残留 node |
| E2E 脚本自身退出码 | **0** | restart 13/13 → exit 0（51s）；claims 10/10 → exit 0（71s） |
| 回归不退化 | **通过** | `node scripts/tests/ops-regression.mjs` → `ALL PASS: 190 passed, 0 failed`, exit 0 |

**没有拿单测冒充 E2E**：上面每一条都来自真 java 进程 + 真 mineflayer 连接 + 真 RCON 往返。

## 2. 先回答任务书第 1 条：`scripts/e2e.ps1` 默认打哪个服

**它本来就不打正式服，默认值就是隔离实例。所以端口/世界来源我没有改，既有行为完全没变。**

读到的事实（`scripts/e2e.ps1` 第 61–76、148–174 行）：

| 维度 | 默认值 | 是否碰正式服 |
|---|---|---|
| 运行目录 | `tmp/e2e/<scenario>/`（每次 `Remove-RunDirSafe` 重建） | 否 |
| 世界 | 从 `test-template/world` **拷**一份进运行目录 | 否（模板只读） |
| `server.properties` | 来自 `test-template/server.properties`：`server-port=25566`、`rcon.port=25576`、`server-ip=127.0.0.1`、`online-mode=false`、超平坦 | 否（正式是 25565/25575） |
| jar / JDK | `server/server.jar` + `.tools/jdk*/bin/java.exe`（`Resolve-Java` 取主版本最高的，实测 21.0.12.1） | 共用 jar，不共用世界 |
| `libraries/versions/cache` | 用 **junction** 指到 `server-test`（只读复用约 158MB，避免每次拷贝） | 复用，不写 |
| bot 数据 | `MC_BOTS_ROOT` = `<runDir>/bots` | 否 |
| 世界 id / 任务板库 | `MC_WORLD_DIR` = `<runDir>/world`（脚本第 304–311 行注释写明：不加这条会解析到**生产** `server/world` 并懒生成 `world-id.json`） | 否 |

只有一处"默认值"值得写明：脚本没有任何指向正式服的开关，**也不接受** `-RconPort` 之类的外部覆盖；
要跑真机 E2E 只能走它自己在 `tmp/e2e` 下建的一次性实例。这比"默认隔离、可传参打正式"更安全——
不存在误传参数打到玩家存档的路径。

## 3. 本轮唯一的代码改动：日志滚动保留（附带一次 BOM 事故）

### 3.1 改了什么

`scripts/e2e.ps1`：`Start-TestServer` 里原来每次起服都 `Remove-Item server.log`。
后果是——`restart` / `chest` 这类"起服→停服→再起服"的场景跑完后，磁盘上只剩**最后一次**起服的原始日志：
第一次的 `Done (x.xxxs)!`、bot 上线/离开、`Stopping server` 收尾行**全被覆盖**，汇总里只剩一句
`PASS 第一次起服`。要证明"真起过、真停过"就缺原文——这正是前九轮"只敢写断言、不敢贴日志"的根因之一。

第一次实跑就撞上了这个洞：跑完 `tmp/e2e/restart/server.log` 只有 6500 字节，只有第二次起服的内容。

改法（`server.log` → `.1` → `.2` 滚动，最多留 3 份，文件名确定、不依赖时间戳）：

```powershell
foreach ($base in @('server.log', 'server.err.log')) {
    $cur = Join-Path $RunDir $base
    if (-not (Test-Path -LiteralPath $cur)) { continue }
    for ($i = 2; $i -ge 1; $i--) {
        $prev = Join-Path $RunDir ($base + '.' + $i)
        if (Test-Path -LiteralPath $prev) {
            Move-Item -LiteralPath $prev -Destination (Join-Path $RunDir ($base + '.' + ($i + 1))) -Force
        }
    }
    Move-Item -LiteralPath $cur -Destination (Join-Path $RunDir ($base + '.1')) -Force
}
```

约定：`.2` = 第 1 次起服，`.1` = 第 2 次起服，无后缀 = 最后一次。
失败场景本来就保留运行目录，所以出错时这些归档不会被清掉。
diff 规模：`1 file changed, 18 insertions(+), 1 deletion(-)`。

### 3.2 必须记下来的一课：`scripts/*.ps1` 不能丢 UTF-8 BOM

这台机器上 **`pwsh`（PowerShell 7）不存在**，实际执行的是 **Windows PowerShell 5.1**
（`$PSVersionTable.PSVersion` = 5.1.26100.9818）。5.1 对**无 BOM 的 UTF-8** 按系统 ANSI 代码页（GBK）
解释，于是整个文件的中文变成乱码、并顺手吃掉紧随其后的 ASCII 引号 ⇒ 报出一串**假语法错**：

```
所在位置 scripts\e2e.ps1:106 字符: 64        ← 这一行本身没被改过
+ ... (Join-Path $RepoRoot '.tools') -Filter 'jdk*' ...
表达式或语句中包含意外的标记“') -Filter '”。
语句块或类型定义中缺少右“}”。                  ← 级联到 function 定义
```

真实原因：我用编辑工具改文件时把 `EF BB BF` 开头弄丢了（HEAD 版本 `first4 = ef bb bf 3c`，
改后 `first4 = 3c 23 0d 0a`），内容本身没坏（两次都是合法 UTF-8）。
**修法**是补回 BOM，不是改语法；补回后用 `[System.Management.Automation.Language.Parser]::ParseFile`
验证 **parse errors = 0**，中文正常显示，脚本正常跑。

> 结论给后来者：编辑 `scripts/**.ps1` 必须保留 UTF-8 BOM（仓库里其它 `.ps1` 也带 BOM）。
> 看到"缺少右 }"这种和大括号毫无关系的报错，先查 BOM/编码，别去改代码。

### 3.3 另一个坑：执行策略

直接 `& .\scripts\e2e.ps1` 会被拒（脚本未签名）：

```
& : 无法加载文件 ...\scripts\e2e.ps1。未对文件 ... 进行数字签名。
```

本轮实际调用方式是进程级放开，不改机器策略：

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
& .\scripts\e2e.ps1 -Scenario restart -KeepRun
```

顺带一个**取证陷阱**：第一次失败时我用的外层包装是
`& .\scripts\e2e.ps1 ... | Tee-Object ...; $LASTEXITCODE`，脚本压根没启动，外层却打印 `EXITCODE=0`。
所以本报告的"退出码 0"全部取自脚本**真正跑完**之后的 `$LASTEXITCODE`，并且和 13/13、10/10 条断言
一一对上；只信外层 returncode 会把"没跑"当成"跑过"。

## 4. 实跑一：`restart` 场景（两次起服 / 两次优雅停服 / 世界重置）

命令：`& .\scripts\e2e.ps1 -Scenario restart -KeepRun` → **13/13 PASS，exit 0，51 秒**
（首跑 57 秒，改日志滚动前的产物）。

逐条断言（节选自 `evidence/e2e-restart-console.log`）：

```
PASS  起服前世界 = 模板世界（干净起点） —— 逐文件 sha256 比对
PASS  第一次起服：Done ( 且 RCON 可用
PASS  restart/stage：场地与记忆已就绪 —— 退出码=0, PASS=2, FAIL=0
PASS  第一次停服（优雅退出） —— RCON stop → java 进程退出
PASS  重启后起服：Done ( 且 RCON 可用
PASS  restart/verify：重启前写的状态都读回来了 —— 退出码=0, PASS=5, FAIL=0
PASS    箱子内容在重启后完好（真 bot 打开箱子逐项比对 id + 数量） —— 3 种物品逐项一致
PASS    熔炉产物在重启后仍在（真 bot 读产物槽） —— input=?|0 fuel=coal|7 output=iron_ingot|1
PASS    熔炉确实工作过且状态跨重启保留（煤被消耗 + 产出铁锭 + 进度区间自洽） —— 煤 8→7
PASS    bot 记忆在重启后可读回（真实 History.load()） —— 命中标记 E2E-MEMORY-KEEP-20261114230618
PASS    bot 记忆里的地点库（memory_bank）也还在 —— memory_bank 命中
PASS  第二次停服（优雅退出） —— RCON stop → java 进程退出
PASS  重置后世界 = 模板世界（重置生效） —— 逐文件 sha256 比对
E2E 通过：13/13 条断言全部通过
```

### 4.1 第 1 次起服（`evidence/restart-boot1-server.log`，服务端原文）

```
[23:06:28 INFO]: Starting minecraft server version 1.21.8
[23:06:29 INFO]: Starting Minecraft server on 127.0.0.1:25566
[23:06:31 INFO]: Done (12.497s)! For help, type "help"
[23:06:38 INFO]: e2eRestart7811 joined the game      ← 真 bot 上线
[23:06:40 INFO]: e2eRestart7811 left the game
[23:06:41 INFO]: ThreadedAnvilChunkStorage: All dimensions are saved
[23:06:42 INFO]: Stopping server                      ← 优雅关服（RCON stop）
[23:06:42 INFO]: Saving worlds
[23:06:43 INFO]: ThreadedAnvilChunkStorage: All dimensions are saved
```

### 4.2 第 2 次起服（`evidence/restart-boot2-server.log`，服务端原文）

```
[23:06:53 INFO]: Starting minecraft server version 1.21.8
[23:06:54 INFO]: Starting Minecraft server on 127.0.0.1:25566
[23:06:56 INFO]: Done (12.208s)! For help, type "help"
[23:07:01 INFO]: e2eRestart627 joined the game
[23:07:03 INFO]: e2eRestart627 left the game
[23:07:03 INFO]: e2eRestart3513 joined the game      ← verify 阶段再连一只，读箱子/熔炉
[23:07:05 INFO]: e2eRestart3513 left the game
[23:07:05 INFO]: Stopping server
[23:07:06 INFO]: ThreadedAnvilChunkStorage: All dimensions are saved
```

> 注意 4.1 这份日志正是 §3.1 那个改动**救回来**的：改之前它会被第二次起服覆盖掉，
> §4.2 里那 3 只 bot 之外的"第一次真起过"就只能靠一句 PASS 断言自证。

### 4.3 动作证据（不是"脚本说成功了"，而是 bot 真拿到了服务端窗口）

`evidence/restart-scenario-stage.log`（停服前的真 bot 复核）：

```
Saved memory to: ...\tmp\e2e\restart\bots/e2eRestart/memory.json
PASS 停服前：箱子内容已就位（真 bot 复核） —— 3 种物品
──────── 2/2 条通过 ────────
```

`evidence/restart-scenario-verify.log`（重启后的真 bot 复核）：

```
PASS 箱子内容在重启后完好（真 bot 打开箱子逐项比对 id + 数量） —— 3 种物品逐项一致
PASS 熔炉产物在重启后仍在（真 bot 读产物槽） —— input=?|0 fuel=coal|7 output=iron_ingot|1 progress=nulls fuelSeconds=nulls
PASS 熔炉确实工作过且状态跨重启保留（煤被消耗 + 产出铁锭 + 进度区间自洽） —— 煤 8→7（燃烧过）、产物=iron_ingot|1、progress=null
Loaded memory: E2E-MEMORY-KEEP-20261114230618 | 箱子在 6000,-58,8600
PASS bot 记忆在重启后可读回（真实 History.load()） —— 命中标记 E2E-MEMORY-KEEP-20261114230618
PASS bot 记忆里的地点库（memory_bank）也还在 —— memory_bank 命中
──────── 5/5 条通过 ────────
```

动作链是 `mineflayer.createBot` → `bot.once('spawn')` → RCON `tp` 把 bot 送到箱子旁 →
`bot.blockAt(vec3)` 取方块 → `bot.openContainer()` 打开真实容器窗口 → `containerItems()` 逐项比对
`diamond|7 / oak_log|33 / iron_ingot|4`；熔炉侧 `bot.openFurnace()` 读 `inputItem/fuelItem/outputItem/progress`。
走的是**服务端真实容器**，不是 `data get block` 的聊天栏截断文本。

## 5. 实跑二：`claims` 场景（mindserver → bot → 12 条争用断言 + 1 条 TTL 泄漏）

命令：`& .\scripts\e2e.ps1 -Scenario claims -KeepRun` → **10/10 PASS，exit 0，71 秒**
（场景脚本自身 13/13 PASS，`退出码=0, PASS=13, FAIL=0`）。

```
PASS  起服前世界 = 模板世界（干净起点） —— 逐文件 sha256 比对
PASS  claims：起服就绪
PASS  claims 场景脚本全部断言通过 —— 退出码=0, PASS=13, FAIL=0
PASS  claims 关键断言出现：①A 预约成功 / ②B 抢同一 key / ③B 没落行 / ④反向对照 / ⑤ entity 预约泄漏
PASS  claims：停服（优雅退出） —— RCON stop → java 进程退出
PASS  重置后世界 = 模板世界（重置生效） —— 逐文件 sha256 比对
E2E 通过：10/10 条断言全部通过
```

### 5.1 服务端原文（`evidence/claims-server.log`）

```
[23:07:46 INFO]: Starting minecraft server version 1.21.8
[23:07:47 INFO]: Starting Minecraft server on 127.0.0.1:25566
[23:07:49 INFO]: Done (14.647s)! For help, type "help"
[23:08:01 INFO]: t37ent961 joined the game      ← 真 bot 上线
[23:08:40 INFO]: t37ent961 left the game
[23:08:41 INFO]: Stopping server                 ← 优雅关服
[23:08:42 INFO]: ThreadedAnvilChunkStorage: All dimensions are saved
```

### 5.2 mindserver 起来（`evidence/claims-scenario.log`）

```
启动 mindserver…
[任务板] 已启用（18 个技能可派单，库 E:\我的世界ai\tmp\e2e\claims\bots\_worlds\w-20261114-bf3fa5ef\_board\board.sqlite）
MindServer running on port 18093 on host localhost
[mindserver] 握手 token 已生成: 2f45…1185(len=36)
[mindserver] ⚠ 离线模式（server.properties: online-mode=false）+ 身份绑定已启用。
```

注意任务板库路径落在 `tmp/e2e/claims/bots/_worlds/…`——**世界 id 是在隔离运行目录里懒生成的**，
这正是 `MC_WORLD_DIR` 那两行注释想防的事（否则会写到生产 `server/world`）。

### 5.3 真实动作与真实体

```
真实体: name=zombie uuid=1da0de9f-4731-48c2-b089-f08b4f4279e8 id=37 → key 用 1da0de9f-4731-48c2-b089-f08b4f4279e8
```

实体 UUID 是**真 bot 从实体列表里读出来的**（RCON 的 `data get entity` 输出会被截断拿不到 UUID），
之后 `container:` / `station:furnace@` / `entity:` 三类 key 的争用全部对着真库断言行内容：

```
PASS container ①A 预约成功且查库有 1 行(owner=A, until 在未来) —— {"ok":true,"rows":[{"key":"container:6200,-60,8800","owner":"claimA","until":1794668916297}],"code":"OK"}
PASS container ②B 抢同一 key → CLAIM_CONFLICT 且点名该 key —— {"ok":false,"code":"CLAIM_CONFLICT","conflicts":["container:6200,-60,8800"]}
PASS station ④反向对照：B 用**不同坐标**的同类 key → 必须成功（防"恒冲突"假通过） —— {"ok":true,"code":"OK","altKey":"station:furnace@6207,-60,8800"}
PASS entity ①A 预约成功且查库有 1 行(owner=A, until 在未来) —— {"ok":true,"rows":[{"key":"entity:1da0de9f-…","owner":"claimA","until":1794668917146}],"code":"OK"}
PASS ⑤ entity 预约泄漏：kill 怪后 TTL 到期 claims 行被清理（不永久占用） —— {"before":1,"after":0}
```

场景内还有 `forceload` / `fill` / `setblock` / `summon` / `tp` / `kill` 一串真 RCON 动作，
以及 kill 之后等 TTL 到期再查库（`before=1 → after=0`）——这条只有"真的把怪杀了、真的过期了"才会绿。

> 为什么没跑 `chest` 场景：`scripts/e2e.ps1` 自己标了它是**已知缺陷**（`docs/audit-r5/fixes/09-chest-e2e.md`
> §9/§10，`withdraw/fetch` 多搬 + 账目错，间歇性红）。本轮目标是"证明真机能跑通"，拿一条已知会红的场景
> 记账只会让退出码变成 1、把信号搅浑。它不在本任务验收项里，**如实说明未跑**，不冒充通过。

## 6. 隔离性证明：正式数据一条都没碰

| 检查 | 结果 |
|---|---|
| 正式 `server/world` 是否被本轮写 | **没有**。顶层最近修改时间 `level.dat` = 2026/11/13 22:51:43（早于本轮 23:06 起服）；没有 `w-20261114*` 世界 id 目录 |
| 本轮世界 id 落在哪 | `tmp/e2e/claims/bots/_worlds/w-20261114-bf3fa5ef`（隔离运行目录，随运行目录一起删掉） |
| 正式 RCON 25575 | 全程监听数 0、从未连接（场景一律 `rcon.port=25576`） |
| 正式 `backups/` | 未写。最近三条 `world-20261114-043001`(04:30) / `world-20261113-234124` / `world-20261113-043001`(04:30) 都是既有定时任务的时间点，早于本轮 |
| `server-test/`（junction 的目标） | 完好。清理前后 `libraries` 均 **119** 个文件、`versions` 均 **1** 个文件 |
| 端口最终态 | 25566 / 25576 / 18093 / 25575 监听数全 **0** |
| java 进程最终态 | **0** |
| 我自己起的守护 node（`e2e_server_ctl`） | **0** 残留（另 7 个 node 是别的工作负载，命令行不含 e2e） |

清理动作本身也做了防误删：`libraries/versions/cache` 是指向 `server-test` 的 **junction**，
PowerShell 5.1 的 `Remove-Item -Recurse` 会**跟随**链接删到 `server-test` 真数据。
所以清理是"先 `cmd /c rmdir` 摘链接、再 `Remove-Item -Recurse`"，然后用文件计数验证 `server-test` 没掉东西
（119/1 不变），最后删掉空的 `tmp/e2e`。

## 7. 回归

```
node scripts/tests/ops-regression.mjs
→ ALL PASS: 190 passed, 0 failed      （exit 0，7 秒）
```

全文落盘：`evidence/ops-regression.log`。
`scripts/e2e.ps1` 只改了起服前的日志归档，不改变任何断言、退出码语义或世界重置逻辑，
所以 190/0 与改动前一致。

## 8. 证据文件清单（`docs/audit-r10/evidence/`）

| 文件 | 内容 |
|---|---|
| `e2e-restart-console.log` | restart 场景完整控制台输出（13/13、exit 0） |
| `e2e-claims-console.log` | claims 场景完整控制台输出（10/10、exit 0） |
| `restart-boot1-server.log` | **第 1 次起服**服务端原文：`Done (12.497s)!`、bot 上线、`Stopping server` |
| `restart-boot1-server.err.log` | 第 1 次起服 stderr（仅 Paper"该更新了"提示，无异常） |
| `restart-boot2-server.log` | 第 2 次起服服务端原文：`Done (12.208s)!`、verify bot 上线/离开 |
| `restart-boot2-server.err.log` | 同上 stderr |
| `restart-scenario-stage.log` | stage 阶段：真 bot 复核箱子就位（2/2） |
| `restart-scenario-verify.log` | verify 阶段：真 bot 读箱子/熔炉/记忆（5/5） |
| `claims-server.log` | claims 起服原文：`Done (14.647s)!`、`t37ent961 joined` |
| `claims-server.err.log` | claims stderr（仅版本提示） |
| `claims-scenario.log` | mindserver 启动 + 13 条争用断言 + 真实体 UUID |
| `ops-regression.log` | 190 passed / 0 failed 全文 |
| `run-dir-files.txt` | 清理前运行目录文件清单（证明临时世界/产物都在 `tmp/e2e` 下） |

运行时占用：Paper 每次起服 `-Xms512M -Xmx1024M -XX:+UseG1GC`，超平坦小世界两次起服各约 12–15 秒到 `Done`，
整套两个场景合计约 2 分钟。**内存/端口/依赖都没有成为阻塞点**，无需降级。

## 9. 遗留与边界（如实写）

1. **`chest` 场景未跑**：已知缺陷（`withdraw/fetch` 语义被破坏，间歇红），见 §5.3 结尾。不在本轮验收项。
2. **微软真机登录仍未覆盖**：本轮是 `online-mode=false` 离线 bot。正版账号登录链没有账号也没有测试服，
   属 W1 记录过的同一条残余风险，本轮没有改变它。
3. **`pwsh` 在本机不存在**：`scripts/e2e.ps1` 的 `.EXAMPLE` 写的是 `pwsh scripts/e2e.ps1 ...`，
   但这台机器只有 Windows PowerShell 5.1，照抄示例会 `CommandNotFoundException`。
   实际可用写法：`powershell -ExecutionPolicy Bypass -File scripts\e2e.ps1 -Scenario restart`。
   我没改这段注释（避免扩大 diff），但这个不一致值得下一轮顺手修掉。
4. **日志只留 3 份**：滚动上限 `.1/.2` + 当前。超过 3 次起服的场景（目前没有）会丢最早的原文，
   真要更长的取证链就给 `RunDir` 换个带序号的文件名。
5. **`server-test` 与运行目录共用 `libraries/versions/cache`**：这是刻意的（省 158MB 拷贝/次），
   代价是"删运行目录"这个动作天然危险 —— 已用"先摘 junction 再删"+"文件计数校验"兜住，
   但任何新增的清理路径都必须沿用这个套路。

## 10. 本轮改动清单

| 文件 | 性质 | 内容 |
|---|---|---|
| `scripts/e2e.ps1` | 修改（18+/1-） | `Start-TestServer` 起服前把旧 `server.log`/`server.err.log` 滚动为 `.1`/`.2`，保住每次起服的原始证据；UTF-8 BOM 保持不变 |

未动：`src/**`、`web/**`、`package*.json`、`scripts/compose-smoke.ps1`、`scripts/restore-drill.ps1`、
正式 `server/world`、正式 `backups/`、正式 RCON 25575；未 `git add/commit/checkout/stash`。
