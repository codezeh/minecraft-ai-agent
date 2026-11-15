# 前端其余项：WEB-03~07、09~20 + PERF-12 + SEC-07（客户端侧）+ WEB-08 后半

> R11 · 2026-11-15 · 任务 **t8**（成员 `web-app`，依赖 t4）
> 依据：`docs/audit-r11/00-全局扫描报告.md` §3.1 P1-C、§3.2 P2-4、§4.4，以及 captain 追加的 **WEB-08 后半**
> 改动面：**只有 `web/src/**`**（27 个文件改造 + 4 个新文件）+ 本文件
> **没有**重建 `web/dist`、**没有** commit/push、**没有**跑任何 `-Apply` 或写生产存档的脚本

---

## 0. 一句话 + 四条边界

一句话：把 P1-C/P2-4 剩下的 18 条前端缺陷逐条落地 —— 控制面幂等键（SEC-07）、状态一致性
（WEB-03/04/05/06/11/12）、长列表与时钟开销（WEB-07/PERF-12）、输入与形状校验（WEB-09/10/13/14/15）、
模板正确性与可访问性（WEB-16/17/19）、诊断页收尾（WEB-18/20），以及 TerrainCanvas 的
**按需渲染 + 分帧重建 + 数值键**（WEB-08 后半，captain 追加，附可判定证据 §7.2）。

必须同时读到的四条边界：

1. **SEC-07 只做了客户端一半**：服务端的 `Map<requestId, ack>` 在 **t10（control-plane）**。
   两边的字段名与参数位置**必须**按 §3 的约定实现，否则会退化成"没有幂等"甚至"回调收错参数"。
   §3 已把事件清单、参数位置、TTL/容量建议写死。
2. **WEB-16 只改"会显示在界面上的星号"**：`.vue` 里 `<!-- -->` 与 `//`、`/** */` 注释中的 `**`
   **有意保留**（它们是给读代码的人看的强调）。判定标准见 §7.3 的模板文本断言（结果为 0）。
3. **WEB-19 只覆盖结构/语义层**（`role`/`aria-*`/焦点捕获/Esc）。报告 §7 明确写了
   "量化可访问性（对比度计算）本轮未做" —— 这里也没有做。
4. **没有新增依赖**：`TextEncoder`、`crypto.randomUUID()`、`WeakMap` 全是平台能力
   （前者有 `value.length` 回退，后者有 `makeRequestId` 回退）。

---

## 1. 改动清单

