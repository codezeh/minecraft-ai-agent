# 第七轮 #4：固定并验证发布组合（compat 锁 / clone-all 按锁检出 / compose 烟测 / release 接线）

本文件是 `compat.lock.json` 里 `evidence` 字段指向的**证据文档**：每条断言都要能在这里找到
「哪台机器、哪条命令、真实输出、真实退出码」。凡本机跑不了的，单列在 §7「未验证边界」，
**不写"应该没问题"**。

- 实施/取证机器：Windows 10/11 + MSYS bash，`node v24.16.0`、`npm 11.13.0`、`git 2.56.0.windows.4.niugit`、Windows PowerShell 5.1
- R7 原始取证时间：2026-11-14；§2 的 W5.2a clone-lock 更新：2026-12-02（见当前 `verifiedAt`）
- **本机没有 docker**（`docker: command not found`）⇒ compose 相关的一切只能做到「脚本正确 + 本机 SKIP 为未验证」

---

## 1. 这一项到底在修什么

`mindcraft/` 在父仓 `.gitignore:13` 里，**不是 submodule**。所以「父仓某次提交」根本不记录
子仓是哪个提交。旧行为是两仓各取默认分支 —— 那是一个**谁也没测过的组合**：UI 期望的事件、
服务端注册的事件、`world_id` 的存放位置都可能错位，而错位只在运行期以「点了没反应 / 板看起来被清空」
的形式暴露。

这一项把「哪两个提交配起来才算发布」变成一个**可判定的断言**，并把 compose（生产实际形态）
纳入发布自检：

| 交付物 | 作用 |
|---|---|
| `compat.lock.json` + `scripts/compat-lock.mjs` | 把组合钉成可校验的锁（`--verify` / `--stamp`）**（既有文件，本次未重写）** |
| `scripts/clone-all.ps1` | 默认**按锁检出**两仓；in-clone lock 的父仓检到锁所在 tip，脚本仓 lock 才回退到 `lock.parent`；`-Latest` 显式放弃，`-Ref` 不变 |
| `scripts/compose-smoke.ps1` | **新**：`docker compose` 真起容器 → 带 token `/console` 200 → `restart` → 断言 `world_id` 与板计数不变 |
| `scripts/tests/compat-lock-unit.mjs` | **新**：用临时双仓钉死锁的"红得准"（不碰真仓库） |
| `scripts/tests/clone-all-lock-tip-unit.mjs` | **新**：临时双仓回归；in-clone lock 时父仓必须保留锁 tip、锁文件、detached HEAD |
| `scripts/release.ps1` | **新**：第 2 步「发布组合校验」+ 第 6 步「compose 运行时烟测」，并新增 `-SkipComposeSmoke` |

## 2. 当前锁对与 clone-all 父仓检出语义（2026-12-02）

当前 `compat.lock.json` 已由 `d9566af` 提交，`verifiedAt=2026-12-02T08:19:21Z`，锁记录：

```
父仓 lock.parent metadata : 6ff813dda98087f42d228789dae5384f800ea94e  (6ff813d)  fix(clone): preserve lock-bearing parent tip
mindcraft                : 034f79727ad5175dfc2526f1ad39714efaef63f2  (034f797)  refactor(w5): make dig policy an agent adapter
锁提交                   : d9566af  chore(compat): restamp W5.2a clone lock
```

`lock.parent` 是 stamp 时的父仓 HEAD，**不是**锁提交本身：提交锁会让父仓 tip 再前进一格。因此：

- clone 出来的父仓自带锁时，`clone-all.ps1` 在 checkout 前捕获该 clone 的当前 `HEAD`，父仓检到这个锁-bearing tip，确保 clone 后仍保留新锁。
- `lock.parent` 只作为 metadata/fallback；只有锁来自脚本所在仓库（clone 父仓本身没有锁）时，父仓才检到 `lock.parent`。
- 子仓仍严格检到 `lock.mindcraft`。
- clone-all 同时打印“父仓锁记录”和“父仓实际检出”；干净 clone 后 `compat-lock --verify` 必须 PASS。

> 2026-11-14 的旧锁对已作废；下面保留的 R7 现场输出是历史证据，不代表当前锁。

## 3. R7 改动清单（当时只动了这 5 个文件）

### 3.1 新增 `scripts/compose-smoke.ps1`（559 行）

`docker compose` 真起容器，验证「关键请求可用 + 重启后状态仍在」。**退出码即契约**：

