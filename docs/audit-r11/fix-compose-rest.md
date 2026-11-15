# 容器与烟测其余修复：OPS-02 / OPS-03 / OPS-04 / OPS-13 / OPS-20

- **任务**：`t11`（依赖 `t5` 已完成的 OPS-01 烟测隔离）
- **改动文件**
  - `mindcraft/docker-compose.yml`（OPS-02 / OPS-03 / OPS-04 + OPS-20 注释）
  - `mindcraft/Dockerfile`（仅注释：把 uid 1000 这个契约写在 `USER node` 旁边）
  - `scripts/compose-smoke.ps1`（OPS-13：不再往磁盘写可执行 `.mjs`）
  - `scripts/docker-preflight.ps1`（OPS-20：可写性探测 + Linux 属主 uid 比对）
- **产出**：本文件
- **未执行**：**没有起任何容器**（任务禁止）。验证手段是 `docker compose config` 静态解析、
  registry API 查镜像元数据、`node -e` 真跑板计数助手（对**副本**库）、`pwsh` 语法解析、
  以及仓库自带的 `scripts/compose-gate.mjs`。

---

## 0. 一览

| 项 | 原问题 | 现在 |
| --- | --- | --- |
| **OPS-02** | `viaproxy` 用 `:latest`，两台机器/两个时间点拉到不同镜像 | 按 **digest** 钉死 multi-arch image index（上游**没有**版本 tag，见 §1） |
| **OPS-03** | viaproxy 以 **root** 跑、根文件系统可写、全 capabilities、无资源上限 | 非 root + 只读根 + 仅 `/app/run` 可写 + `cap_drop: ALL` + `no-new-privileges` + `mem_limit`/`cpus` |
| **OPS-04** | 两个服务都没有 `restart:` 与日志上限 | 两服务均 `restart: unless-stopped` + `json-file` 10m×3 |
| **OPS-13** | 烟测把可执行 `.mjs` 写进 `%TEMP%` 再 `node` 执行 | `node --input-type=module -e <源>`，**完全不落盘**；并清理历史遗留 |
| **OPS-20** | 容器以 uid 1000 写宿主 bind mount，Linux 宿主写不进去，且预检只查"存在" | preflight 增加建/删探测文件 + Linux 属主 uid 比对；compose/Dockerfile 写明 `user:` 覆盖是 Linux 部署必要步骤 |

---

## 1. OPS-02：viaproxy 镜像钉死

### 1.1 为什么不是"钉到 2.2.x"（审计建议在本仓不可执行）

审计建议写 `ghcr.io/viaversion/viaproxy:2.2.x`。实测该仓库**没有版本 tag**：

```
GET https://ghcr.io/v2/viaversion/viaproxy/tags/list   （2026-11-15）
{"name":"viaversion/viaproxy","tags":["latest","main"]}
```

只有两个 tag：一个滚动 tag（ghcr 默认 tag）与 `main`。两者都是**浮动**的，钉它们等于没钉。

### 1.2 实际做法：钉 image index digest

`image: ghcr.io/viaversion/viaproxy@sha256:d13530d2…c4b30c87` —— 钉的是 **multi-arch image
index**（docker 会按平台再从 index 里取 amd64/arm64 的具体 manifest）：

| 对象 | digest |
| --- | --- |
| index（compose 里钉的就是它） | `sha256:d13530d27b1556fcbef4085fc90fb3295a32afa2a19251804982a084c4b30c87` |
| amd64 manifest | `sha256:1b522d70885d2a0a44f54402c8fcd28e26d375239113269b31e333a72d7fde20` |
| arm64 manifest | `sha256:70b0a8d061dd008519be5970589e4868e1836c3b2dd5ca0e8a01f113fd5302c8` |

同一位 digest 的镜像 label 里带着来源信息（可作为"这到底是哪版"的答案）：

```
org.opencontainers.image.version  = latest          ← 上游自己也只打这个
org.opencontainers.image.revision = 844f2899647f2970f3ede747d7f5dcedc4ea192b
org.opencontainers.image.created  = 2026-11-11T20:18:37Z
JAVA_VERSION                      = jdk-25.0.5+8
```

**为什么不用「`latest@sha256:…`」双写**：那会把可漂移的 tag 字面留在 `compose config` 的输出里，
而这条修复的验收断言就是"配置输出里不得出现浮动 tag"。只写 digest 时 tag 一个都不出现。

### 1.3 升级流程（写在 compose 注释里）

改 `image:` 那一行的 digest + 同步注释里的三行 digest。取新 digest 的命令：

```
$TAG = <上游滚动 tag>       # 名字看 ghcr 包页面；注释里刻意不写那个字面，保持 grep 干净
docker pull ghcr.io/viaversion/viaproxy:$TAG
docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/viaversion/viaproxy:$TAG
```

失败模式是好的那种：若上游把该 manifest 从 registry 摘掉，`pull` **明确失败** ——
宁可起不来，也不要在两台机器上悄悄跑不同版本。

---

## 2. OPS-03：viaproxy 最小权限

### 2.1 修前是什么样（不是推测，读的是镜像 config）

```
GET /v2/viaversion/viaproxy/blobs/sha256:3c680b9b…  （该 digest 对应的 image config）
config.User        = ""                       ← 空 = **root**
config.WorkingDir  = "/app/run"               ← 唯一需要写的目录（正好是 bind mount）
config.Entrypoint  = ["java","-jar","/app/ViaProxy.jar","config","viaproxy.yml"]
config.Env         = [PATH=…, JAVA_HOME=…, LANG=en_US.UTF-8, JAVA_VERSION=jdk-25.0.5+8]
```

也就是说：一个**解析陌生服务器握手与数据包**的代理，修前以 root 运行、根文件系统可写、
拥有全部 capabilities、无内存/CPU 上限，还只在 `--profile viaproxy` 时才被想起。

### 2.2 现在的约束（逐条给理由）

```yaml
user: "1000:1000"          # ① 非 root；用数值 uid，不依赖镜像内是否有该用户名
read_only: true            # ② 根文件系统只读：改不了 /app/ViaProxy.jar，也塞不进持久后门
tmpfs:
  - /tmp:mode=1777,size=64m  # ③ JVM 必须能写 java.io.tmpdir；只读根上必须显式给
cap_drop:
  - ALL                    # ④ Java 代理不需要任何 capability（容器内监听 25568，无需 CAP_NET_BIND_SERVICE）
security_opt:
  - no-new-privileges:true  # ⑤ 即使被塞入 setuid 二进制也提不了权
mem_limit: 768m            # ⑥ 可选代理不该能吃掉宿主全部资源
cpus: 1.0
environment: { HOME: /app/run, JAVA_TOOL_OPTIONS: "-XX:MaxRAMPercentage=70" }   # ⑦
volumes:
  - ./services/viaproxy:/app/run    # 唯一可写目录（WorkingDir 就在这里）
```