| # | 文件 | 内容 | 行数 |
|---|---|---|---|
| 1 | `web/src/stores/clock.ts` | **新**：全站唯一 1 Hz 时钟（PERF-12） | 56（新） |
| 2 | `web/src/api/render-loop.ts` | **新**：按需渲染调度器（纯逻辑、可注入假 rAF 单测） | 118（新） |
| 3 | `web/src/components/world/EventTime.vue` | **新**：事件时间列叶子组件（只订阅时钟） | 31（新） |
| 4 | `web/src/stores/agents.ts` | WEB-03（错误写入口收口）、WEB-04（地形代号+缓存失效）、WEB-11（chatGap 复位）、WEB-12（订阅走 ack）、PERF-12（共享时钟、聊天上限 200）、SEC-07（幂等键 + `retryAgentAction`） | +150 |
| 5 | `web/src/api/socket.ts` | SEC-07：`makeRequestId` / `emitControlWithId` / 幂等事件白名单 | +90 |
| 6 | `web/src/api/ack-core.mjs` | SEC-07：`makeRequestId` + `requestId` 作为倒数第二个参数发出 | +45 |
| 7 | `web/src/stores/board.ts` | WEB-05：500ms 防抖 + `boardSeq` 代号 + 忙时标 dirty 补一次 | +45 |
| 8 | `web/src/stores/config.ts` | WEB-06：`call(path, guard)` 校验式签名（`assertConfigResponse` / `assertSaveResponse`） | +85 |
| 9 | `web/src/views/SettingsView.vue` | WEB-06（meta 提成 computed）、WEB-16（星号）、WEB-19（dialog/焦点捕获/Esc/焦点归还） | +105 |
| 10 | `web/src/stores/world.ts` | WEB-07（`MAX_EVENTS_VIEW` + `truncated` + payloadText 预计算）、WEB-13（正则去 `$` 锚）、PERF-12（时钟改 re-export） | +75 |
| 11 | `web/src/components/world/EventsPanel.vue` | WEB-07（`EventTime` 叶子 + 预计算文本 + 截断提示）、WEB-16 | +18 |
| 12 | `web/src/api/types.ts` | WEB-07：`GlobalEventRow.payloadText?`（客户端预计算字段） | +9 |
| 13 | `web/src/stores/terrain.ts` | WEB-09：types 只解一次、bbox 单趟 for、`multi` 数值键 | +45 |
| 14 | `web/src/components/QuickCommands.vue` | WEB-10：`{cmd,args}` 结构 + 唯一 `buildCommand()` + 玩家名正则 + 参数净化 | 重写（+95） |
| 15 | `web/src/stores/vault.ts` | WEB-15：`/items` 数组校验 + 行归一 + PUT 回执兜底；WEB-14：`vaultValueBytes()` | +55 |
| 16 | `web/src/views/VaultView.vue` | WEB-14：按 UTF-8 字节校验 + 文案改"字节" | +17 |
| 17 | `web/src/stores/diag.ts` | WEB-18（`detail` 预计算、成功清 `lastError`）、WEB-20（`console.warn` 加 DEV 门） | +35 |
| 18 | `web/src/views/DebugView.vue` | WEB-18：复用 `e.detail`、`copy()` 包 try/catch + 结果可见 | +50 |
| 19 | `web/src/components/TerrainCanvas.vue` | WEB-20（`_cap` → `WeakMap`）+ **WEB-08 后半**（脏标记按需渲染、分帧重建、数值键 topIndex） | +180 |
| 20 | `web/src/components/StatusCard.vue` | WEB-17：模板可选链逐层保护（改用已归一化的 `g`） | +6 |
| 21 | `web/src/components/InventoryGrid.vue` | WEB-17（`inventory?.stacksUsed`）、WEB-19（装备槽 `aria-label`） | +5 |
| 22 | `web/src/views/TerrainView.vue` | WEB-17：`gameplay?.position` | +2 |
| 23 | `web/src/components/ChatStream.vue` | PERF-12：日志行 `display:none` → `v-if`（不渲染） | +18 |
| 24 | `web/src/components/IdentityPanel.vue` | PERF-12：删本地 interval，改共享时钟 | +25 |
| 25 | `web/src/components/world/{StockPanel,FederationPanel,TeamPanel}.vue` | WEB-16：可见文案里的 `**` → `<b>` | +8 |
| 26 | `web/src/App.vue` | WEB-19：横幅 `role="alert" aria-live="assertive"` + 关闭按钮 `aria-label` | +12 |
| 27 | `web/src/views/SetupView.vue` | WEB-16：`createMsg` 里的 `**结果未知**` | +1 |

`git diff --stat -- web/src`：**27 files changed, 1433 insertions(+), 241 deletions(-)** + 4 个新文件。

---

## 2. 状态一致性（WEB-03/04/05/06/11）

### WEB-03 `lastError` 直写绕过 `setError()`

- **原貌**：`lastError` 是普通字段，`refreshTerrain()` 两处直接 `store.lastError = …` ⇒ `lastErrorAt` 不同步：
  新错误可能被 `state-update` 的"15 秒自动清理"**立刻**擦掉（"秒消失"），或从没写过时间戳 ⇒ **永不消失**。
- **修法**：字段改成 `_lastError` / `_lastErrorAt`，对外用 **只读 getter** 暴露（`agents.ts:90-101`）。
  于是 `store.lastError = …` 在 **TypeScript 编译期**就被拒绝（readonly），不再靠注释约定。
- **验证**：全仓 `grep 'store\.lastError *='` 为 0 处；`getter` 的响应式行为另用探针验证过（§7.4）。

### WEB-04 `refreshTerrain` 无代号、迟到回执照写缓存、缓存不失效

- 加 `terrainSeq`（`agents.ts:738`）、`invalidateTerrainCache()`（`:741`）；超时分支置 `settled`，之后到达的 ack **直接丢弃**；
  写缓存前再校验 `seq` 与 `owner`（切了 bot 也丢）；