| 退出码 | 含义 | 调用方必须怎么做 |
|---|---|---|
| `0` | 通过（容器起来、`/console` 200、restart 前后状态一致） | 继续 |
| `1` | 失败（前置齐全，但断言没过） | 拦住发布 |
| `2` | **未验证（SKIP）**：没有 docker / 缺 compose 文件 / preflight 不过 / 宿主 8080 被占 | 打成 `[WARN] 未验证`，**不得**当成通过 |

前置检查任一不满足 ⇒ 打印 `[SKIP] 未验证：<原因>` + 可照做的修法 + `exit 2`（专用码）。
8 步流程：① 前置检查 → ② `up -d --build`（独立 project 名 `mindcraft-smoke-<8位随机>` + 临时 `MINDSERVER_TOKEN`）
→ ③ `/console?token=` 必须 200、无 token 必须 **401**（证明门确实是开着的，不是"谁都能进"）
→ ④ 从**宿主机**读 `server/world/world-id.json` 与 `mindcraft/bots/_worlds/<id>/_board/board.sqlite` 指纹
→ ⑤ `compose restart` → ⑥ 再等 200 → ⑦ 断言 `world_id` 字节与板计数（`jobs/team/team_member/claims/shared`）**都没变**
→ ⑧ `finally` 里只 `down` 自己的 project（`--remove-orphans --rmi local`）。

要点与边界：
- 板计数用 `node:sqlite`（内置，**零依赖**）以 `readOnly` 打开，探测不会写库；Node 22 早期版本自动回退 `--experimental-sqlite`。
- 挂载是**真实**的 `server/world` 与 `mindcraft/bots`：脚本只读不写；`down` 不删它们（不是 volume，这正是要证明的持久化）。
- 宿主 8080 被正在跑的面板占住时**不做**自动杀进程/改端口（compose 里端口是写死的）⇒ SKIP 并让你先 `stop-panel.ps1`。
- 数据为空时（板库不存在）会打 `WARN`：此时只能断言"重启前也没有"，**不能**证明"写入留存"。

### 3.2 新增 `scripts/tests/compat-lock-unit.mjs`（256 行）

在系统临时目录 `git init` 两个小仓（父仓 + `mindcraft` 子仓）造**最小可 stamp** 的夹具，
全部通过 `node scripts/compat-lock.mjs --root <tmp>` 驱动，**真仓库 git 状态一次都不碰**：

| 用例 | 断言 |
|---|---|
| 0 | `--stamp` 能在夹具上写出锁（证明夹具可用，且"缺源码时锁写不出来"） |
| 1 | 锁与 HEAD 一致 ⇒ exit **0**（"通过"这条路真的通，不是恒红） |
| 2 | 父仓**已跟踪文件** dirty ⇒ exit **1**，输出点名"父仓工作树有未提交改动" |
| 2-复原 | 文件写回原字节 ⇒ 恢复 exit 0（证明红的原因是 dirty，不是别的） |
| 3 | 子仓 **HEAD 变了** ⇒ exit 1，输出点名「子仓 HEAD 与锁不一致」+ 给 `--stamp` 修法 |
| 4 | 锁文件缺失 ⇒ exit 1（"从没固定过"≠"可发布"） |

### 3.3 改 `scripts/clone-all.ps1`（ref 选择逻辑 + 文档/提示）

- 新增 `[switch]$Latest`。优先级：**`-Ref`（显式）> 发布组合锁（默认）> `-Latest`（显式放弃）> 各仓默认分支（无锁，仅告警）**。
- 未给 `-Ref` 且找到 `compat.lock.json` 时：按锁里两个 commit 分别 `git checkout --detach`；
  锁里的提交在 clone 里不存在时先 `fetch origin <sha>` 一次，仍失败则**整体失败**（给 fetch/推送/`-Latest` 三条修法），
  检出后立刻 `rev-parse HEAD` 读回校验，不一致即停 —— 绝不留下"半新半旧"。
- 锁来源优先级：刚 clone 出来的父仓 → 本脚本所在仓库（本机自测场景）；两者都没有只 `WARN`，**不硬失败**。
- `-Latest` 与"无锁"两种情况在输出里都**明说「未固定组合」**（步骤标题 + 收尾"本次固定方式"两处）。
- 只改 ref 选择逻辑：clone/校验既有分支、`-LocalSource`、`-Ref` 的原有行为**未改**。

### 3.4 改 `scripts/release.ps1`（两步新接线）