⑦ 的理由：uid 1000 在镜像里没有 passwd 条目，JVM/日志想写 `$HOME`；只读根上那必然 EROFS。
把它指到唯一可写挂载点上。`MaxRAMPercentage` 是因为 **JVM 看不到 `mem_limit`**，默认按宿主总内存
算堆，容器一被限内存就先 OOM —— 用这个参数把堆压到上限的 70%。

> **`environment:` 为什么用流式映射**（`{ HOME: …, JAVA_TOOL_OPTIONS: … }`）：
> `scripts/compose-gate.mjs` 的"environment 只许出现一次"是**按文件**数的（正则
> `/^\s{4}environment:\s*$/`），块映射会让 viaproxy 的 environment 也被数进去 ⇒ 门禁假红。
> 流式映射语义完全相同，且不命中那条正则。**根因在门禁：它应该按 service 数**（见 §6 后续项）。

### 2.3 ⚠️ 未做运行时验证（诚实交代）

任务禁止起容器，所以 `read_only: true` + 非 root + JDK 25 这套组合**没有 `docker run` 过的证据**。
静态部分（compose 解析、字段落位）已验证；运行期风险与应对：

- 该镜像的 entrypoint 是 `/__cacert_entrypoint.sh`（eclipse-temurin 的包装脚本），非 root 时它会
  跳过 chown 分支并 `exec "$@"` —— 常规情况下不会因只读根失败；但**没有实测**。
- ViaProxy 若要写 `$HOME` 以外的系统路径（例如装插件到 `/app`），只读根会挡下来 —— 那种情况
  只能放开对应的可写卷，**不要**退回 `read_only: false`。
- 该服务在 `--profile viaproxy` 后面：默认 `docker compose up` 不涉及它，所以即使有运行期问题，
  也不会影响主服务的发布路径。
- 验证清单（能起容器时按这个顺序）：`docker compose --profile viaproxy up -d` →
  `docker compose exec viaproxy id`（应非 0）→
  `docker inspect --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}}' <容器>`（应 `1000:1000 true`）→
  `docker compose exec viaproxy sh -c 'touch /app/run/.wtest && rm /app/run/.wtest'`。

---

## 3. OPS-04：restart 与日志上限（两个服务都有）

```yaml
restart: unless-stopped
logging:
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"
```

- **为什么 `unless-stopped` 而不是 `always`**：`always` 会让 `docker compose stop` 之后又自己爬起来，
  运维会以为 stop 没生效；`unless-stopped` 才是"崩溃自愈、但尊重人工停止"。
- **为什么日志上限是安全修复而不只是整洁**：`json-file` 默认**无上限**，mindserver 输出很啰嗦。
  宿主磁盘写满时，最先受害的是同盘上的备份写入、SQLite（任务板）与 Minecraft 区块写入 ——
  一次"日志涨满"可以升级成"存档事故"。10m×3 = 单容器最多 30MB。
- 解析结果里**两个服务各有一份**（`compose config` 输出里 `restart`/`max-size`/`max-file` 各出现 2 次）。

---

## 4. OPS-13：板计数助手不再落盘

### 4.1 修法

修前：`$script:BoardHelper = Join-Path %TEMP% 'mc-board-count-<guid>.mjs'` → `Set-Content` → `node <该文件>`。
现在：源码留在内存（`$script:BoardHelperSrc`），调用
`node --input-type=module -e <源> <db>`（与 `Dockerfile:109` 校验 web-dist 的手法一致）。

风险面因此**整类消失**：没有文件 ⇒ 没有"写了一半被执行"（截断脚本会给出误导性烟测失败）、
没有"进程被强杀后 finally 没跑、残留在 `%TEMP%`"。另外顺手加了一段**历史遗留清理**：
启动时删掉 `%TEMP%` 下旧版本留下的 `mc-board-count-*.mjs`（前缀是本脚本专用，失败即跳过）。

### 4.2 参数位置（容易踩错的一点）

`node -e <code> <arg>` 模式下 `process.argv` **没有脚本路径**：`argv = [node, <arg>]` ⇒ db 路径是
`argv[1]`。助手写成 `argv[2] || argv[1]`，同时兼容老的"当文件执行"调用。

### 4.3 ★ 实测踩到的真坑：PowerShell 5.1 会把带双引号的多行参数**切断**

第一次实现后，`node` 退出码 0、**输出为空**，看起来像"板计数取不到"。实测定位（`node -e` 的
探针会打印 `process.argv`）：

```
ARGC=4
[0] len=384  head="// compose smoke probe: open the task bo"  tail="mpatible with the old run"
[1] len=2    head="as"
[2] len=1    head="a"
[3] len=801  head="file invocation.\r\nconst dbPath = process"
```

源码里有一句注释 `"run as a file"` —— **Windows PowerShell 5.1 把多行字符串作为原生命令参数传递时，
会在内嵌的 `"` 处把参数切成多段**，node 只拿到前 384 字符。同类已知问题还有：非 ASCII 参数会被
按系统 ANSI 代码页转坏。

因此这段助手源码有两条**硬约束**（已写进脚本注释）：**不许出现双引号**、**纯 ASCII**。
并且加了**启动期自检**（fail-closed，在起容器之前）：

```powershell
if ($script:BoardHelperSrc -match '"')            { Stop-Smoke '…出现双引号（OPS-13 约束）…' … }
if ($script:BoardHelperSrc -match '[^\x00-\x7F]') { Stop-Smoke '…有非 ASCII 字符（OPS-13 约束）…' … }
```

### 4.4 验证（真跑，对**副本**库，不碰生产板）

把生产板库 `bots/_worlds/w-20261113-96c12b98/_board/board.sqlite` **复制**到 `%TEMP%` 后只读打开：