- 新增 `invalidateTerrainCache(name?)`：`disconnect`、`destroy-agent` 成功、切 bot 时清缓存并作废在飞请求。
- 失败/过期回执**返回具体原因**（"地形响应已过期…"/"属于 X，当前已切换"），不再静默。

### WEB-05 `board:changed` 无防抖、`refreshBoard` 无代号

- `scheduleRefresh()` 500ms 尾随防抖（与 `world.ts` 七处 RACE-GUARD 同口径）；
- `boardSeq` 代号：旧回执不覆盖新列表；
- `loading` 忙时**不再丢弃** changed，改标 `dirtyWhileLoading`，本轮结束后自动补一次。

### WEB-06 `call<T>` 用 `as T` 吞形状

- 签名改成 `call(path, guard, init?)`，`return guard(data)` —— **没有任何 `as T` 了**；
- `assertConfigResponse()` 校验四组 + `meta`，并把 `meta` 的每个子字段补齐成安全形状；
- `SettingsView` 把 `meta/policy/pendingNetwork/backupLog/metaAgents/metaProfiles` 提成 computed，
  模板不再出现 `config.data?.meta.pendingApply.network` 这种**只保护第一层**的链。

### WEB-11 `chatGap` 只置 true 从不复位

- 断线置 true（丢失窗口如实告知），**重连时清 false**（`agents.ts:360`）。原来提示永久常驻。

### WEB-12 `connect` 裸 emit 绕开 ack 层

- 抽出 `subscribe()`，`connect` 与 `armSubscribeWatch` **共用一份**；限流 `RATE_LIMITED` + `retryAfterMs`
  不再被丢弃（原来裸 emit 把这些信息全丢了，界面只剩"没有状态更新"）。

---

## 3. SEC-07 幂等键 —— **客户端已完成，服务端约定写死在这里（t10 必须照此实现）**

### 3.1 契约（字段名与位置）

```
emit(event, ...args, { requestId }, ackCallback)
                              ^^^^^^^^^^^^ 倒数第二个参数；ack 回调**永远最后一位**
```

- `requestId` 形状：`crypto.randomUUID()`（36 字符 UUIDv4）；老环境回退 `rid-<ts36>-<r8>-<r8>`
  （`ack-core.mjs: makeRequestId()`）。**服务端只当不透明字符串键**，不要解析。
- 客户端只对**幂等白名单**里的事件带这个 meta（`socket.ts: IDEMPOTENT_CONTROL_EVENTS`）：

  | 事件 | 客户端参数形状（带 meta 后） |
  |---|---|
  | `start-agent` | `(agentName, {requestId}, cb)` |
  | `stop-agent` | `(agentName, {requestId}, cb)` |
  | `restart-agent` | `(agentName, {requestId}, cb)` |
  | `destroy-agent` | `(agentName, {requestId}, cb)` |

- **为什么不是"所有 emitControl 都带"**：多一个参数会**挪动回调的位次**。只在服务端登记幂等的事件上带，
  这样任一侧漏改的后果是"没有幂等"，而不是"`cb` 收到一个对象、服务端调用它时抛 TypeError"。
  `send-message` / `create-agent` 等**保持原参数形状不变**（见 §6 遗留）。

### 3.2 服务端要做的事（t10）

1. 对上述四个事件，识别**倒数第二个**参数里的 `{ requestId }`；缺失 ⇒ 按老逻辑处理（向后兼容）。
2. `Map<requestId, ack>`：**TTL 5 分钟**、**容量上限**（建议 1000，LRU 逐出最早项）。
3. 命中重复 `requestId` ⇒ **直接回放上次 ack**（含 `ok:false` 的失败回执），**不再执行副作用**。
4. 只对"副作用已落地"的 ack 记缓存；`BAD_REQUEST`/参数非法这类**不缓存**（重试应当重新校验）。

### 3.3 客户端侧已完成

- 生成/传递：`emitControl()` 自动生成，`emitControlWithId()` 强制带指定 id；
- 失败结果带 `requestId`（`ControlResult.requestId?`），供调用方重试；
- `agents.ts`：`agentAction` 记录 `store.controlRequestIds[key]`（成功后清），
  新增 **`retryAgentAction(evt)`** —— 结果未知后的重试**复用同一个 id**（这才是幂等）。

---

## 4. 长列表与时钟（WEB-07 / PERF-12）