- 步骤总数 8 → 10（`$script:TotalSteps`，`Write-Step` 新增可选 `-No` 以便"该步必然占某个编号"：`-VerifyOnly` 仍占第 2 步、清理永远第 10 步）。新增两步：
  - **`[2/10]` 发布组合校验**：`node scripts/compat-lock.mjs --verify`，非 0 ⇒ `Stop-Release`，并说明"发布必须对应一次提交 / 什么时候该 `--stamp` / 为什么在 tip 上会红"。
  - **`[6/10]` compose 运行时烟测**（在 docker build **之前**）：调 `scripts/compose-smoke.ps1`；`0` 继续、**`2` 打印 `[WARN] 运行时验证被跳过（未验证≠通过）` 后继续**、其它非 0 ⇒ `Stop-Release`。
- 新增 `[switch]$SkipComposeSmoke`；开头的模式行如实显示三件事：模式 / 发布组合（校验 or 不校验）/ compose 烟测（启用、跳过、不执行）。
- **既有语义未破坏**：
  - `-SkipDocker` 仍然**完全不碰 docker/compose**：它把 compose 烟测一起跳过，并且是**明说**跳过（`[6/10] 跳过 compose 烟测 + docker build + 运行期断言`），不是静默少一步。
  - `-VerifyOnly` 仍然只校验产物/清单（第 2 步打印 `WARN` 跳过组合校验后继续），不 build、不同步、不碰 docker。

### 3.5 新增本文件 `docs/audit-r7/release-compat.md`

## 4. 验证矩阵（真跑，真实退出码）

| # | 命令 | 退出码 | 结论 |
|---|---|---|---|
| 1 | `node scripts/compat-lock.mjs --verify`（**真实工作树**） | **1** | 红，且红得对：本轮改动还没提交（见 §5） |
| 2 | `node scripts/tests/compat-lock-unit.mjs` | **0** | 7 项全 PASS |
| 3 | `node scripts/compose-gate.mjs` | **0** | compose 可解析，变量完整 |
| 4 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1` | **2** | `[SKIP] 未验证：docker 不可用`（本机无 docker） |
| 5 | `powershell ... -File scripts/release.ps1 -SkipDocker`（**真实工作树**） | **1** | 停在 `[2/10]`，组合校验按设计拦住 dirty 工作树 |
| 6 | 同上，但在**锁指向的干净检出**里跑 | **0** | 锁校验 PASS + 1~5 步全过 + `[6/10]` 明说跳过（§6） |
| 7 | `scripts/clone-all.ps1` 四条路径（本地 clone） | 0/0/0/0 | 锁模式 / `-Latest` / `-Ref` / 无锁告警（§6.2） |
| 8 | `compose-smoke.ps1` 用假 docker/假 curl 演练（本机替代不了真 docker） | 0 与 1 | 8 步流程跑通 + 失败即 exit 1（§6.3，**明确标注为演练**） |

### 4.1 第 1 条：真实工作树上的 `--verify` → exit 1

```
PASS  锁存在（schemaVersion=1，verifiedAt=2026-11-14T05:09:29Z）
PASS  父仓 HEAD 与锁一致：6785a4b（branch main）
FAIL  父仓工作树有未提交改动（发布必须对应提交，不是工作树）
      · 8 处改动：M scripts/clone-all.ps1 ;  M scripts/deny-rcon-25575-in.ps1 ;  M scripts/release.ps1 ;
        M scripts/start-panel.ps1 ;  M scripts/tests/ops-regression.mjs ;  M web/scripts/offline-audit-web-batch2.mjs ;
        M web/src/api/socket.ts ;  M web/src/views/SetupView.vue
      · 为什么必须拦：产物/镜像绑定的是**工作树当前字节**，别人拿锁里的提交复现不出同一份东西。
FAIL  2 项通过，发布组合未通过校验
```

**这不是 bug，是门禁的工作方式**：本轮 5 项修复全部还在工作树里（含本文件的 5 个文件）。
提交 + `--stamp` 之后按 §5 的节奏重跑即可转绿。

### 4.2 第 2 条：锁单测 → exit 0

```
PASS  夹具可用：--stamp 在临时双仓上写出了 compat.lock.json
PASS  用例 1：锁与 HEAD 一致 ⇒ exit 0
PASS  用例 2：父仓已跟踪文件 dirty ⇒ exit 1（输出说明"发布必须对应提交"）
PASS  用例 2 复原：文件写回原内容后 ⇒ exit 0（证明红的是 dirty，不是别的）
PASS  用例 3：子仓 HEAD 变了 ⇒ exit 1 且输出点名「子仓 HEAD 与锁不一致」
PASS  用例 3 附带：失败信息里给了可照做的下一步（--stamp）
PASS  用例 4：锁文件缺失 ⇒ exit 1（"从没固定过"不等于"可发布"）