| 用例 | 结果 |
| --- | --- |
| 正常路径（`%TEMP%` 下副本） | `exit=0`，输出 `jobs=0 team=n/a team_member=n/a claims=0 shared=0` |
| 带空格的路径（`board test copy.sqlite`） | `exit=0`，同上（参数没被空格切断） |
| 库文件不存在 | `exit=1` + node 报错（`DatabaseSync` 打开失败）⇒ `Get-BoardState` 会判 Error，不静默给假指纹 |
| 参数完整性 | `ARGC=1`、`len=1191`（修前是 `ARGC=4`/`len=384`） |
| `%TEMP%` 残留 | 跑前 0、跑后 0（`mc-board-count-*.mjs` 不再产生） |
| 自检正则 | 真实源码 `has-double-quote=False has-non-ascii=False`；注入 `"`/中文后均变 True（会 Stop-Smoke） |

修前后**结论一致**（同一份库、同一个指纹），符合审计的验证方式要求。

---

## 5. OPS-20：可写性探测

### 5.1 修了什么

`scripts/docker-preflight.ps1` 原来只 `Test-Path`（存在 ≠ 能写）。新增：

1. **建/删探测**：对 4 个 rw bind mount 目录（`../server/world`、`bots`、`profiles`、
   `services/viaproxy`）各建一个 `.mc-write-probe-<8位>`、写 1 字节、再删掉。
   失败 ⇒ **`bad++`（预检退出码 1）**，并打印底层报错 + 两条修法（`chown -R 1000:1000`，
   或用 compose 的 `user:` 覆盖），还明确劝阻"设成 777"这种绕过。
2. **属主 uid 比对**（仅 PowerShell Core + Linux + 有 `stat` 时）：目录属主既不是 `0` 也不是
   `1000` 就 WARN —— 因为探测是用**当前用户**跑的，它证明"目录可写"，但**不能**证明"容器内
   uid 1000 可写"，在 Linux 上这两者可能不同。这条 WARN 正是补那个缺口。
3. 非 Linux 平台打印 `note`：Docker Desktop 上 bind mount 属主被映射，容器内 uid 1000 通常能写，
   无需 chown；原生 Linux 请用 PowerShell Core 跑，才会触发 uid 比对。

### 5.2 文档落地（"user 覆盖是 Linux 部署必要步骤"）

写在三处，互相指向，避免"只有一处、下次改文件就丢"：

- `mindcraft/docker-compose.yml` 的 volumes 下方 **OPS-20 注释块**：讲清症状（与"挂载丢了"一模一样）、
  两条修法（优先 `chown -R 1000:1000`；谨慎用 `user: "${HOST_UID:-1000}:${HOST_GID:-1000}"`），
  并说明**为什么默认不写死 `user:`**：镜像里 `/app` 已 chown 给 node(1000)，若 HOST_UID≠1000，
  容器内 `/app` 下**非挂载**目录会不可写。文件里保留了那行 `user:` 的注释形态，需要时取消注释即可。
- `mindcraft/Dockerfile` 的 `USER node` 上方：**这是 uid 1000 的来源**（契约写在使用处）。
- 本文件 §5。

### 5.3 验证

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/docker-preflight.ps1
  ok    ../server/world（可写：已建/删探测文件；存档目录：world-id.json sidecar 与区块数据）
  ok    bots（可写：…board.sqlite）
  ok    profiles（可写：…）
  ok    services/viaproxy（可写：…）
  note  上面是"用当前用户"做的可写探测；Docker Desktop…无需 chown。
  … 结果：前置齐全，可以 docker compose up。      exit=0
