# 我的世界 AI 陪玩 —— 仓库总览

一台 Windows 自托管的小规模 Minecraft 服务器，加一群可以被"派活"的 AI 队友。
她们能导航、采集、合成、跟人走；任务板负责把"派给她的活"变成可追踪的作业；
面板（`web/`）把 bot 的状态、任务板、3D 地形和聊天放到一个页面上。

当前能力的边界（有意为之）：

- **有**：路径导航与 3D 地形视图、采集/合成/跟随、任务板（认领/租约/取消/重试）、
  多 bot 按名路由、第一夜策略（找木头 → 做工具 → 搭庇护所）做成首页一键玩法、
  作业级真实状态（已接单 → 执行中 x/y → 成功/失败原因/已取消）、世界冷备与恢复演练。
- **没有 / 暂不做**：远程部署、后端分层重构、寻路重写。挂机时 bot **不会**自己找活干
  （空闲自造板单默认关闭，见 `MC_IDLE_SELF_JOBS`）。

这个工作区是**两个 git 仓库**叠在一起的：

| 路径 | 仓库 | 装什么 |
|---|---|---|
| `./`（仓库根） | 父仓 | 启动/关服脚本、世界备份、控制台前端源码 `web/`、文档与审计台账 |
| `./mindcraft/` | 独立嵌套仓（父仓 `.gitignore:13` 排除） | Minecraft bot 运行时 + mindserver、Dockerfile、**固化产物 `web-dist/`** |

⚠️ **父仓不跟踪 `mindcraft/`**（`.gitignore:13` 排除，因为子仓自带 `.git`，硬纳进来会变成伪子模块）。
只 clone 父仓拿到的是"控制脚本 + 前端源码"，**没有业务代码，跑不起来**；
新机器上必须**两个仓都 clone** —— 这件事现在由 `scripts/clone-all.ps1` 一条命令负责，不再靠人记。

**所以第 1 步不是"可选"的**：`git clone <父仓>` 单独跑完，`mindcraft/` 一定不在（它不在父仓的 index 里，
连空的占位目录都没有）。判断方法就一条命令：`ls <Dest>/mindcraft/package.json` ——
文件不存在 ⇒ 第 1 步没做（或做了一半）。此时 `scripts/e2e.ps1` 会在**启动前体检**里直接报
`mindcraft 子仓缺失` 并给出补法，而不是等到起服时才炸。
`-LocalSource` 模式要在**父仓检出**里执行（它用「本脚本所在仓库根}/mindcraft」当子仓源）。

## 两个仓怎么推（推送目标不同，别搞混）

两个仓的远端**是同一个地址**（`git@github.com:codezeh/minecraft-ai-agent.git`），
但它们是**两套互不相关的提交历史**（父仓在 2026-11-05 重新初始化过，根提交 `22c41e8`；
远端旧历史上的 `9b316c7` 与本地没有任何共同祖先）。所以**不能两个都推同一个分支**，
后一个会覆盖前一个：

| 仓 | 远端名 | 推送到哪个分支 | 说明 |
|---|---|---|---|
| 父仓 `./` | `origin` | **`main`** | 启动/关服脚本、备份、`web/` 源码、文档 |
| 子仓 `./mindcraft/` | `mine` | **`main-mindcraft`** | bot 运行时、mindserver、Dockerfile、`web-dist/` |

```powershell
# 父仓
git push origin main:main
# 子仓（注意分支名不同！）
git -C mindcraft push mine main:main-mindcraft
```

- 因为两仓历史无关，**首次**把本地 main 推上去需要 `--force-with-lease`（覆盖远端旧 main）。
  覆盖前建议先把远端旧 main 备份成独立分支：`git push origin <旧提交>:refs/heads/backup-<日期>`。
  本仓库已存有一份 `backup-main-20261031`（= 被覆盖前的 `9b316c7`）。
- `panel-main` / `main-local` 等分支是历史遗留，**不要在它们上面继续开发**，
  也不要指望它们与 `main` 能快进合并。
- 子仓 push 会触发它自己的 **pre-push 全量门禁**（正则自检 + preflight + lint + unit_all），
  门禁不过就推不上去——这是正常的，不是网络问题。

## 从零开始（4 步，照做即可）