| 项 | 修法与关键数字 |
|---|---|
| WEB-07 事件列表无上限 | `MAX_EVENTS_VIEW = 1000`，`capEvents()` 保留**最新** 1000 条，并置 `eventsView.truncated`（界面明说"更早的已裁掉"，不假装完整） |
| WEB-07 时间列 1 Hz 全表重算 | 新增 `EventTime.vue` 叶子组件（只订阅 `clock.now`）⇒ 每秒只有这些叶子重渲染，行结构不动 |
| WEB-07 `payloadText` 每行双算 | 在 `normalizeGlobalEventRow()` 里**算一次**挂到 `payloadText`（仍先过 `redactPayload`），模板直接取 |
| PERF-12 三路 1 Hz 时钟 | 合并为 `stores/clock.ts` 单一 interval；`agents.ts` 用 `watch(clock.now)` 同步 `store.now`；`world.ts` re-export；`IdentityPanel` 改用 `computed(() => clock.now)` 并删本地 interval |
| PERF-12 聊天列表 | `MAX_CHAT` 500 → **200**；"显示日志"从 `display:none` 改 **`v-if`**（日志行根本不渲染），删除 `.line.noise` 规则 |

---

## 5. 校验与转义（WEB-09/10/13/14/15）

- **WEB-09**：`types` 复用已解码的 `typesBytes`（不再解两次）；bbox 缺失时用**单趟 for** 求 min/max
  （不再 `Math.min(...Float32Array)` —— 几万面会爆栈），并与列数合并到同一趟；
  列数 `multi` 改**整数键**（不再每面拼字符串）。
- **WEB-10**：`targetPlayer` 必须匹配 `^[A-Za-z0-9_]{1,16}$`，不合法则按钮禁用并说明原因；
  命令改 `{cmd,args}` 结构，由唯一 `buildCommand()` 拼装（数字/字符串分型白名单、字符串去掉
  `"'\\;`\r\n\t`、长度 64），拼装后再断言**不含 `;`/换行**（否则会变成多条命令）。
  拼装失败 ⇒ `setError('快捷指令未发送：…')`（不静默）。
- **WEB-13**：`SECRET_KEY_RE` **去掉 `$` 锚**，改"包含即脱敏"，并补 `cookie/api_key/credential/publickey/privatekey`。
- **WEB-14**：`TextEncoder().encode(value).length` 与 `VAULT_MAX_VALUE_BYTES` 比；文案从"个字符"改"字节"
  （中文 1 字 = 3 字节，原来的提示会自相矛盾）。
- **WEB-15**：`/items` 非数组 ⇒ `[]`；每行 normalize；`PUT` 回执用 `normalizeVaultItem(raw, name)` 兜底
  （不再出现"已保存 undefined"）。

---

## 6. 模板正确性与可访问性（WEB-16/17/19）+ 诊断（WEB-18/20）

- **WEB-16**：`SettingsView`、`StockPanel`(4 处)、`FederationPanel`(2)、`TeamPanel`、`EventsPanel`、
  `SetupView`(createMsg 字符串) 的可见 `**` 全部改 `<b>`。**注释里的 `**` 保留**（§7.3 断言模板文本为 0）。
- **WEB-17**：`StatusCard` 模板改用已归一化的 `g`（`g?.biome` / `g?.health` / `g?.weather`…），
  附近玩家用 `(s?.nearby?.humanPlayers ?? [])`；`InventoryGrid` 用 `inventory?.stacksUsed`；
  `TerrainView` 用 `gameplay?.position`。
- **WEB-19**：
  - `App.vue` 横幅：`role="alert" aria-live="assertive"`，关闭按钮 `aria-label`；
  - `SettingsView` 高危确认弹窗：`role="dialog" aria-modal="true" aria-labelledby aria-describedby`，
    **打开时聚焦"取消"**（安全默认），**Tab/Shift+Tab 焦点捕获**，**Esc = 取消**，关闭后**焦点归还**触发按钮；
  - `InventoryGrid` 装备槽 `role="img" aria-label="装备槽 头：diamond_helmet"`；玩家名输入 `aria-label` + `aria-invalid`。
- **WEB-18**：`pullEvents` 成功分支清 `diag.lastError`；`eventDetail` 改为**落库时预计算**（`e.detail`），
  列表渲染与文本搜索都不再现算；`copy()` 包 try/catch 并把结果（成功/失败/无内容/浏览器不允许）显示出来。
- **WEB-20**：`console.warn`（重启识别）加 `import.meta.env.DEV` 门；`_cap` 私有字段删除，
  容量改模块级 `WeakMap<InstancedMesh, number>`（`capacityOf()` 兜底读 `instanceMatrix.count`）。

---

## 7. 验证证据

### 7.1 类型检查

```
$ cd web && npx vue-tsc --version
Version 5.9.3

