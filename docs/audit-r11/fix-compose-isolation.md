# OPS-01 修复：compose 烟测的存档/任务板隔离

- **任务**：`t5`（报告 §2 P0-10 / `docs/audit-r11/ops.md` OPS-01）
- **改动文件**
  - `scripts/compose-smoke.ps1`（改）
  - `mindcraft/docker-compose.smoke.yml`（**新增**）
  - `docs/audit-r11/fix-compose-isolation.md`（本文件）
- **未改**：`mindcraft/docker-compose.yml`（语义改动属 `t11`，本任务刻意不碰，避免并发写同一文件；隔离不需要改基础文件，见 §3）
- **未执行**：**没有真跑烟测**（会起容器，任务书明令禁止）。所有验证都是静态解析 + 函数级自测。

---

## 1. 根因（修前是什么样）

修前 `scripts/compose-smoke.ps1:96` 只用 `mindcraft/docker-compose.yml` 起容器，而那份文件把**生产**目录以 **rw** 挂进去：

| 容器内 | 宿主机 | 性质 |
| --- | --- | --- |
| `/app/world` | `../server/world` | **唯一一份**生产存档（含 `world-id.json`，决定 `_worlds/<id>` 全部数据归属） |
| `/app/bots` | `./bots` | 生产 bots，含 `bots/_worlds/<id>/_board/board.sqlite`（**生产任务板库**） |

脚本唯一的相关保护是 `:583-609` 在 `compose restart` **前后**比对 `world_id` 与板表行数——这是**事后检测**：容器内的 mindserver 在启动期就以写权限打开了这两个目录，若它写坏了存档，脚本能做的只是把本次判为失败，而损坏已经发生，且没有第二份可回滚。审计据此定为「高」：后果是唯一生产存档被静默损坏 / world_id 重置。

---

## 2. 修法（现在是什么样）

### 2.1 派生覆盖文件 `mindcraft/docker-compose.smoke.yml`（新增）

只覆盖两个 target，其余一律沿用基础文件：

```yaml
services:
  mindcraft:
    volumes:
      - ./tmp/smoke-${SMOKE_ID:?smoke id not set, run scripts/compose-smoke.ps1}/bots:/app/bots
      - ./tmp/smoke-${SMOKE_ID:?smoke id not set, run scripts/compose-smoke.ps1}/world:/app/world
```

关键点（每条都在本机实测过，不是推测）：

1. **靠 target 覆盖，不靠"完整重列"**。compose 对 `volumes` 按**容器内 target 路径**合并，同 target 由后一份文件覆盖，不同 target 保留基础文件的。所以只写两条即可，`settings.js` / `keys.json` / `profiles` 仍在（实测见 §4.1）。不重列是为了避免「基础文件改了、覆盖文件忘同步」的静默分叉。
2. **必须写 `./tmp/…`，不能写 `tmp/…`**。实测：source 不以 `.` `/` `~` 开头时，compose 短语法把它当**命名卷**，报 `service "mindcraft" refers to undefined volume tmp/smoke-…/bots: invalid compose project`，根本不产生 bind mount。这是我们自己踩到并修掉的坑。
3. **用相对路径**（`./tmp/smoke-<id>/…`，按 project directory = `mindcraft/` 解析）。写死绝对路径会在「Windows 原生 docker」与「WSL 里的 docker（`/mnt/e/…`）」两种跑法下必坏一侧——这也正是基础文件用 `./` 与 `../` 的理由。
4. **副本落在 `mindcraft/tmp/`**：已被 `mindcraft/.gitignore` 的 `tmp/` 与 `mindcraft/.dockerignore` 的 `tmp`/`tmp-*` 双排除 ⇒ 副本既不入库、也不进镜像构建上下文（否则每次烟测都会把副本喂进 `COPY . .` 的上下文）。
5. `${SMOKE_ID:?…}` 的**提示语里不放花括号**：`{`/`}` 会与插值语法互相干扰，且会让静态自检的正则误判。现在提示语是纯文本 `smoke id not set, run scripts/compose-smoke.ps1`。

### 2.2 `scripts/compose-smoke.ps1`：所有 compose 调用强制两份文件

新增 `Get-ComposeArgs`，把 `-p <project> -f <基础> -f <覆盖>` 收在**一处**，并把 8 个调用点（`config` / `config --format json` / `up` / `restart` / `logs`×3 / `down` / 打印用的命令行）全部改为走它：

```powershell
function Get-ComposeArgs {
    param([string[]]$Rest)
    return (@('-p', $ProjectName) + $composeFileArgs + @($Rest))
}
```