```powershell
# 1) 两个仓一起拉下来（父仓 → <Dest>，子仓 → <Dest>/mindcraft）
#    有远端时（在任意目录执行）：
pwsh scripts/clone-all.ps1 -ParentUrl <parent-url> -MindcraftUrl <mindcraft-url> -Dest D:\repo
#    只想在本机复现"干净检出"（没有远端也能真跑）：在父仓检出里执行
pwsh scripts/clone-all.ps1 -LocalSource -Dest D:\repo
#    跑完自检：ls D:\repo\mindcraft\package.json 必须存在

# 2) 供给服务端：JDK 21 + Paper jar + server.properties
#    干净 clone 里这三样**一定是缺的**（二进制与口令文件不入库），第 1 步的 clone-all
#    也补不了它们 —— 这就是 R6 #7。provision.ps1 是唯一入口，幂等，可反复跑。
cd D:\repo
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1 -DryRun   # 先体检（零副作用）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1          # 照体检输出落地
#    ★ 要供给哪个版本的 Paper **在仓库里**：config/paper.json（minecraftVersion / build / url / sha256）。
#      干净检出据此下载并用 sha256 校验 → data/server/server.jar。
#    离线机器（不联网、不下载）：-JdkZip <JDK21.zip> -JarFile <paper.jar>
#      -JarFile 路径只做「校验 sha256 + 同卷落地」，配置读取阶段不会再因为缺任何旧文件而退出。
#    本机已有 JDK 21（不想复制 300MB）：-JavaHome "C:\Program Files\Eclipse Adoptium\jdk-21.0.x-hotspot"

# 3) 装运行时依赖（mindcraft 548 个包，首次约 10 分钟；web 是面板与关服脚本要用的）
cd D:\repo\mindcraft; npm ci
cd D:\repo\web; npm ci

# 4) 校验"产物 ↔ 清单 ↔ 源码指纹"是否一致（秒级，不需要 docker）
cd D:\repo; pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -VerifyOnly
```

四步走完之后双击「启动面板.bat」就能起服（第一次较慢：Paper 要在 `data/server/` 下生成
`libraries/`、`cache/`、`world/`）。

`clone-all.ps1` 会做三件容易漏掉的事：**(a)** 检测"父仓 clone 完但没有 `mindcraft/`"的半成品状态并给出明确报错（这正是 R5-004 的用户体感）；**(b)** 校验两个仓的 HEAD 短哈希与 `-Ref` 是否一致；**(c)** 自检 `mindcraft/web-dist/` 与 `MANIFEST.json` 是否随仓库到位（缺了就明说镜像会构建失败）。参数：`-ParentUrl` / `-MindcraftUrl` / `-Dest`（必填）/ `-Ref`（可选）/ `-LocalSource`。

### 第 2 步到底补了什么（`scripts/provision.ps1`）

| 缺的东西 | 为什么 clone 拿不到 | provision 怎么补 |
|---|---|---|
| `.tools/jdk-*\bin\java.exe` | `.gitignore` 排除 `/.tools/`（约 300 MB） | 用 `-JdkZip` 解压、`-JdkUrl` 下载，或 `-JavaHome` 给已有 JDK 21 做目录联接（不复制） |
| `data/server/server.jar` | `.gitignore` 排除 `*.jar` | 读**入库**的 `config/paper.json`（版本 / 下载地址 / **sha256**）下载并校验；`-JarFile <jar>` 走完全离线的同一条落地路径 |
| `data/server/server.properties` | 只跟踪 `server.properties.example`（真文件含 RCON 口令） | 从 `.example` 生成，并把 `rcon.password=CHANGE_ME` 换成随机 32 位十六进制 |