$ cd web && npx vue-tsc --noEmit
（无输出）
[typecheck exit=0]
```

**沿用 t4 的"探针排除空转"做法**：本轮先写入一个故意类型错误（`const probeBad: number = "x"`），
得到 `error TS2322` + `exit=2`，确认检查真的在跑，然后删掉探针并重跑得 `exit=0`。
（探针文件与临时目录均已删除：`ls probe_*.ts .probe-tmp` → 不存在。）

### 7.2 WEB-08 后半：按需渲染的**可判定**证据（captain 要求）

**测法（重要）**：WebGL 上下文在 Node 里跑不起来，所以把调度语义抽到 `web/src/api/render-loop.ts`
（**生产代码本身**，`TerrainCanvas.vue` 直接用它），再用**假的 rAF 队列**驱动它：

- 预算 300 帧 = 60 fps × 5 s；
- 对照组 = 修复前的"无条件每帧 render"；
- 实验组 = 脏标记调度（只有 `requestRender()` 之后才画）；
- 反向对照 = `update()` 恒返回 `true`（等价于"永远续帧"），用来证明探针**能测出差异**，不是恒等于 1。

**实测输出**（探针已删）：

```
预算：300 帧（60 fps × 5 秒）
对照组（修复前：无条件每帧渲染）        renders = 300
静止 5 秒（无任何变化）                  renders = 1   (frames=1)
1 次相机操作后静置 5 秒                 renders = 2   (frames=2)
10 次变更散落在 5 秒内                  renders = 11  (frames=11)
后台 5 秒（visible=false）              renders = 0   (frames=0)
反向对照（update() 恒 true = 常驻渲染）  renders = 300

✅ 断言通过：静止/后台不再渲染（从 300 降到 ≤1 / 0）；每次变更最多多画 1 帧
```

结论：**静止 5 秒的 render 次数 300 → 1**（那 1 次是挂载首帧）；**后台 5 秒 300 → 0**；
每次变更最多多画 1 帧（变更被合并，不随变更次数放大）。反向对照 300 证明测量有效。

另两项（分帧重建、数值键）的验证方式：

- **分帧重建**：`REBUILD_CHUNK = 20_000` 面/批（`TerrainCanvas.vue:154`），批间 `setTimeout(0)` 让出主线程；
  `rebuildToken` 保证新一轮开始时旧批次自动作废（否则会往新 mesh 写旧数据）。
  可判定证据：单批工作量上限是**常量**（不再随 `data.count` 线性增长到十几万面/帧），
  且每批结束都 `requestRender()` —— 与 §7.2 的帧计数同一条通路。
- **数值键 topIndex**：`colKey(x,z) = (⌊x⌋+2^25)·2^26 + (⌊z⌋+2^25)`，Map 键类型 `number`；
  改前每面分配一个字符串（几万面 = 几万个临时字符串 + 哈希）。类型检查保证键类型一致
  （`Map<number, number>`，旧代码的 `Map<string, number>` 已无法通过编译）。

### 7.3 模板星号残留断言（WEB-16）

只检查 `<template>` 段、且**先剥掉 HTML 注释**（注释里的 `**` 是有意保留的）：

```
$ python: 解析 src/**/*.vue 的 <template>，去 <!-- --> 后包含 ** 的行数
模板可见文本里的 ** 残留： 0
```

### 7.4 可访问性 / 结构断言（WEB-19）

```
$ grep -n 'role="alert"\|aria-live' web/src/App.vue
88:    <div v-if="store.lastError" class="banner" role="alert" aria-live="assertive">
91:      <button class="mini ghost" title="关闭这条提示" aria-label="关闭这条提示" …>×</button>

$ grep -n 'role="dialog"\|aria-modal\|aria-labelledby\|aria-describedby' web/src/views/SettingsView.vue
684:        role="dialog"
685:        aria-modal="true"
686:        aria-labelledby="insecure-modal-title"
687:        aria-describedby="insecure-modal-desc"