为什么值得专门收口：**最坏的失败形态不是"起不来"，而是"config 看着是副本、up 却是生产"**——只要有一个子命令漏带覆盖文件就会这样。收口后这个形态在代码层面不可能出现。

`$WorldDir` / `$BotsDir` 同步指向副本，因此 `Get-WorldState` / `Get-BoardState` / 所有断言自动改读副本；生产路径另存 `$ProdWorldDir` / `$ProdBotsDir`，**只用于门禁比对**。

`SMOKE_ID` 与 `MINDSERVER_TOKEN` 走同一套转发（PowerShell 环境 → `wsl.exe` 的 `WSLENV` 点名 → `sudo -E`），`WSLENV` 段的循环改为同时点名两个变量；并在 `finally` 里还原（不留副作用）。

### 2.3 三道门禁（全部在 `up` 之前，且都 fail-closed）

| # | 门禁 | 位置 | 不满足时 |
| --- | --- | --- | --- |
| 1 | **覆盖文件必须存在且静态合格**：有效行里不得出现生产存档挂载、不得出现生产 bots 挂载；且必须能找到两条指向 `./tmp/smoke-${SMOKE_ID}/{world,bots}` 的挂载 | `[1/8]`，不需要 docker | **退出码 1**（不是 SKIP：仓库自带一条会写生产存档的路径是缺陷，不是"本机缺条件"） |
| 2 | **`compose config` 插值必须成功**，且 `MINDSERVER_TOKEN` / `SMOKE_ID` 真的进了 docker 进程 | `[2/8]` | 退出码 2（SKIP，未验证）+ 点名是哪个变量没到（两条插值分别报错，避免人去查错墙） |
| 3 | **解析后的实际挂载表**：`/app/world` 与 `/app/bots` 各**恰好一条**、`type=bind`、源落在 `tmp/smoke-<id>/` 下、且**不得**是 `server/world` 或 `mindcraft/bots` | `[2/8]`，`up` 之前 | **退出码 1**，不启动任何容器 |

门禁 3 优先用 `docker compose config --format json` 逐字段断言（`services.mindcraft.volumes[].type/source/target`）；老版本 compose 没有 `--format json` 时退回**文本保守断言**（只做子串判定：宁可误报失败，也不放过生产路径）。两者都拿不到解析结果时同样**判失败**，不会"看不见就当没事"。

**绝不回退**：修前的行为（只给基础文件就跑）在脚本里已经不存在——覆盖文件缺失 ⇒ 门禁 1 直接失败，不存在任何"没有覆盖文件时降级运行"的分支。

### 2.4 副本生命周期

- `[1/8]` 之后、`up` 之前创建 `mindcraft/tmp/smoke-<id>/{world,bots}`（先建好，避免 docker 以 root 自建、且失败点晚于整个 build）。
- `finally` 的 `[8/8]` 里**无条件**删除，与 project 清理同口径。删除前校验路径形状必须是 `<repo>/mindcraft/tmp/smoke-<SmokeId>`，否则拒绝删除（这段代码手里握着 `-Recurse -Force`；已实测拒绝删 `server/world` 与 `mindcraft/tmp`）。
- `-KeepOnFailure` 只保留**容器**现场，副本照删；要复现用 `-SmokeId <id>` 重跑。
- 新增可选参数 `-SmokeId`（默认随机 8 位十六进制），同时决定副本目录与 `${SMOKE_ID}` 插值，二者天然一致。

### 2.5 `:390` 那条 SKIP 的射程（审计 `verify.md:131` 的纠正，已写进脚本注释）

保留 8080 被占即 SKIP 的行为，但把口径写清：它挡住的是**「网页面板在跑」**（面板占着 `127.0.0.1:8080`，而 compose 的宿主端口写死 8080，容器 bind 不上）；它**挡不住**「Minecraft 服务端在跑」——手工 `start.bat` 起服、或只停面板不停服务端时 8080 空闲，修前脚本照样会往下跑，与真服务端**并发写同一份 `server/world` 与 `board.sqlite`**。隔离落地后这条残余风险被消除（容器不挂生产目录），故不需要再加"服务端在跑就 SKIP"的门禁；端口冲突仍是硬约束，SKIP 保留。

---

## 3. 为什么不动 `mindcraft/docker-compose.yml`

隔离完全由"覆盖文件 + 强制带两份文件"实现，基础文件**不需要任何改动**：

- 基础文件继续是生产部署的唯一真相（`./bots` 与 `../server/world` 在生产里就是对的）；
- 若把基础文件改成"默认副本"，生产部署反而会挂错目录；
- 且 `docker-compose.yml` 的 OPS-02/03/04/20 修复归 `t11`，本任务不去碰同一文件，避免并发覆盖。