PASS  7 项全部通过：锁的通过/拦下口径都可复现
```

### 4.3 第 4 条：compose 烟测在本机 → exit 2（未验证）

```
[1/8] 前置检查：compose 文件 / docker / preflight / 端口
  INFO  compose 文件存在：docker-compose.yml

[SKIP] 未验证：docker 不可用（`docker --version` 退出码 127）
        修法：装 Docker Desktop/Engine；docker 在 WSL 里时用 -DockerExe "wsl -e sudo docker" -ProbeExe "wsl -e curl"。
        提醒：SKIP **不是通过**。容器内 /console 与"重启后数据仍在"这两件事本次没有任何证据。
```

### 4.4 第 5 条：`release.ps1 -SkipDocker`（真实工作树）→ exit 1 于 `[2/10]`

```
  模式        : SkipDocker（不建镜像）
  发布组合    : 校验（node scripts/compat-lock.mjs --verify）
  compose烟测 : 不执行（本模式不碰 docker/compose）
[1/10] 环境前置：node / npm / 目录布局
[2/10] 发布组合校验：两仓 HEAD 必须与 compat.lock.json 一致（第七轮 #4）
  FAIL  发布组合校验未通过（node scripts/compat-lock.mjs --verify 退出码 1）
        修复：发布必须对应**一次提交**，而锁固定的正是"要发的那一对提交"。修复顺序：① 提交两仓改动；
        ② node scripts/compat-lock.mjs --stamp（锁记录当次 HEAD）；③ 提交 compat.lock.json；
        ④ 从锁指向的检出发布（scripts/clone-all.ps1 会自动按锁检出；手工则 git checkout <锁里的 commit>）。
        注意：在带锁提交的 tip 上直接 --verify 会红 —— 锁记录的是"要发的提交"，不是 tip，这是刻意的。
```

## 5. 锁的生命周期（实测发现的硬约束，必须知道）

`compat.lock.json` 记录的是**两仓当次 HEAD**。由此得到一条不能忽略的操作规则：

> **锁固定的是"要发布的那一对提交"，不是"仓库 tip"。**

实测（在一次性检出 `tmp/r7-clone-lock` 里做，真仓库未被写入；该目录跑完已删）：

| 状态 | `--verify` | 原因 |
|---|---|---|
| 干净检出 + 锁 `--stamp` 于当前 HEAD（锁为未跟踪文件） | **0** | HEAD 与锁一致、工作树干净、协议快照可复核 |
| `--stamp` 之后又改了工作树（哪怕只改锁自己） | **1** | `父仓工作树有未提交改动` |
| 把锁**提交**进去（HEAD 前进一格） | **1** | `父仓 HEAD 与锁不一致：期望 61c6346，实际 726acf7` |

所以发布节奏是：

```
① 提交两仓改动                    git -C . commit … ; git -C mindcraft commit …
② 在仓库根打锁                    node scripts/compat-lock.mjs --stamp
③ 提交锁                          git add compat.lock.json && git commit
④ 从锁指向的检出发布              scripts/clone-all.ps1（自动按锁 --detach 检出）或 git checkout <锁里的 commit>
   然后                              node scripts/compat-lock.mjs --verify   → 0
```

**为什么要在"检出"上发布而不是在 tip 上**：锁记录的是那次 stamp 时的 HEAD，提交锁本身会让 tip 前进一格，
于是 tip 上的 `--verify` 必然红（上面第三行）。这不是缺陷，而正是"发布必须对应一个具体提交、不能对应
工作树"的同一枚硬币的另一面 —— `clone-all.ps1` 默认按锁检出，就是为这条节奏服务的。

> 留给 captain 的一个可选收拾（**本次未改**，因为超出本任务范围且会动别人刚交付的脚本）：
> 让 `compat-lock.mjs --verify` 接受"锁记录的提交是 HEAD 的祖先、且此后 `web/src` + `mindcraft/src`
> 与快照一致"时也通过；或把 `compat.lock.json` 长期保持未跟踪（但那样干净 clone 里就没有锁，
> 门禁会以 `找不到锁文件` 拦住发布 —— 更差）。目前按"从锁的检出发布"执行即可。

## 6. 补充证据（干净检出 / 演练）

### 6.1 `release.ps1 -SkipDocker` 在**锁指向的干净检出**上 → exit 0（第 6 条）

环境：`scripts/clone-all.ps1 -LocalSource -Dest tmp/r7-clone-lock` 克隆出来的检出（父仓 6785a4b + 子仓 1cd4b3b），
锁在同一 HEAD 上 `--stamp`，工作树干净；随后把本轮改过的 3 个脚本（release/clone-all/compose-smoke）拷入该检出并提交，
使其成为"提交后 + 锁已固定"的状态。真实输出：

```
[1/10] 环境前置：node / npm / 目录布局
  PASS  web/ 与 mindcraft/ 均存在
  PASS  node v24.16.0 / npm 11.13.0
  PASS  docker-compose.yml 可解析，environment 单一且预期变量完整（P1-3）