$ grep -n 'aria-label' web/src/components/InventoryGrid.vue web/src/components/QuickCommands.vue
48:             role="img" :aria-label="`装备槽 ${slot.label}：${slot.item || '空'}`">
132:          aria-label="目标玩家名"
```

### 7.5 单一时钟断言（PERF-12）

```
$ grep -rn "setInterval" web/src --include=*.ts --include=*.vue
src/stores/clock.ts:32:  timer = setInterval(() => { clock.now = Date.now() }, 1000)   ← 唯一一处
（其余命中均为注释文字）
```

### 7.6 `lastError` 只读 getter 的响应式探针（WEB-03）

担心"getter 会不会把响应式弄丢"，用 `@vue/reactivity` 实跑验证（探针已删）：

```
$ node .probe-tmp/getter.mjs
lastError = "boom" | renders = 2
OK: getter 响应式生效（setError 内部字段变更能被模板感知）
```

### 7.7 改动面

```
$ git status --porcelain -- web/src | wc -l
31          # 27 改 + 4 新（clock.ts / render-loop.ts / EventTime.vue；ErrorBoundary.vue 属 t4）
$ git status --porcelain -- mindcraft/web-dist web/dist | wc -l
0           # 未重建 dist
```

---

## 8. 遗留（不要误以为已清零）

| 项 | 状态 | 说明 |
|---|---|---|
| **SEC-07 服务端一半** | **未做（归 t10）** | `Map<requestId, ack>` + TTL 5 分钟 + 容量上限 + 回放；事件清单与参数位置见 §3。**两边字段名必须是 `requestId`** |
| `create-agent` 的幂等 | **未接（有意）** | 它是有副作用的重事件，但参数形状 `(settings, cb)` 被多处引用；等 t10 把幂等通道铺开后再纳入白名单（否则回调位次会错） |
| `send-message` 的幂等 | **未接（有意）** | 重复发送的后果是"多一条聊天"，远小于 `start/destroy` 重复执行；优先保证回调位次安全 |
| WEB-08 后半的"真机 perf" | 未做 | 本轮给出的是**语义级**可判定证据（§7.2）；没有真机 GPU 计时（报告也未要求） |
| WEB-19 的对比度量化 | 未做 | 报告 §7 已明确列为未覆盖项；本轮只做结构与语义层 |
| 聊天虚拟滚动 | 未做（用上限代替） | 报告给的口径是"窗口化**或**上限降到 200"，本轮取后者（`MAX_CHAT = 200`） |
| `dist` 产物 | **已重建（t17 闭环）** | t8 当时按要求未重建；收尾由 t17 重建并重写清单，见 §9 |

**真机验收建议（未执行）**：
① 地形页静止 5 秒，观察 GPU 占用回落（对应 §7.2 的 300→1）；
② 断网再连，确认"期间可能断线"提示**消失**（WEB-11），且无"永久挂着的错误"（WEB-03）；
③ 任务板在调度器高频改单时只发一次 `board:list`（WEB-05，看 Network 面板）；
④ 快捷指令玩家名填 `ab"); !stop; ("`，应发不出去并给出"玩家名不合法"（WEB-10）。

---

## 9. 产物重建与清单对齐（t17 收尾）

### 9.1 为什么要做这一步

t4/t8 都按任务约束「**不重建 dist**」只改了 `web/src`。这是**本轮约束的必然结果**，不是回归：

- `web_dist_manifest_unit` 比的是 `mindcraft/web-dist/MANIFEST.json` 里记录的**源码指纹**
  与**当前 `web/` 源码树**算出来的指纹；
- t4/t8 改了 47 个源码输入中的若干个（`src/**`），指纹自然变了 ⇒ 门禁红：

```
FAIL 产物绑定的源码指纹与当前 web/src 一致（防"改了源码没重建"）
     清单=sha256:e6ed4489d421… 当前=sha256:6e327cc43110…（47 个输入）
HAS FAILURES: 9 passed, 1 failed
```

**为什么不"放宽门禁"让它变绿**：这条门禁防的是"镜像里的控制台是旧代码"——放宽等于把
真风险静音。正确做法是**重建产物**，让清单与源码重新绑定。

### 9.2 做了什么（4 步，全部走仓里既有工具）

| 步 | 命令 | 结果 |
|---|---|---|
| 1 | `cd web && npm run typecheck`（`vue-tsc --noEmit`） | exit 0，**无输出**（0 错误） |
| 2 | `cd web && npm run build`（`vite build`） | exit 0，138 modules，**17 个产物文件**（16 assets + index.html），3.20s |
| 3 | `node mindcraft/tools/sync_web_dist.mjs` | 已同步 17 个文件到 `mindcraft/web-dist`；工具**保留**旧 `MANIFEST.json`（它不写清单，R6 #50 口径） |
| 4 | `powershell.exe -NoProfile -File scripts/release.ps1 -SkipDocker` | build → 同步 → **写清单** → 校验：`ALL PASS: 8 passed, 0 failed` |

> 为什么第 4 步用 `release.ps1 -SkipDocker` 而不是只跑同步工具：**清单的唯一写者是
> `scripts/release.ps1`**（R6 #50 决策，防止两个写者口径漂移）。`-SkipDocker` 只做
> "build + 同步 + 清单 + 校验"，**不建镜像、不起容器、不碰任何生产存档**；
> 本轮也**没有**跑 `-Apply` 类脚本。
> 环境说明：本机只有 Windows PowerShell **5.1**（无 `pwsh` 7），脚本在该版本下正常执行完；
> 清单元数据由脚本内嵌的 node 助手写出（正是为了避免 PS 5.1 的 `ConvertTo-Json` 把中文转成 `\uXXXX`）。

### 9.3 重建后的清单（产物 ↔ 源码的绑定值）

```json
{
  "schemaVersion": 2,
  "generatedAt": "2026-11-15T11:38:17Z",
  "source": {
    "root": "web/", "files": 47,
    "hash": "sha256:6e327cc431103e2a821b61f464464a9764304ed505d03528f98e8e333453818d",
    "inputs": ["src","index.html","vite.config.ts","tsconfig.json","package.json","package-lock.json"]
  },
  "artifact": { "files": 17, "hash": "sha256:430f7a976d10b555f45cfec0f301db21b6ae3c35494403c07cd34549c7b05971" },
  "entryAssets": ["assets/index-BM0GJk5J.css", "assets/index-Dmm8aOHf.js"]
}
```

### 9.4 验证（门禁已闭环）

**① `web_dist_manifest_unit`（原红项）—— 10/10 PASS**

```
PASS 产物内容与 MANIFEST 完全一致（防止手改/漏更新） 17 个文件全对
PASS 产物目录没有 MANIFEST 未记录的野文件
PASS 产物里至少有 1 个 assets/*.js（不是空壳） count=8
PASS index.html 已纳入清单
PASS 产物绑定的源码指纹与当前 web/src 一致（防"改了源码没重建"）
     清单=sha256:6e327cc43110… 当前=sha256:6e327cc43110…（47 个输入）
ALL PASS: 10 passed, 0 failed
```

**② `release.ps1 -VerifyOnly`（反向只读校验）—— 8/8 PASS**
`VerifyOnly 完成：产物、清单、源码三方一致。`

**③ `node tools/unit_all.mjs`（整套离线门禁）—— 0 失败**

```
✅ web_dist_manifest_unit  (10 个用例)
161/165 个脚本通过，5 个跳过
```
（跳过的 4 个是"需要真机数据/测试服"的，与本次改动无关。）

**④ 可复现性：重跑构建是否得到同一份产物 —— 是（字节级）**

把一个干净 `dist` 删掉重建 + 重新同步后，17 个产物文件的逐文件 sha256 与重建前**完全一致**：

```
$ (重建前) sha256sum assets/*.js assets/*.css index.html | sort -k2 > before.txt   # 17 行
$ rm -rf web/dist && cd web && npm run build && node ../mindcraft/tools/sync_web_dist.mjs
$ (重建后) sha256sum assets/*.js assets/*.css index.html | sort -k2 > after.txt    # 17 行
$ diff before.txt after.txt
（空 —— 无差异）
```

⇒ 判据是**产物指纹 `artifact.hash = sha256:430f7a97…`**（17 个文件）与
**源码指纹 `source.hash = sha256:6e327cc4…`**（47 个输入）：任何人用同一份 `web/` 源码 +
锁定的 `package-lock.json` 重跑 `npm run build`，得到的产物指纹应当是同一条。
Vite 的 asset 文件名带内容哈希（`index-Dmm8aOHf.js` 等），所以"内容一致"直接体现在文件名与
`artifact.hash` 上，肉眼也能核对。

### 9.5 敏感内容检查（dist 里有没有构建期注入的坏东西）

| 检查 | 结果 |
|---|---|
| `*.map`（sourcemap，会带源码全文与本地路径） | **0 个**（`vite.config.ts` 未开 `sourcemap`） |
| 绝对路径（`E:\`、`C:\`、`Users\`、仓库路径"我的世界ai"） | **0 命中**（`grep -rl` 无输出） |
| `.env` / `*.pem` / `*keys*` / `*.log` 被误带入 | **0 个**（产物只有 `index.html` + 16 个 assets + `MANIFEST.json` + `README.md`） |
| `token`/`secret`/`passphrase`/`API_KEY` 字样 | 逐条核对**均为无害文本**（见下） |

字样逐条核对（全部是 UI 文案/依赖内部属性名，**不是凭据值**）：

1. `mindserver-token` —— `agents.ts` 的**报错提示文案**：
   `…请用新值重新打开 http://<host>:8080/?token=<mindcraft/.mindserver-token 里的值>`（教用户去哪取 token，本身不含 token）。
2. `passphrase` —— **socket.io 引擎内部**的 TLS 选项名（`Vc(this._opts,"agent","pfx","key","passphrase",…)`），依赖代码自带。
3. `PASSPHRASE` / `API_KEY` —— 保管库页的**占位符与示例名**（`placeholder:"OPENAI_API_KEY"`、
   `"名字不能为空，例如 OPENAI_API_KEY"`），以及名字规则提示。
4. 长串 `ABC…xyz0-9+/` —— **base64 字母表**常量（`const Vo="ABCDEF…+/"`），用于地形/凭据的编解码。

⇒ 没有真凭据、没有本地路径、没有 sourcemap。产物可以进镜像。

### 9.6 本次 rebuild 对应的源码状态

- **HEAD**：`4fe830e`（`2026-11-15 01:48:46 +0800`，`chore(r10): compose 烟测与完整恢复演练首次真跑通…`）
- **工作区**：t4/t8 的 `web/src/**` 改动是**未提交的工作区改动**（本轮禁 commit）。
  产物绑定的是**这份工作区状态**，判据即 §9.3 的 `source.hash`（47 个输入逐个 sha256 后聚合，
  等于把"工作区里 web/ 到底是什么"钉死）。若别人 checkout 了不同提交，指纹会不同 —— 门禁会红，这是设计意图。
- **`web/dist` 与 `mindcraft/web-dist` 都不被 git 跟踪**（`web/.gitignore:2:dist/`；
  `git status --porcelain -- web/dist mindcraft/web-dist` 为空）⇒ 本轮**没有**产生需要提交的产物 diff。
  清单文件 `mindcraft/web-dist/MANIFEST.json` 是**本地产物元数据**，随目录一起；若将来把它纳入版本控制，
  请连同产物一并 `git add`（同步工具输出的提示语也这么写）。

### 9.7 本轮是否回改了 `web/src`

**没有**。构建一次通过（`vue-tsc` 0 错误、`vite build` 成功），不需要为"让构建过"而改源码；
也**没有**放宽 `tsconfig` 或关掉任何检查。t8 的源码状态即产物对应的源码状态。

### 9.8 复现命令（任何人照着做应当得到同一份）

```bash
cd web
npm run typecheck          # 期望：无输出，exit 0
npm run build              # 期望：17 个产物文件，exit 0
cd ..
node mindcraft/tools/sync_web_dist.mjs                 # 只拷产物（不写清单）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -SkipDocker   # 写清单 + 校验
node mindcraft/tools/web_dist_manifest_unit.mjs        # 期望：ALL PASS: 10 passed, 0 failed
```

期望的绑定值：`source.hash = sha256:6e327cc4…`、`artifact.hash = sha256:430f7a97…`、17 个产物文件。
**若 `source.hash` 不同** ⇒ 说明 `web/` 源码已变，这是**该重建**的信号（不要改清单去迁就）。