给 `t11` 的提醒：**改基础文件的 volumes 时，`docker-compose.smoke.yml` 的两条覆盖要一起看**——新增的 mount 不需要同步（按 target 合并），但**如果改了 `/app/world` 或 `/app/bots` 的 target 名**，覆盖文件与门禁的 target 常量（`/app/world`、`/app/bots`）必须同步，否则门禁 3 会以"出现 0 次"失败——这是有意的（fail-closed）。

---

## 4. 验证（都是真跑出来的，且都没有起容器）

### 4.1 `docker compose config` 静态解析（本机 WSL docker 29.1.3 + compose v2 2.40.3）

```
$ wsl -e sudo -n env MINDSERVER_TOKEN=dummy123 SMOKE_ID=abc12345 \
    docker compose -f /mnt/e/…/mindcraft/docker-compose.yml \
                   -f /mnt/e/…/mindcraft/docker-compose.smoke.yml config
（退出码 0）
    volumes:
      - type: bind
        source: /mnt/e/我的世界ai/mindcraft/settings.js      ← 保留（基础文件）
        target: /app/settings.js
      - type: bind
        source: /mnt/e/我的世界ai/mindcraft/keys.json        ← 保留
        target: /app/keys.json
      - type: bind
        source: /mnt/e/我的世界ai/mindcraft/profiles         ← 保留
        target: /app/profiles
      - type: bind
        source: /mnt/e/我的世界ai/mindcraft/tmp/smoke-abc12345/bots   ← **副本**（覆盖了 ./bots）
        target: /app/bots
      - type: bind
        source: /mnt/e/我的世界ai/mindcraft/tmp/smoke-abc12345/world  ← **副本**（覆盖了 ../server/world）
        target: /app/world
```

`/app/world` 与 `/app/bots` **各恰好一条**，源均为副本；另三条 base 挂载原样保留 ⇒ 合并语义与本任务假设一致，且**生产路径没有出现在任何容器的挂载里**。

反向证据（只用基础文件解析）同样取得：`/app/world → /mnt/e/…/server/world`、`/app/bots → /mnt/e/…/mindcraft/bots`——这正是门禁 3 要拦的形态，自测里被判失败（§4.3 C/E）。

`SMOKE_ID` 未设置时的失败形态也实测过（保证"起不来"而不是"起来了但挂生产"）：

```
error while interpolating services.mindcraft.volumes.[]: required variable SMOKE_ID
is missing a value: smoke id not set, run scripts/compose-smoke.ps1
```

### 4.2 静态断言（grep）

```
$ grep -n '\.\./server/world' mindcraft/docker-compose.smoke.yml
(无输出，退出码 1)                       ← 任务要求的断言：通过
$ grep -nE '^[^#]*(server/world|\./bots)' mindcraft/docker-compose.smoke.yml
(无输出，退出码 1)                       ← 有效行里也没有生产挂载
```

> 说明：早先版本把 `../server/world` 写在**注释**里，被上述 grep 命中。虽然注释挂不进容器，但"任务要求 grep 干净"与"注释可以被顺手改成配置"两点都指向同一结论，故把注释改写为"基础文件的第 34 行（生产存档 → /app/world）"这类不含该字面量的说法。

### 4.3 门禁函数级自测（把脚本里的门禁函数抽出来，喂真实 config 输出）

| 用例 | 输入 | 期望 | 实测 |
| --- | --- | --- | --- |
| A 覆盖文件静态自检 | 真实 `docker-compose.smoke.yml` | 0 问题 | **0** ✅ |
| B 挂载门禁（JSON） | base+smoke 的真实 JSON | 0 问题 | **0** ✅ |
| C 挂载门禁（JSON） | 只用 base 的真实 JSON | ≥2（点名生产路径） | **4** ✅ `/app/world 仍指向生产存档`、`/app/bots 仍指向生产 bots` 等 |
| D 文本退路 | base+smoke 的真实文本 | 0 | **0** ✅ |
| E 文本退路 | 只用 base 的真实文本 | ≥2 | **2** ✅（找不到副本挂载） |
| F 无解析结果 | 空 | ≥1（fail-closed） | **1** ✅ |
| G 拒绝删生产路径 | `SmokeRoot = server/world` | False 且目录仍在 | **False，仍在** ✅ |
| G2 拒绝删 `mindcraft/tmp` | `SmokeRoot = mindcraft/tmp` | False 且目录仍在 | **False，仍在** ✅ |
| G3 正常删自己的副本 | 造一个 `tmp/smoke-zzz99999/world/world-id.json` | True 且目录消失 | **True，已消失** ✅ |
| H 变异测试：把覆盖文件改回生产路径 | 两份 mount 行被替换 | ≥2 | **4** ✅（门禁 1 会以退出码 1 拦下） |