三条都是**幂等**的：已经就绪就只做体检、不覆盖（`server.jar` 指纹不符时拒绝覆盖，除非 `-Force`）。
`-DryRun` 只打印计划、不下载不写文件。想审计这条链只需两条命令：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1 -DryRun   # 应打印四项 OK（已是可跑状态）
```

### Paper 的版本从哪来：`config/paper.json`（入库）

**之前为什么装不上**：provision 读 `data/server/.paper-url` 拿下载地址，而 `.gitignore` 只放行
`data/server/` 下几个**文本白名单**（`bukkit.yml` / `server.properties.example` / …），`.paper-url`
不在里面 ⇒ 干净检出里必然没有它 ⇒ provision 在「读配置」阶段就 `exit 2`，
**连 `-JarFile <本地 jar>` 这条完全离线的路径都走不到**（"本机恰好有这个文件"把缺陷整个掩盖了）。

现在真源是入库的 `config/paper.json`：

| 字段 | 作用 |
|---|---|
| `minecraftVersion` / `build` / `version` | 人读的版本标识（`1.21.8` / `60` / `1.21.8-60`） |
| `url` | PaperMC fill-data 的下载地址（末段就是文件指纹） |
| `sha256` | 落地前后都校验的指纹；与 `url` 末段天然一致 |
| `fileName` | 落到 `data/server/` 时的原始文件名（最终写成 `server.jar`） |

读取顺序（实现只有一份：`scripts/lib/paper_config.ps1`）：
`data/server/paper.json`（可入库的本地覆盖，用于临时钉某个 build）→ `config/paper.json`（真源）→
`data/server/.paper-url`（**已废弃**，仅兼容，读到会打 WARN）。
三者都没有时，**只有**同时没有 `-JarFile`、也没有现成的 `data/server/server.jar` 才算环境错误（退出码 2）；
给了 `-JarFile` 就照常落地（只是不做指纹校验）。

换版本：改 `config/paper.json` 的版本字段 + `url` + `sha256`，然后跑一次自检：

```powershell
# 配置格式 / 三条来源解析 / git 忽略规则 三项自检（离线，秒级）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/paper-config-regression.ps1
# 单纯确认这两个文件不会被 git 忽略（应无输出）
git check-ignore -v config/paper.json data/server/paper.json
```

### 从干净检出验证「能跑」（不是「本机能跑」）

```powershell
# 一个独立临时目录，不在 data/ 里（否则等于在"本机现场"上验证，结论无效）
pwsh scripts/clone-all.ps1 -LocalSource -Dest D:\tmp\clean-checkout
cd D:\tmp\clean-checkout
ls mindcraft\package.json          # 第 1 步真的拉到了子仓

# 供给：离线路径（无网络也能跑完；-JavaHome 只是目录联接，不复制 JDK）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1 `
    -JarFile D:\old\paper-1.21.8-60.jar -JavaHome "C:\Program Files\Eclipse Adoptium\jdk-21.0.x-hotspot"

# 起服自检：e2e 的启动前体检会先列出「缺什么 + 怎么补」，再决定是否起服
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario restart
```

`e2e.ps1` 的场景（每个都独立起服、独立运行目录 `data/tmp/e2e/<scenario>`，互不干扰）：

| 场景 | 验什么 | 大约耗时 |
|---|---|---|
| `-Scenario restart` | 起服 + 重启后世界/任务板状态不丢 | 短 |
| `-Scenario claims` | 任务板认领/租约语义 | 短 |
| `-Scenario chest` | 团队箱子读写 | 短 |
| `-Scenario idle` | **空闲不自造板单**（双向断言：开关关时零自造，开时自造≥1） | 约 4 分钟 |
| `-Scenario w4g` | W4g 真机项：隧道掘进、梯子攀爬、10 轮深水横渡 | 较长 |
| `-Scenario firstnight` | **第一夜真机回归**：新建 bot → 入服 → 跟随 → 采集核对背包 → 取消 → 停服并校验备份 | 较长（起 agent + 冷备 + 三维度校验） |
| `-Scenario all` | `claims` / `restart` / `chest` / `idle` 四个都跑（**不含** `firstnight`，它成本不同量级） | 中 |

排查失败时加 `-KeepRun` 保留现场（`data/tmp/e2e/<scenario>/`，含 `agent.log`、`server.log`）；
不加也会在失败时自动保留。

`e2e.ps1` 的路径全部来自 `scripts/lib/repo_paths.ps1` 的 `data/` 布局
（`data/server` 的 jar、`data/server-test` 的 `libraries|versions|cache` 复用源、`data/tmp/e2e/<scenario>`
运行目录）。它**复用** `data/server-test` 里的 `libraries/ versions/ cache/`（junction，只读）——
干净检出里没有那三个目录时，体检会明确说出「从跑过的 `data/server` 复制过来」这条修法。

## 统一测试入口（本地 / CI 同一套命令）

```powershell
# 只检查环境与命令顺序，不跑测试
pwsh -NoProfile -File scripts/test-all.ps1 -DryRun