```

- 失败分支单独验过：对 `C:\Windows\System32\config` 调 `Test-DirWritable` ⇒ 返回 **False**，
  并打印 `Access to the path … is denied`；且**没有**留下探测文件。
- 正常跑完也没有残留：`find … -name '.mc-write-probe-*'` 空。

---

## 6. 验证汇总（命令 + 结果）

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| compose 静态解析（含 viaproxy profile） | `docker compose --profile viaproxy -f mindcraft/docker-compose.yml config` | **exit 0**；viaproxy 段解析出 `image: …@sha256:d135…`、`user: 1000:1000`、`read_only: true`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`mem_limit: 805306368`（=768m）、`cpus: 1`、`tmpfs: /tmp:mode=1777,size=64m` |
| compose 静态解析（烟测组合） | `docker compose -f docker-compose.yml -f docker-compose.smoke.yml config` | **exit 0**；OPS-01 的隔离仍成立（`/app/world`、`/app/bots` 源仍是 `mindcraft/tmp/smoke-<id>/*`），且新增的 `restart`/`logging` 在位 |
| 浮动 tag 消失（文件） | `grep -n 'latest' mindcraft/docker-compose.yml` | **无匹配（exit 1）** |
| 浮动 tag 消失（解析输出） | `docker compose … config \| grep -c latest` | **0** |
| restart / 日志上限在位 | `grep -c 'restart: unless-stopped' / 'max-size' / 'max-file'` | **3 / 2 / 2**（mindcraft + viaproxy，第三处是注释） |
| 仓库自带门禁 | `node scripts/compose-gate.mjs` | **PASS**（environment 单一且 4 个变量完整） |
| 两个 ps1 语法 | `[Parser]::ParseFile` | **PARSE OK**（×2），且均为 UTF-8 **BOM** + CRLF |
| OPS-13 真跑 | 见 §4.4 | 全部符合预期 |

> **编码纪律**：`scripts/compose-smoke.ps1` 与 `scripts/docker-preflight.ps1` 原本都带 UTF-8 BOM。
> 编辑工具会剥掉它，而 Windows PowerShell 5.1 在没有 BOM 时按 ANSI 解码中文 ⇒ **直接语法错误**
> （会看到 `Unexpected token 'SKIP]'` 这类莫名其妙的一串）。本次两个文件都已确认恢复为
> `ef bb bf` + CRLF；后续任何人改这两个文件都必须保持 BOM。

---

## 7. 给下游 / 后续项

1. **`scripts/compose-gate.mjs` 的 environment 断言应按 service 计数**（现在按文件数 ⇒ 任何第二个
   带 `environment:` 的服务都会让门禁假红）。本次用流式映射绕开了，但根因还在；那条脚本不在
   `t11` 的写域，故未改。
   → **已由 `t15` 修掉**：门禁改成按 service 分段统计、流式映射 workaround 已回收。详见本文末尾
   「门禁冲突处置」。
2. **viaproxy 的三处运行期假设未实测**（非 root + 只读根 + JDK 25；见 §2.3），能起容器时按那份
   清单验一遍。它挂在 `--profile viaproxy` 后面，不影响主服务发布路径。
3. **OPS-20 的 `user:` 覆盖仍默认注释**：只有 Linux 宿主且目录属主无法 chown 时才需要打开；
   打开时必须确认容器内 `/app` 下非挂载目录是否需要写。
4. `mem_limit: 768m` / `cpus: 1.0` 是保守默认值，实际负载大时按需上调（数值写在注释里）。
5. **OPS-01 的联动**：`docker-compose.smoke.yml` 只覆盖两个 mount target；若将来改 `/app/world`
   或 `/app/bots` 的 target 名，烟测的挂载门禁会以"出现 0 次"失败（有意 fail-closed），需同步改
   `docker-compose.smoke.yml` 与 `scripts/compose-smoke.ps1` 里的 target 常量。

---

# 附：门禁冲突处置（t15，2026-11-15）

`t11` 落地后，`acl-ops` 跑 `ops-regression` 得到 **189 passed / 1 failed**，唯一红的是 P1-3：

```
FAIL P1-3 同级 environment 只出现一次（原缺陷是 2 次） → 2 次
```

## 1. 根因：门禁口径过严（实现与自己的注释矛盾），不是 compose 写错

`scripts/compose-gate.mjs` 修前是：

```js
// :173 同一 service 下 environment 只许出现一次（重复键本身已在上面判死，这里是可读的第二道）
// :174
const envLines = src.split(/\r?\n/).filter((l) => /^\s{4}environment:\s*$/.test(l)).length
if (envLines !== 1) bad(`services.mindcraft 的 environment 出现了 ${envLines} 次（必须是 1 次）`)
```

`:173` 的注释说"同一 service 下"，`:174-175` 的实现却是**对整份文件**数缩进 4 的 `environment:` 行、
要求**恰好 1 次**。两处互相矛盾，后果有两层：

- **假红**：`t11` 的 OPS-03 给 viaproxy 加了它自己的 `environment:`（`HOME` / `JAVA_TOOL_OPTIONS`）。
  compose 的 environment 本来就是**每个 service 一份**，跨服务各有一份完全合法 —— 但按文件数
  就变成"2 次 ⇒ 红"。这正是本次那 1 failed。
- **这条规则其实从没起过它自称的作用**：同一个 service 内出现两个 `environment:` 早在更上面就被
  解析器的**重复键判死**（`重复键：environment（第 N 行与第 M 行同级重复）`）。所以它既没抓到
  独有缺陷，又误伤了合法写法。

`scripts/tests/ops-regression.mjs` 的 P1-3 段有同样的口径问题（`(composeSrc.match(/^\s{4}environment:/gm) || []).length === 1`），
还有一条"旧缺陷形态"正则 `/^ {4}environment:\n(?: {6}.*\n)*? {4}environment:/m`，同样是全文件扫。

## 2. 处置：选 A —— 改成**按 service 分段**统计（两侧都改）

选 A 而不是 B（`env_file:` 绕开）的理由：

1. **缺陷是门禁口径，不是 compose**。用 `env_file:` 迁就一条错规则，等于把"合法 YAML"改写成
   "顺着 bug 的形状"，下一个加 environment 的人还会踩同一个坑。
2. **B 会引入新的出错面**：`env_file` 多一个文件（缺文件、编码、相对路径、谁负责创建），
   而收益只是"绕开一条假红"。
3. A 保留了原意（同一 service 内重复 ⇒ 静默丢键 ⇒ 必须红），同时不再误伤不同服务 —— 双向都更好。

### 2.1 `scripts/compose-gate.mjs`

- 新增 `splitServiceBlocks(lines)`：从 `services:` 起，按缩进切块（服务头 `indent === 2`，
  其键值 `indent >= 4`，遇到 `indent === 0` 的顶层键即结束）。它复用文件里已有的 `scan(src)`
  （返回 `{indent, text}`，注释已被剥掉），不引入第二套 YAML 理解。
- 断言改成：**每个 service 块内**独立行 `environment:`（块映射 `environment:` 与流式
  `environment: {…}` 都算）各自 **≤ 1**；违规点名到具体服务
  （`services.viaproxy 的 environment 出现了 2 次…`）。
- 与上面 `svc.get('environment') instanceof Map` 那段是**同一套判据的两个视角**：解析结果看
  "是不是映射"（并校验 mindcraft 的 4 个必需变量），文本看"出现了几处"（为了可读的报错）。
  mindcraft"必须恰好 1 个"仍由 Map 判据保证（缺失即不是 Map ⇒ 红）。
- PASS 文案同步（旧文案"environment 单一"容易被读成"全文件只有一份"）：
  `PASS  compose 可解析，每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（…）`

### 2.2 `scripts/tests/ops-regression.mjs`（P1-3 段与其夹具）

- 文件侧断言改为按 service 块统计（测试里自带 10 行 `serviceBlocks()`，不 import 门禁实现，
  避免"用被测代码证明被测代码"）：mindcraft 恰好 1、任何服务 ≤ 1、"旧缺陷形态"限定在
  **同一个 service 块内**判定。
- 新增 4 条夹具/断言（含任务要求的两条变异测试，缺一不可）：
  1. **两个服务各一份 environment ⇒ 必须 PASS** —— 修前会假红的正是这一形态（证明不再假红）；
  2. **第二个服务内重复 environment ⇒ 必须红**，且报错点名 `services.viaproxy`
     （证明按 service 统计后规则没被架空、也没被收成"永不报错"）；
  3. 原有"同一 service 内重复 ⇒ 红 + 原因是重复键"夹具保留不动（第三条独立证据）；
  4. PASS 文案含"每个 service 的 environment 至多一处"（防止文案与口径再次漂移）。
- `P1-3 compose 门禁脚本存在` 这条原有断言保留。

### 2.3 顺带回收：compose 里的流式映射 workaround

`t11` 当时为了绕开这条假红，把 viaproxy 的 environment 写成了流式映射
（`environment: { HOME: …, JAVA_TOOL_OPTIONS: … }`）并在注释里说明。门禁修好后它已无必要，
**改回普通块映射**（与文件其他部分一致、可读性更好），注释同步改为解释"这才是合法写法，假红已修"。
改回后 `docker compose --profile viaproxy config` 仍 exit 0，两服务的 environment 都正常解析。

## 3. 验证（全量，不是单条）

```
$ node scripts/tests/ops-regression.mjs        # 全量
ALL PASS: 195 passed, 0 failed                 (修前 189 passed, 1 failed；exit 0)

$ node scripts/tests/acl-regression.mjs        # 全量
ALL PASS: 27 passed, 0 failed, 1 skipped（运行时产物：干净仓库不该有，不计红）   (exit 0)

$ node scripts/tests/compat-lock-unit.mjs      # 顺手确认没波及
PASS  11 项全部通过：锁的通过/拦下口径都可复现

$ node scripts/compose-gate.mjs                # 仓库真实 compose
PASS  compose 可解析，每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（SETTINGS_JSON, MIND_SERVER_HOST, MINDSERVER_TOKEN, MC_WORLD_DIR）

$ docker compose --profile viaproxy -f mindcraft/docker-compose.yml config   # 静态解析（未起容器）
exit 0 —— mindcraft 与 viaproxy 各自的 environment 都正确解析；image 仍是钉死的 digest

$ docker compose -f mindcraft/docker-compose.yml -f mindcraft/docker-compose.smoke.yml config
exit 0 —— OPS-01 隔离仍成立（/app/world、/app/bots 源仍是 mindcraft/tmp/smoke-<id>/*）
```

P1-3 段逐条（全绿，节选）：

```
PASS P1-3 mindcraft 服务内 environment 恰好一处（同一服务重复会静默丢键） → [{"name":"mindcraft","n":1},{"name":"viaproxy","n":1}]
PASS P1-3 任何服务内 environment 都不超过一处（按 service 统计，不是按文件） → [{"name":"mindcraft","n":1},{"name":"viaproxy","n":1}]
PASS P1-3 旧缺陷形态（同一 service 内两个 environment 块）已消失
PASS P1-3 仓库里的 compose 通过门禁（可解析 + 变量齐全） → status=0
PASS P1-3 夹具：两个服务各一份 environment ⇒ 绿（修前会假红的正是这一形态） → status=0
PASS P1-3 夹具：第二个服务内重复 environment ⇒ 红（按 service 统计仍然抓得住） → status=1
PASS P1-3 夹具：红的时候点名是哪个 service（services.viaproxy） → · services.viaproxy 的 environment 出现了 2 次…
PASS P1-3 门禁 PASS 文案已改为按 service 口径
```

## 4. 改动文件（t15）

| 文件 | 改动 |
| --- | --- |
| `scripts/compose-gate.mjs` | 新增 `splitServiceBlocks`；environment 断言由"按文件恰好 1"改为"按 service 各 ≤1"；PASS 文案同步 |
| `scripts/tests/ops-regression.mjs` | P1-3 段改成按 service 统计；新增 4 条夹具/断言（含两条变异测试） |
| `mindcraft/docker-compose.yml` | viaproxy 的 environment 从流式映射改回块映射（workaround 回收），注释同步 |

## 5. 仍留的后续项（不在本条写域）

1. **`scripts/release.ps1:332`** 自己打印 `docker-compose.yml 可解析，environment 单一且预期变量完整（P1-3）`
   —— 它不解析门禁输出，只是自己的一句 Write-Ok，所以**不会**造成假红；但"environment 单一"这个
   措辞与新口径不一致，建议改成"每个 service 的 environment 至多一处"。该脚本属他人写域，本次未动。
2. 若将来把 `services:` 写成流式（`services: { … }`）`splitServiceBlocks` 会切不出块 ⇒ 该条不生效；
   此时上面的 `svc.get('environment') instanceof Map` 仍会照常判定，且仓库 compose 不会这么写。

---

# r12 真机验证（t23，2026-11-15 22:47 – 23:58）

本轮把 t5/t11 里「代码在但无运行期证据」的三件事变成真证据。**全程未改任何脚本或 compose 配置**，
未跑 `-Apply` / `provision` / `release` / `backup` / `restore-drill`。

## 0. 空场确认（跑之前）

```
$ netstat -ano | grep -E ':(8080|25565|25575)\s'
(无输出 = 三个端口全空)

$ wsl -e sudo -n docker ps
CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES
(只有表头 = 无任何运行中的容器)

$ wsl -e sudo -n docker images
IMAGE                   ID             DISK USAGE   CONTENT SIZE   EXTRA
mc-ai-audit:20261107    ef36d2ab2fce       3.52GB          719MB
mc-ai-audit:fixed       f9b9e07d0f20       3.49GB          726MB
mc-ai-clean:verify      5141c3c5a219       3.52GB          719MB
node:22-bookworm-slim   5ec23b7c622b        329MB         82.5MB
```

另外发现 3 个 `Exited (1)` 的历史容器（3–7 天前，`fervent_hawking` / `peaceful_shockley` /
`vigilant_carson`），与本项目无关，未动。

## 1. 四件事的原始输出

### 1.1 docker-preflight（第 4 件事）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/docker-preflight.ps1
exit=0
Docker 部署前置检查（R6 #52）
  ok    mindcraft/settings.js（文件）
  ok    mindcraft/keys.json（文件）
  ok    ../server/world（存档目录，已挂载源存在）
  ok    mindcraft/profiles（目录）
  ok    mindcraft/bots（目录）
  ok    ../server/world（可写：已建/删探测文件；存档目录：world-id.json sidecar 与区块数据）
  ok    bots（可写：已建/删探测文件；bots 数据与任务板库 _worlds/<id>/_board/board.sqlite）
  ok    profiles（可写：已建/删探测文件；bot 人设/权限（compose 里是 rw 挂载））
  ok    services/viaproxy（可写：已建/删探测文件；viaproxy 唯一可写目录（read_only 根下只开放这里））
  note  上面是"用当前用户"做的可写探测；Docker Desktop（Windows/macOS）上 bind mount 属主被映射，容器内 uid 1000 通常能写，无需 chown。
  warn  MINDSERVER_TOKEN 未设置：compose 会立刻报错（这是有意的，别改）。
  ok    mindcraft/web-dist/MANIFEST.json
结果：前置齐全，可以 docker compose up。

$ find mindcraft/bots mindcraft/profiles server/world mindcraft/services/viaproxy -maxdepth 1 -name '.mc-write-probe-*'
(无输出 = 无探测文件残留)
```

### 1.2 烟测真跑（第 1 件事，核心）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1 \
      -DockerExe 'wsl -e sudo -E docker' -ProbeExe 'wsl -e curl'
exit=0
```

构建阶段（本机 drvfs 上很慢，作为前置条件记录）：

```
#4 [mindcraft internal] load build context
#4 transferring context: 2.12MB 723.5s done        ← 上下文 12 分钟（drvfs 元数据开销）
#11 [mindcraft  7/17] RUN npm ci
#11 added 530 packages, and audited 531 packages in 4m   ← 250.8s
#11 ✓ verify_patches 通过：patches/ 有 5 个补丁待套用
#20 [T10] web-dist 构建期校验通过: 17 个文件 / 2 个入口引用
#21 [mindcraft 17/17] RUN chown -R node:node /app         ← 296.5s
#22 exporting to image … → mindcraft-smoke-04e082e0-mindcraft:latest（总耗时约 22 分钟）
```

关键日志行（原样）：

```
  INFO  副本目录就绪：E:\我的世界ai\mindcraft\tmp\smoke-a99beb73\world 与 E:\\我的世界ai\\mindcraft\\tmp\\smoke-a99beb73\\bots
  INFO  compose config --format json 可用：用结构化挂载表做门禁
  PASS  挂载隔离门禁通过：/app/world 与 /app/bots 各恰好一条，源是 tmp/smoke-a99beb73/…（**不是** server/world 或 mindcraft/bots）
  PASS  容器已起（project mindcraft-smoke-04e082e0，宿主 127.0.0.1:8080）
  PASS  GET /console?token=<临时 token> → 200（已跟随 301 到 /console/）
  PASS  GET /console（不带 token）→ 401（HTTP 门确实开着，不是"谁都能进"）
  PASS  world_id = w-20261115-45c8e2a9（sidecar E:\\我的世界ai\\mindcraft\\tmp\\smoke-a99beb73\\world\\world-id.json，sha256 d0b803c3e9fe…）
  INFO  板库: jobs=0 team=0 team_member=0 claims=0 shared=0
  PASS  restart 完成
  PASS  重启后 GET /console?token=<同一 token> → 200
  PASS  world_id 未变：w-20261115-45c8e2a9（sidecar 字节未变）
  PASS  任务板计数未变：jobs=0 team=0 team_member=0 claims=0 shared=0
  PASS  已清理 project mindcraft-smoke-04e082e0（容器/网络/本项目构建的镜像）
  PASS  已清理副本目录：E:\我的世界ai\mindcraft\tmp\smoke-a99beb73

compose 烟测通过：project mindcraft-smoke-04e082e0 的 /console 可用，且 restart 前后 world_id 与板计数一致。
数据边界：全程只写一次性副本 E:\\我的世界ai\\mindcraft\\tmp\\smoke-a99beb73（已删除）；生产 server/world 与 mindcraft/bots 从未挂进容器。
```

值得单独指出：**t11 预测"副本是空目录 ⇒ 板库不存在 ⇒ 板计数断言退化为 WARN"，实测不成立** ——
窗口内确实生成了 `board.sqlite`（`jobs=0 team=0 …` 是真实行数指纹，不是 WARN 路径）。
即写入留存这条断言在本轮是真跑通的。

### 1.3 容器挂载表 / uid 写入（第 2 件事：OPS-01 + OPS-20）

烟测脚本在 `finally` 里就把容器拆了，所以我另起了一个**同配置的受控 project**（`mindcraft-verify`，
同一对 `-f` 文件、`SMOKE_ID=verifyme`）做取证，取证完立即 `down`。

```
$ docker inspect -f '{{range .Mounts}}{{.Type}} {{.Source}} -> {{.Destination}} (RW={{.RW}}){{"\n"}}{{end}}' mindcraft-verify-mindcraft-1
bind /mnt/e/我的世界ai/mindcraft/tmp/smoke-verifyme/bots    -> /app/bots    (RW=true)
bind /mnt/e/我的世界ai/mindcraft/tmp/smoke-verifyme/world   -> /app/world   (RW=true)
bind /mnt/e/我的世界ai/mindcraft/settings.js                -> /app/settings.js (RW=true)
bind /mnt/e/我的世界ai/mindcraft/keys.json                  -> /app/keys.json   (RW=true)
bind /mnt/e/我的世界ai/mindcraft/profiles                   -> /app/profiles    (RW=true)
```

**挂载表里没有任何生产路径**（无 `server/world`、无 `mindcraft/bots`）——这是 OPS-01 最直接的一条证据：
不是"没写坏"，而是"容器根本够不到"。

```
$ docker exec mindcraft-verify-mindcraft-1 id
uid=1000(node) gid=1000(node) groups=1000(node)

# 容器内往两个挂载点写 marker
$ docker exec <c> sh -c 'echo marker-bots > /app/bots/.t23-marker-bots && echo marker-world > /app/world/.t23-marker-world && ls -l /app/bots/.t23-marker-bots /app/world/.t23-marker-world'
写入成功
-rwxrwxrwx 1 node node 12 Nov 15 15:35 /app/bots/.t23-marker-bots
-rwxrwxrwx 1 node node 13 Nov 15 15:35 /app/world/.t23-marker-world

# 宿主副本目录：marker 出现（说明写入落到了副本）
$ ls -l mindcraft/tmp/smoke-verifyme/bots/.t23-marker-bots mindcraft/tmp/smoke-verifyme/world/.t23-marker-world
-rwxrwxrwx 1 zeh zeh 12 Nov 15 23:35 mindcraft/tmp/smoke-verifyme/bots/.t23-marker-bots
-rwxrwxrwx 1 zeh zeh 13 Nov 15 23:35 mindcraft/tmp/smoke-verifyme/world/.t23-marker-world

# 生产目录：marker 不存在（计数 0）
$ ls -l mindcraft/bots/.t23-marker-bots server/world/.t23-marker-world
ls: cannot access 'mindcraft/bots/.t23-marker-bots': No such file or directory
ls: cannot access 'server/world/.t23-marker-world': No such file or directory
$ find mindcraft/bots server/world -maxdepth 1 -name '.t23-marker-*' | wc -l
0
```

### 1.4 日志轮转（第 3 件事：OPS-04）

配置在运行态（不是只在 yaml 里）：

```
$ docker inspect -f '{{json .HostConfig.LogConfig}}' mindcraft-verify-mindcraft-1
{"Type":"json-file","Config":{"max-file":"3","max-size":"10m"}}
```

真触发轮转（往容器 PID 1 的 stdout 写约 12MB，绕开 exec 输出不进容器日志的问题）：

```
轮转前：…-json.log                 29,475 B
写入：  wrote ~12MB
轮转后：
  …-json.log     3,412,845 B     ← 当前卷
  …-json.log.1  10,000,194 B     ← 撞到 10m 上限后切出的第 1 卷
  …-json.log.2  10,000,042 B     ← 第 2 卷（max-file: 3 生效）
```

`max-size=10m` 封顶（10,000,000 B ≈ 10m）与 `max-file=3` 都落在了**运行态**，不是配置纸面值。

## 2. 前后指纹对比 + 归因

指纹口径：`server/world` + `mindcraft/bots` 全量递归，**每个文件**记录
（相对路径, 字节数, mtime(UTC ticks), 内容 sha256），共 2036 个文件。

| 时点 | 文件数 | 总字节 |
| --- | --- | --- |
| 跑前（22:48） | 2036 | 167,231,313 |
| 跑后（烟测结束，23:11） | 2036 | 167,284,219 |
| 最终（全部收尾后，23:58） | 2036 | 167,284,219 |

分类结果：**新增 0、删除 0**；内容变化 16 个（`server/world` 11 + `mindcraft/bots` 5）；
仅 mtime 变化 8 个（`server/world` 5 + `bots` 3）。

### 2.1 逐文件时间戳与归因

| 时间 | 类型 | 文件 | 归因 |
| --- | --- | --- | --- |
| 22:50:07 | mtime | server/world/datapacks/bukkit/pack.mcmeta | MC 服务端启动期读取/重写 |
| 22:50:07 | mtime | server/world/session.lock | 同上（服务端持有会话锁） |
| 22:50:16 | mtime | server/world/paper-world.yml | 同上 |
| 22:50:18 | 内容 | server/world/data/scoreboard.dat | 同上 |
| 22:51:30 | mtime | bots/deepseek/last_profile.json | bots 在线期间写档 |
| 22:51:36 | 内容 | bots/deepseek/memory.json | 同上 |
| 22:53:47 | 内容 | bots/_worlds/w-20261113-…/_board/board.sqlite-wal | 面板/板库运行时写 |
| 22:55:20 | 内容 | server/world/level.dat_old | 服务端保存世界 |
| 22:55:53 | mtime | server/world/advancements/….json | 同上 |
| 22:55:53 | mtime | server/world/data/chunks.dat | 同上 |
| 22:55:53 | 内容 | server/world/data/raids.dat | 同上 |
| 22:55:53 | 内容 | server/world/entities/r.0.-1.mca | 同上 |
| 22:55:53 | 内容 | server/world/entities/r.-1.-1.mca | 同上 |
| 22:55:53 | 内容 | server/world/playerdata/….dat(+_old) | 同上 |
| 22:55:53 | 内容 | server/world/region/r.0.-1.mca、r.-1.-1.mca | 同上 |
| 22:55:53 | 内容 | server/world/stats/….json | 同上 |
| 22:55:54 | 内容 | server/world/level.dat | 同上（关服落盘） |
| 22:55:56 | 内容 | bots/_worlds/…/board.sqlite-shm | 同上 |
| 23:37:16 | 内容 | bots/fixture/worlds/…/terrain3d.db-shm / -wal | 并发单元测试的 fixture bot 目录 |
| 23:37:49 | mtime | bots/optsprobe/last_profile.json | 同上（探针 bot） |
| 23:38:15 | mtime | bots/probe/map-goto/terrain3d.db-shm | 同上（探针 bot） |

**归因证据（不是推断）：**

- `server/logs/latest.log` 首行 `[22:49:59] Running Java 21 … Paper 1.21.8-60-main`，末行
  `[22:55:54] … All dimensions are saved`，并且 `backups/world-20261115-225555` 创建于 22:56。
  ⇒ 22:49:59–22:55:54 有**另一个 agent 起过真实 MC 服务端**（t24 的面板测试），
  它启动、bots 在线、关服保存世界 + 备份，这一整串解释了 22:50–22:56 的全部 20 个变化项。
- 23:37–23:38 的 3 个变化全在 `bots/fixture/**`、`bots/optsprobe/**`、`bots/probe/**`
  —— 测试/探针 bot 目录；同期进程表里有 `tools/unit_all.mjs`（23:10:04 起）与
  `mindcraft/tools/warehouse_build_unit.mjs`（23:13 起）等**并发单元测试**。
- 我起的两个容器分别存活 23:11–23:35（烟测那个，脚本自己拆了）与 23:35–23:56（受控取证那个），
  而 22:50–22:56 那批变化发生在**镜像还在构建、容器尚未存在**的时候（构建 22:49:25 开始，
  22 分钟后才有容器）。
- 最直接的一条：受控容器的**挂载表里只有 5 条，没有任何生产路径**（见 §1.3），
  且容器内写 marker 只落在副本、生产目录 marker 计数为 0。

⇒ 结论必须这样表述：**生产侧本轮确实有变化，但每一处都能归因到并发活动
（22:50–22:56 的 MC 服务端 / 23:37 起的并发单元测试），与烟测容器无关；
烟测容器的挂载集合里不含任何生产路径，marker 测试证明容器写入只落在一次性副本。**

（如果只看"总字节变了"就写"生产侧无变化"，那是假话。以上是逐文件时间戳比对的结果。）

## 3. 结论能证明到什么程度

### 3.1 本次**已证明**

| 结论 | 证据 |
| --- | --- |
| 烟测在本机**真的能跑通**（起容器、200/401、restart 后状态一致） | 烟测 exit=0，8 个阶段全 PASS（§1.2） |
| 容器写的是**副本**，不是生产 | `world_id = w-20261115-45c8e2a9` 的 sidecar 在 `tmp/smoke-a99beb73/world/`；板计数 `jobs=0 …` 读自副本；副本目录最终被删除 |
| 容器**够不到**生产目录 | `docker inspect .Mounts` 5 条全是副本/配置文件，无 `server/world`、无 `mindcraft/bots`（§1.3） |
| 容器写入**确实落在副本挂载点** | 容器内写 marker → 副本目录出现、生产目录 0 个（§1.3） |
| 烟测**自己清理干净** | 容器/网络/镜像/副本目录全部 removed（§1.2、§4） |
| 日志上限**在运行态生效** | `max-size=10m`/`max-file=3` + 实写 12MB 后切出 `.1`/`.2`（§1.4） |
| preflight 探测**不残留** | 4 项 ok、exit 0、`.mc-write-probe-*` 0 个（§1.1） |
| uid 1000 能写 bind mount | 容器内 `uid=1000` 成功建/删 marke（**仅 Windows 口径，见下**） |

### 3.2 本次**仍未证明**（诚实边界）

| 未证明的事 | 原因 |
| --- | --- |
| **Linux 原生宿主**上 uid 1000 能否写宿主目录 | 本机是 Windows + Docker Desktop（bind mount 走 9p/virtiofs，**属主被映射**，会掩盖真实 uid 语义）。所以"uid 1000 写入成功"只能证明 Windows 可行，**不能**推出 Linux 可行。这条要靠 `docker-preflight.ps1` 在 Linux + PowerShell Core 下的属主 uid 比对（脚本已有该分支，本机不触发），以及审计 §OPS-20 的 `chown -R 1000:1000` 修法。 |
| 容器 uid 与宿主目录属主的**真实对应关系** | 同上，9p 映射下 `ls -l` 看到的是映射后的属主 |
| viaproxy 在**长期/真实流量**下的行为 | 只验了启动与空载（见 §5）；未接任何 MC 服务端 |
| 镜像分发 / 多机部署 | 烟测射程外（脚本自己也这么写） |

## 4. 收尾清理与复查（硬要求）

```
$ docker compose -p mindcraft-verify … --profile viaproxy down --remove-orphans --rmi local
 Container mindcraft-verify-viaproxy-1  Stopped / Removing / Removed
 Container mindcraft-verify-mindcraft-1  Removed
 Network mindcraft-verify_default  Removed
 Image mindcraft-verify-mindcraft:latest  Removed
$ rm -rf mindcraft/tmp/smoke-verifyme          → smoke-verifyme removed
$ docker rmi ghcr.io/viaversion/viaproxy@sha256:d13530d2…  → Untagged + Deleted（恢复现场）
```

清理后复查：

```
$ docker ps -a
fervent_hawking | Exited (1) 3 days ago        ← 历史遗留，非本次
peaceful_shockley | Exited (1) 3 days ago
vigilant_carson | Exited (1) 7 days ago
（无 mindcraft-* / mindcraft-smoke-* 容器）

$ docker network ls | grep -i mindcraft      → (无)
$ docker images | grep -iE 'mindcraft|viaproxy' → (无)
$ ls -d mindcraft/tmp/smoke-*                → mindcraft/tmp/smoke-r6（11-11 的历史遗留，非本次）
$ find mindcraft/bots server/world mindcraft/services/viaproxy -maxdepth 1 -name '.t23-*' → (空)
$ netstat -ano | grep -E ':(8080|25565|25575|25568)\s' → (空 = 全部空闲)
```

## 5. Bonus：viaproxy 运行期验证（顺带补上 t11 的 OPS-03 运行期证据）

t11 交付时 viaproxy 那套加固只有静态解析证据。本轮把钉死的 digest 镜像拉下来、用
`--profile viaproxy` 真起了一次（`SMOKE_ID=verifyme` 的同一对 `-f` 文件）：

```
$ docker inspect -f 'User={{.Config.User}} Readonly={{.HostConfig.ReadonlyRootfs}} CapDrop={{.HostConfig.CapDrop}} SecOpt={{.HostConfig.SecurityOpt}} Mem={{.HostConfig.Memory}} NanoCpus={{.HostConfig.NanoCpus}} Restart={{.HostConfig.RestartPolicy.Name}}' mindcraft-verify-viaproxy-1
User=1000:1000 ReadonlyRootfs=true CapDrop=[ALL] SecurityOpt=[no-new-privileges:true] Memory=805306368 NanoCpus=1000000000 Restart=unless-stopped
LogConfig={"Type":"json-file","Config":{"max-file":"3","max-size":"10m"}}

$ docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}} RW={{.RW}}{{"\n"}}{{end}}' …
/mnt/e/我的世界ai/mindcraft/services/viaproxy -> /app/run RW=true      ← 唯一可写目录

$ docker exec <c> id
uid=1000 gid=1000 groups=1000
$ docker exec <c> sh -c 'touch /app/run/.t23-vp-wtest && rm /app/run/.t23-vp-wtest && echo "WRITE /app/run OK"'
WRITE /app/run OK
$ docker exec <c> sh -c 'touch /app/.t23-root-wtest'
touch: cannot touch '/app/.t23-root-wtest': Read-only file system     ← 只读根真的生效
```

进程状态与日志（**没有 crash-loop，也没有 OOM**）：

```
RestartCount=0 Status=running ExitCode=0 OOMKilled=false
[15:54:48] (ViaVersion) Highest supported version by the proxy: 26.3 (777)
[15:54:49] (ViaProxy) ViaProxy started successfully!
[15:54:49] (ViaProxy) Starting proxy server
[15:54:49] (ViaProxy) Binding proxy server to 0.0.0.0:25568
Picked up JAVA_TOOL_OPTIONS: -XX:MaxRAMPercentage=70
```

它在 `/app/run` 里正常落了自己的数据（`jars/`、`logs/`、`plugins/`、`saves.json`）——
只读根 + 单一可写卷的组合对 ViaProxy 是可用的。

**一条观察（不是缺陷，但要知道）**：`tmpfs /tmp` 是 `noexec`，netty 想执行它解到 `/tmp` 的原生库时告警：

```
(NativeLibraryLoader) /tmp/libnetty_transport_native_epoll_x86_64….so exists but cannot be executed even when execute permissions set; check volume for "noexec" flag …
```

它自动回退到 Java NIO，代理照常启动（上面 `ViaProxy started successfully!` 就是回退之后打的）。
若将来需要 netty 原生传输，正确做法是**显式**给 `/tmp` 加 `exec`（会放宽"可执行"这一面）或
`-Dio.netty.native.workdir=` 指到可执行目录 —— 需要单独评估，本轮**没有**为它改配置。

## 6. 结论一行

OPS-01 的隔离在本机**真跑成立**：容器挂载表不含任何生产路径、容器写入只落一次性副本（marker 证明）、
烟测 8 阶段全 PASS 且自清理干净；OPS-04 的日志上限在运行态封顶（10m×3，实写 12MB 切出 `.1`/`.2`）；
OPS-03 的 viaproxy 加固在运行态生效（非 root / 只读根 / cap_drop ALL / no-new-privileges / 768m+1CPU，
`/app` 写入被 "Read-only file system" 拒绝）；OPS-20 只证明了 **Windows/9p** 可行，Linux 原生宿主仍需
在 Linux 上用 preflight 的 uid 比对另证。生产侧本轮确有变化，但逐文件时间戳比对归因到并发活动
（22:50–22:56 的 MC 服务端、23:37 起的并发单元测试），与烟测容器无关。