### 4.4 语法与编码

```
$ powershell -NoProfile -Command '[Parser]::ParseFile(...)'   → PARSE OK
$ file scripts/compose-smoke.ps1
scripts/compose-smoke.ps1: Unicode text, UTF-8 text, with CRLF line terminators
```

**踩坑记录（值得留在仓库里）**：本文件原来带 UTF-8 **BOM**，而 `#Requires -Version 5.1` 的脚本在 Windows PowerShell 5.1 下是按 ANSI 解码的——**没有 BOM 时中文会乱码且直接产生语法错误**（首次改完就报 `Unexpected token 'SKIP]'` 一串）。编辑过程中 BOM 被剥掉过两次，已确认最终文件带 BOM（`ef bb bf`）+ CRLF，与 `release.ps1` / `e2e.ps1` 等同类脚本一致。

### 4.5 没有做的事（诚实交代）

- **没有真跑 `scripts/compose-smoke.ps1`**：它会 `up --build` 起容器，任务书明令禁止。因此"容器真的落在副本上"这一步**尚无运行时证据**，只有静态解析 + 门禁自测的证据。给下一次真实运行的人：预期输出里应出现
  `挂载隔离门禁通过：/app/world 与 /app/bots 各恰好一条，源是 tmp/smoke-<id>/…`，
  且结束时 `已清理副本目录：…\mindcraft\tmp\smoke-<id>`。
- 未跑 `scripts/compose-gate.mjs`（它只看基础文件的 YAML 语义，本次未改该文件）。

---

## 5. 取舍与残余风险

1. **"板写入留存"的证据变弱了（有意的取舍）**。副本是空目录，首次启动只会生成 `world-id.json`，**不会**有 `board.sqlite` ⇒ `[4/8]`/`[7/8]` 里"板计数不变"退化为 WARN（脚本已明确写出"这次只证明没被创建，不能证明写入留存"）。修前那条断言之所以"有数据可比"，正是因为它读的是**生产板库**——拿唯一一份数据做实验。现在：
   - 仍然强成立的：`world_id` sidecar 在宿主副本里出现、`restart` 前后**字节不变**（这一条证明"bind mount 真的持久化"，也是历史上 bug 最集中的地方）；
   - 想覆盖写入留存：对烟测容器里的面板建一条任务，或用 `-SmokeId <id>` 复用上次副本再跑。
2. **副本留在 `mindcraft/tmp/` 期间占用磁盘**：单次烟测量级很小，且 `finally` 无条件删除；异常退出（`SIGKILL`）时可能残留，路径带随机 id，肉眼可辨，可手工删。
3. **`docker` 在 WSL 里时副本文件由 root 建**：`Clear-SmokeRoot` 删除失败会 WARN 并给出手工命令 `wsl -e sudo -n rm -rf /mnt/e/…/mindcraft/tmp/smoke-<id>`（不静默失败）。
4. **仍是"假绿"防护而非"真隔离"的一部分**：如果将来有人在 `up` 之外手工 `docker compose -f docker-compose.yml up`（不带覆盖文件），生产挂载照样会发生。脚本管不到手工命令；`docker-compose.smoke.yml` 的头部注释已写明必须两份一起用。若要把这条也变成硬约束，需要把基础文件改成"生产组合单独一份"（属 `t11` 的 OPS-02/03/04/20 范畴），本任务不做。

---

## 6. 复核者速查

```powershell
# 1) 静态解析（不启动容器；本机 docker 在 WSL 里）
$env:SMOKE_ID='abc12345'; $env:MINDSERVER_TOKEN='dummy'
wsl -e sudo -E docker compose -f /mnt/e/我的世界ai/mindcraft/docker-compose.yml `
                              -f /mnt/e/我的世界ai/mindcraft/docker-compose.smoke.yml config
#   → volumes 里 /app/world、/app/bots 各一条，source 均为 .../mindcraft/tmp/smoke-abc12345/*

# 2) 静态断言
Select-String -Path mindcraft/docker-compose.smoke.yml -Pattern 'server/world'   # → 无匹配

# 3) 真跑（会起容器，请自行确认可接受）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1 `
    -DockerExe 'wsl -e sudo -E docker' -ProbeExe 'wsl -e curl'
```