[2/10] 发布组合校验：两仓 HEAD 必须与 compat.lock.json 一致（第七轮 #4）
  | PASS  锁存在（schemaVersion=1，verifiedAt=2026-11-14T06:38:59Z）
  | PASS  父仓 HEAD 与锁一致：6221bcd（branch HEAD）
  | PASS  父仓工作树干净
  | PASS  子仓 HEAD 与锁一致：1cd4b3b（branch HEAD）
  | PASS  子仓工作树干净
  | PASS  发布组合已固定并一致：parent 6221bcd + mindcraft 1cd4b3b
  PASS  发布组合校验通过：两仓 HEAD 与锁一致，协议快照可复核
[3/10] 构建前端：web/ → web/dist
  PASS  web/dist 构建完成                       ← 真跑了 npm run build
[4/10] 同步产物：web/dist → mindcraft/web-dist（只拷产物；清单由本脚本写）
  PASS  web-dist 已同步
[5/10] 产物校验：清单自洽 + index.html 引用 + 源码 hash 绑定
  PASS  web-dist 结构完整（index.html + MANIFEST.json）
  PASS  清单已写入源码/产物指纹与生成时间，并复核通过
[6/10] 跳过 compose 烟测 + docker build + 运行期断言（-SkipDocker）
产物已刷新并校验通过。本模式不碰 docker/compose，「容器内 /console」与「重启后数据仍在」均未验证。
```

`exit 0` —— 证明锁校验通过时 1~5 步确实跑到、且 `-SkipDocker` 完全不碰 docker/compose。

### 6.2 `clone-all.ps1` 四条路径（都是本地 clone，没有访问任何远端）

| 路径 | 退出码 | 关键输出 |
|---|---|---|
| 默认（按锁） | 0 | `锁来源：E:\我的世界ai\compat.lock.json` / `[父仓] 已按锁检出 6785a4b（detached HEAD）` / `[子仓] 已按锁检出 1cd4b3b` / `本次固定方式：compat.lock.json（父仓 6785a4b + 子仓 1cd4b3b）` |
| `-Latest` | 0 | `[6] 忽略发布组合锁（-Latest）：两仓各用默认分支` / `WARN ★ 本次**未固定组合**…` / `WARN 本次固定方式：**无（-Latest：未固定组合）**` |
| `-Ref main` | 0 | `目标 ref：main（显式 -Ref，优先于发布组合锁）` / `[父仓] 已检出 main` / `[子仓] 已检出 main` / `本次固定方式：-Ref main`（两仓仍在 `main` 分支上，与旧行为一致） |
| 无锁（脚本放在非仓库目录 + 显式 `-ParentUrl`） | 0 | `[6] 未找到发布组合锁：两仓各用默认分支（仅告警，不硬失败）` + 两次 `WARN`（明说未固定） |

### 6.3 `compose-smoke.ps1` 的流程演练（**不是 docker 验证**）

本机没有 docker，为了不把"逻辑没跑过"当成交付，用两个临时 stub（`node` 写的假 docker / 假 curl，放在系统临时目录，
跑完即删）替代 `-DockerExe` / `-ProbeExe`，把 **控制流** 走了一遍：

- 假 docker 只回显参数并 `exit 0`；假 curl 实现 `-o /dev/null -w %{http_code} <url>` 契约：带 `token=` 回 200、否则 401。
- 通过路径 ⇒ **exit 0**，8 步全绿（含真实读取宿主 `server/world/world-id.json` 与
  `mindcraft/bots/_worlds/w-20261113-96c12b98/_board/board.sqlite` 的真实指纹 `jobs=15 team=0 team_member=0 claims=0 shared=26`，
  restart 前后一致）。
- 失败路径（探针恒 500）⇒ **exit 1**，在第 3 步打印 `FAIL  /console 在 N 秒内没有返回 200` + 修法，并且 `finally` 仍然只拆自己的 project。

**这条演练证明的**：退出码口径（0/1/2 严格分离）、8 步流程、状态读取、失败即拦住且仍清理。
**这条演练证明不了的**：真容器能不能起来、挂载是不是真的持久化、`restart` 后数据是否真在 —— 那需要一台有 docker 的机器（§7）。

## 7. 未验证边界（本机做不到的事，逐条列清）

1. **compose 真机验证全缺**：本机 `docker: command not found` ⇒ `scripts/compose-smoke.ps1` 只能以 `exit 2`（未验证）交付。
   「容器内 `/console` 200」「`restart` 后 `world_id` 与任务板数据仍在」**没有任何运行时证据**。
2. **`release.ps1` 第 7~10 步未跑**：`docker build` / `docker run` / `/console`+asset 双 200 / 镜像内产物断言 / 清理 —— 全部依赖 docker。
3. **"挂载真的生效"没有被证明**：烟测从宿主机读 sidecar/板库，逻辑上能证明"宿主可见 = 挂载存在"，
   但本机从没真起过容器，所以这条设计**只是被审阅过，没有被执行过**。
4. **板计数在空板时不能证明"写入留存"**：板库不存在时脚本只打 `WARN` 并断言"重启前也没有"。
   要覆盖写入留存，需先在面板里建一条任务（或用 `e2e.ps1` 造数据）再跑烟测。
5. **§6.3 的演练不等于 docker 验证**：stub 让 `up/restart/down` 变成 no-op，**容器与网络一个都没建**。
6. **`release.ps1 -SkipDocker` 在真实工作树上是红的（exit 1）**：本轮改动未提交所致（§4.1）。§6.1 的绿灯是在
   一次性干净检出里取得的，**不等于**"真仓库现在能发布"。
7. **`-DockerExe 'wsl -e sudo docker'` 这条 WSL 路径未验证**：代码沿用 `release.ps1` 的口径并做了 `/mnt/<drive>/…`
   路径翻转，但本机既无 docker 也无 WSL docker 可比对。
8. **镜像分发/多机部署不在射程内**：烟测只覆盖"本机 compose 起得来 + 本机挂载持久化"。
9. **（R7 历史边界）`compose.lock` 与当时改动的关系**：R7 现场锁曾指向提交前的一对 commit；该状态已由 2026-12-02 的
   W5.2a clone-lock 修复和重 stamp 取代，当前状态以 §2 为准。

## 8. 验收人照抄的命令

```powershell
# 本机（无 docker）：前四条必须分别是 0 / 0 / 0 / 2
node scripts/tests/compat-lock-unit.mjs          # → 0（11 项 PASS）
node scripts/tests/clone-all-lock-tip-unit.mjs   # → 0（6/6 PASS）
node scripts/compose-gate.mjs                    # → 0
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1   # → 2（SKIP 未验证）