# 完整跑：根仓回归 + 组合锁 + mindcraft 全量门禁 + web 单测
pwsh -NoProfile -File scripts/test-all.ps1

# 加上联网依赖审计，GitHub Actions 使用此模式
pwsh -NoProfile -File scripts/test-all.ps1 -OnlineAudit

# 只跑前端离线单测
node web/scripts/run-unit.mjs
```

`scripts/test-all.ps1` 是本地与 GitHub Actions 共用的唯一测试入口，避免 CI 和本地各维护一份命令清单。CI 的父仓/子仓组合以 `compat.lock.json` 为准，子仓提交必须已经推到远端，否则 Actions 会在检出子仓时直接失败。

> `compat-lock.mjs --verify` 按设计拒绝脏工作树：本地有未提交改动时，第 3 步会红。这是发布门禁，不是测试脚本坏了；提交后或在干净检出/CI 中再跑完整入口。

## 备份与恢复（手动 / 自动 / 演练）

备份是**冷备**：先优雅关服再备。运行期 Paper 独占 `world/session.lock` 并缓存 `region/*.mca`，
热备物理上不可能一致（脚本检测到服务端在跑会直接拒绝，退出码 2）。

| 场景 | 命令 |
|---|---|
| 手动备一次（**先关服**） | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-world.ps1` |
| 想连明文 RCON 口令一起备 | 上面加 `-IncludeSecrets`（默认**不带**，见下） |
| 校验一份备份是否完整 | `powershell -File scripts\verify-world-backup.ps1 -BackupDir backups\world-<时间戳>` |
| 真恢复到临时服演练 | `powershell -File scripts\restore-drill.ps1 -BackupDir backups\world-<时间戳>` |
| 注册每日兜底计划任务 | `powershell -File scripts\install-backup-task.ps1` |
| 停服后自动备份 | 自动：`stop-panel.ps1` 确认 java 已退出后触发 |

### 配置只有一份：`config/backup.json` —— 手动备份也读它

**R6 #7-②**：以前这份配置只在 `-FromConfig`（自动备份/计划任务）时被读，而 README 教的是裸跑，
于是**人工备份永远不读 `excludeSecrets`**，会产出含明文 RCON 口令的备份。现在：

| 字段 | 作用 | 手动备份是否生效 |
|---|---|---|
| `enabled` | 自动备份总开关（`false` ⇒ 停服不备、计划任务跳过） | **不拦**手动备份（手动=你明确要求） |
| `onServerStop` | 停服后自动备份（主路径） | 不适用 |
| `dailyAt` | 每日计划任务的时刻 | 不适用 |
| `keep` | 保留最近几份（只清理带 `manifest.json` 的目录） | 生效（`-Keep` 可覆盖） |
| `excludeSecrets` | 备份里是否抹空 `rcon.password`（默认 `true`） | **生效**（`-ExcludeSecrets` / `-IncludeSecrets` 可覆盖） |

也就是说：**裸跑 `backup-world.ps1` 现在会自动抹掉 RCON 口令**（`server.properties` 其余设置全保留，
恢复后按 manifest 的 `redacted` 填回口令即可）。真要带明文口令备份，必须显式 `-IncludeSecrets`，
此时脚本会警告"备份目录属敏感数据"，manifest 记 `containsSecrets=true`。
两个参数同时给会直接失败（退出码 1）—— 不猜你想要哪个。

每份备份的 `manifest.json` 里有 `secretsPolicy` 记录本次口令策略的来源
（`config/backup.json` / 命令行），恢复者能回答"这份备份为什么带/不带口令"。


## 从干净检出到可运行镜像（发布路径）

第四轮审计 ④ 的问题就是这条路径不可复现：`web-dist/` 从未入库、HEAD 的 Dockerfile 没有
`COPY web-dist`、mindserver 只查 `/web/dist` —— 干净克隆要么构建失败，要么镜像里 `/console` 静默 404。
现在这条路径被一条命令管住：

```powershell
# 1) 两个仓都 clone —— 用上面第 1 条命令（scripts/clone-all.ps1），它会连子仓一起拉

# 2) 一条命令：构建前端 → 同步固化产物 → 校验清单/源码指纹 → docker build
#    → 起容器 → 断言 /console 与首个静态资源均 200 → 清理
pwsh scripts/release.ps1
```

常用变体：

| 命令 | 作用 | 耗时 |
|---|---|---|
| `pwsh scripts/release.ps1` | 全链路（含镜像与运行时 200 断言） | 首次几分钟（apt/npm 有缓存后更快） |
| `pwsh scripts/release.ps1 -SkipDocker` | 只刷新 `mindcraft/web-dist` 并校验，不建镜像 | 秒级~1 分钟 |
| `pwsh scripts/release.ps1 -VerifyOnly` | 只校验"产物 ↔ 清单 ↔ 源码指纹"是否一致 | 秒级 |
| `pwsh scripts/release.ps1 -DockerExe 'wsl -e sudo docker' -ProbeExe 'wsl -e curl'` | 本机只有 WSL 里的 docker 时 | 同上 |

### 正式发版验收：`scripts/release-gate.ps1`（一条命令，三项一起过）

`release.ps1` 是**开发期/自检**入口；发版前跑这个：

```powershell
pwsh scripts/release-gate.ps1
```

它串起三件事，任一项不成立就不许发版：

| # | 检查 | 判据来源（不复制判据） |
|---|---|---|
| ① | 双仓组合锁：两仓 HEAD == `compat.lock.json`，且**工作树必须干净** | `node scripts/compat-lock.mjs --verify` |
| ② | 产物 ↔ 源码 ↔ 清单 一致 | `scripts/release.ps1 -VerifyOnly` |
| ③ | compose 真起容器冒烟（`/console` 200 + restart 后状态不变） | `scripts/compose-smoke.ps1` |

**退出码就是结论，只有三种**：

| 退出码 | 含义 | 能不能发版 |
|---|---|---|
| `0` | 三项都**真跑过**且都通过 | 能 |
| `1` | 有项**失败** | 不能 |
| `2` | 有项**未验证**（本机没 docker / `-SkipSmoke` / 前置不满足） | **不能**（未验证 ≠ 通过） |

这条区分是刻意的：以前 `release.ps1` 全链路里 compose 烟测返回 2 只打一行 WARN 就继续，
最后仍打印「发布自检通过」—— 于是"没测"被读成了"测过"。现在 2 单独成码，脚本最后一行
只会写「验收通过」或「验收**未达成**」，不会用 WARN 混过去。
子检查的完整输出落在 `data/tmp/gate/gate-<时间戳>/`。

**docker 在 WSL 里时**（本机 `docker` 不在 PATH，但 `wsl -e sudo docker` 可用）要把三样一起传下去，
否则门会拿 Windows 侧的 `docker`（不存在）判定成"未验证"：

```powershell
# -DockerExe      docker 在哪（WSL 里且需要 sudo）
# -ProbeExe       探测必须与 docker 同侧，否则连不上 WSL 里的端口
# -DockerContextPath  构建上下文目录；Windows 路径会自动翻成 /mnt/e/…
pwsh scripts/release-gate.ps1 `
  -DockerExe 'wsl -e sudo docker' `
  -ProbeExe 'wsl -e curl' `
  -DockerContextPath 'E:\我的世界ai\mindcraft'
```

三个参数都是**真透传**给 `scripts/compose-smoke.ps1` 的（不传时保持默认：按 `docker` 找不到 ⇒ UNVERIFIED）。
`-DockerContextPath` 给出后会变成 compose 的 `--project-directory`；不给就由 compose 按文件位置推断。

### 验收门的负向证据（必须能红，否则门是装饰）

这几条要**定期实跑**，跑出来的红/绿以执行记录为准（不要只凭"逻辑上会红"）：

| 负向场景 | 怎么造 | 期望 |
|---|---|---|
| 脏树不许过 | 改任一受跟踪文件但**不提交**，然后跑 `release-gate.ps1` | ① 红 ⇒ 整体退出码 1（锁绑提交，不绑工作树字节） |
| 子项失败 ⇒ 整体非零 | 让产物与源码不一致（例如只改 `web/src/**` 不重新生成 `web-dist`） | ② 红 ⇒ 整体 1 |
| 未验证 ≠ 通过 | `release-gate.ps1 -SkipSmoke`；或本机没有 docker 时直接跑 | 该项 `UNVERIFIED` ⇒ 整体 **2**（**不是** 0） |
| 空集合不算通过 | （单测覆盖）判定规则收到 0 条检查 | 整体 2 |

判定规则本身（`scripts/lib/gate_verdict.ps1`）是纯函数，离线可测：
`pwsh scripts/tests/gate-verdict-regression.ps1`（含 27 种状态组合穷举，断言「含未验证绝不是 0」）。

**门的三种出口是实测过的**（`-Group 6`，用系统临时目录里的存根脚本驱动**真实的门**，存根不入库、不改判据）：

| 场景 | 存根设定 | 实测退出码 |
|---|---|---|
| 三项全绿 | 0 / 0 / 0 | **0**（打印「验收通过…可以发版」） |
| 组合锁失败 | 1 / 0 / 0 | **1** |
| 产物不一致 | 0 / 1 / 0 | **1** |
| 只有烟测未验证 | 0 / 0 / 2 | **2**（打印「未达成」，绝不出现"可以发版"） |
| 烟测真失败 | 0 / 0 / 1 | **1**（与"未验证 2"区分开） |

### 发版前的最小序列（提交 → 重打锁 → 验门）

锁绑定的是**提交**，所以顺序不能颠倒（先 stamp 再改代码 = 立刻作废）：

```powershell
# 1) 两个仓分别提交干净（父仓 + mindcraft 子仓；锁一次管两边）
git status --porcelain ; git -C mindcraft status --porcelain
git add -A ; git commit -m "<本次改动>"
git -C mindcraft add -A ; git -C mindcraft commit -m "<本次改动>"     # 子仓有改动时才需要

# 1.5) ★ 改过 web/ 的提交之后：先把产物刷出来并**一起提交**，否则第 ③ 项永远红
#      （mindcraft/web-dist 是**被跟踪的**：MANIFEST.json + assets/*，共 19 个文件）
pwsh scripts/release.ps1 -SkipDocker
git -C mindcraft add web-dist ; git -C mindcraft commit -m "chore(web-dist): 随本次前端改动重建产物"

# 2) 重新打锁（两仓都干净时打的锁才有意义）
node scripts/compat-lock.mjs --stamp

# 3) 锁文件也是"本次改动"的一部分，必须一起提交，否则下一次 verify 会因为锁未提交而红
git add compat.lock.json ; git commit -m "chore(compat): 重新 stamp 发布组合锁"

# 4) 验门（0 才能发版；docker 在 WSL 里时用上面那条带三个参数的命令）
pwsh scripts/release-gate.ps1
```

### 为什么构建期会拦住"缺产物"

`mindcraft/Dockerfile` 在 `COPY web-dist ./web-dist` 之后有一段 `RUN` 做硬校验：
缺 `index.html`/`MANIFEST.json`、文件与清单 sha256 不符、`index.html` 引用了产物里不存在的
chunk、或产物目录里有清单未记录的野文件 ⇒ **docker build 直接失败**。
所以"删掉 `web-dist/` 再构建"得到的是一条明确报错，而不是一个 `/console` 404 的镜像。

产物本身的指纹与生成时间记在 `mindcraft/web-dist/MANIFEST.json`
（`source.hash` = 源码指纹，`artifact.hash` = 产物指纹，`generatedAt` = 生成时间），
字段说明见 `mindcraft/web-dist/README.md`。

### 发布纪律

- 改过 `web/`（前端源码）之后**必须**重跑 `scripts/release.ps1 -SkipDocker` 并把
  `mindcraft/web-dist/**` 一起提交，否则镜像里的控制台是旧版本，`-VerifyOnly` 会红。
- 要发布"某次提交"的产物、而工作树里还有别人的改动时：
  `git worktree add tmp/rel-src <ref>` 然后用 `-SourceRoot tmp/rel-src/web`。
- 推送远端需要人工确认——脚本只做本地构建与自检，不推送。