# 组合锁：提交前必然是 1（dirty 工作树），提交 + stamp 后按 §5 节奏再跑
node scripts/compat-lock.mjs --verify

# 真实 clean-clone（必须保留新版 compat.lock.json，并在 clone 内 verify PASS）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/clone-all.ps1 -LocalSource -Dest data/tmp/clone-lock-w5-2a
Push-Location data/tmp/clone-lock-w5-2a; node scripts/compat-lock.mjs --verify; Pop-Location

# 干净检出上的发布自检（不碰 docker）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -SkipDocker

# 有 docker 的机器上：真验证 compose 与镜像（本机做不到的两件事）
$env:MINDSERVER_TOKEN = -join ((1..24) | ForEach-Object { '{0:x2}' -f (Get-Random -Max 256) })
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1      # → 0 才算通过；2 仍是未验证
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1           # 全链路 10 步
```

## 9. 明确没做

- R7 当时没重写 `scripts/compat-lock.mjs` 与 `compat.lock.json`；后续 W5.2a 已在 2026-12-02 重 stamp，当前状态见 §2。
- 没动 `scripts/start-panel.ps1`、`scripts/deny-rcon-25575-in.ps1`、`scripts/lib/**`、`web/**`、`mindcraft/**`。
- 没做任何 `git add/commit/checkout/stash` 于真实两仓；唯一一次写 git 历史发生在一次性检出 `tmp/r7-clone-lock` 里（跑完已删除）。
- 没在本机伪造 docker 成功（§6.3 明确标注为 stub 演练，退出码只用于证明控制流）。
