# 控制面其余项修复与探针记录（t10）

> 任务：`t10 控制面其余：PERF-15 + SEC-06/07服务端/08 + CORE-16`（依赖 t6，同一批文件）
> 写域：`mindcraft/src/mindcraft/mindserver.js`、`mindcraft/src/mindcraft/auth_gate.js`
> 执行者：control-plane · attempt `82dcb3a7-c269-43dc-9a29-0e793e06817e`
> 口径：**不 commit / 不 push / 不跑 `-Apply` / 不写生产存档**；验证全在离线下做（不连服务）

---

## 0. 一句话 + 逐项落点

| 编号 | 修法 | 关键行 |
|---|---|---|
| **SEC-07**（服务端一半） | `Map<requestId, ack>` 幂等表：TTL 5 分钟 / 容量 1000（LRU）/ 重复只回放 / 参数解析向后兼容 | `mindserver.js:904`（TTL）、`:906`（容量）、`:1008` `parseControlArgs`、`:1051` `idempotentHandler`、`:1094` `registerIdempotentControl`、`:922` `sweepIdempotentAcks` |
| **PERF-15** | 1 Hz `state-update` 按**内容指纹**去重 + 10s 心跳；订阅者变化强制下一帧；单订阅者 emit 抛错不再打断整轮 | `:165` 心跳常量、`:169` `stateBroadcastStats`、`:172` `stateFingerprintOf`、`:194` `broadcastStates`、`:219` `forceNextStateBroadcast` |
| **SEC-06** | `chat-message` 转发改**白名单拷贝**（message/start/end），未知键丢弃并告警 | `:1129` `sanitizeChatRelayPayload`、`:3083` 的转发点（`target.socket.emit('chat-message', curAgentName, clean)`） |
| **SEC-08** | `minecraft_version` 格式闸：**唯一实现** `isUsableMinecraftVersion`，走白名单过滤与 assets 解析两处 | `auth_gate.js:330` `MC_VERSION_RE`、`:340` `isUsableMinecraftVersion`、`:358` `sanitizeAgentSettings`；`mindserver.js:2330` |
| **CORE-16** | 整轮兜底计时器提到外层并在 `finally` 里 `clearTimeout` | `:3668`（创建）、`:3708`（清理） |

---

## 1. SEC-07：requestId 幂等（服务端）

### 1.1 契约（与 `web-app` 台账 `fix-web-rest.md` §3 逐字段对齐）

```
emit(event, ...args, { requestId }, ackCallback)
                           ^^^^^^^^^^^^ 倒数第二个参数；ack 永远最后一位
```

- 生效事件（**白名单**，与客户端 `IDEMPOTENT_CONTROL_EVENTS` 一一对应）：
  `start-agent` / `stop-agent` / `restart-agent` / `destroy-agent`
  —— 调用点：`mindserver.js:3117`（restart）、`:3146`（stop）、`:3166`（start）、`:3197`（destroy）。
- 参数形状（服务端收到的）：`(agentName, { requestId }, ack)`。
- `requestId` 当**不透明字符串键**，不做格式校验（客户端 UUIDv4，回退 `rid-<ts36>-<r8>-<r8>`）。
- **`send-message` / `create-agent` 有意不接**（客户端台账 §3.1/§8 已注明：前者重复代价小，
  后者参数形状被多处引用）；本单**没有**动这两个事件的参数形状。

### 1.2 常量与容量

| 项 | 值 | 位置 |
|---|---|---|
| TTL | `5 * 60 * 1000`（5 分钟） | `IDEMPOTENT_ACK_TTL_MS`（`:904`） |
| 容量上限 | `1000`（超过淘汰**最旧**，Map 插入顺序即 LRU-ish） | `IDEMPOTENT_ACK_MAX`（`:906`） |
| 周期清扫 | 60 秒一次，**`unref()`**，懒启动（首次写入时启动） | `IDEMPOTENT_SWEEP_EVERY_MS`、`ensureIdempotentSweeper()` |

> ★ 为什么清扫是"真接线"而不是又一个 PERF-05：`rememberIdempotentAck()` 里
> 插入路径**真的**会 ①先清过期 ②仍超容量就淘汰最旧；此外还有一个 `unref()` 的
> 60s 周期清扫（`ensureIdempotentSweeper`，懒启动、可 `resetIdempotentAcks()` 停）。
> 两者都有真实调用点，且探针分别验证了"过期被清"与"容量封顶"（§6 用例）。

### 1.3 向后兼容的判据（verifier 要的那一行）

`mindserver.js:1008` `parseControlArgs(args)`：

```js
if (list.length >= 2) {
    const maybe = list[list.length - 1];
    if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)
        && typeof maybe.requestId === 'string' && maybe.requestId.trim() !== '') {
        meta = maybe; requestId = maybe.requestId; list.pop();
    }
}
```

⇒ **只有"倒数第二个参数是对象且带非空字符串 requestId"才认幂等**；否则 `requestId = null`。

`mindserver.js:1055`（`idempotentHandler` 内第一行分支）：

```js
if (!requestId) { handler(agentName, ack, null); return; }   // ← 没有 meta 就走老路
```

老客户端（`web-dist` 里还没重建的旧面板）emit `(agentName, cb)` ⇒ 回调位次不变、行为与改造前逐字节一致。

### 1.4 回放与"不重复执行副作用"

- 命中：`:1057-1065`，**异步**（`setTimeout(...,0)`）回放 `hit.payload`，**不调用 handler**；
- 未命中：`ackOnce()` 包装（`:1067-1078`）——一次执行**只回一条** ack，回执里补 `requestId`，
  在**回给客户端之前**完成入表（乱序重发不会漏）；
- 过期项：命中但超 TTL ⇒ 删掉当未命中（`:1066`）。

### 1.5 缓存哪些回执（"只缓存副作用已落地"的判据）

`cacheableControlAck()`：

- `ok:true` ⇒ 缓存；
- `ok:false` 且 code ∈ {`RATE_LIMITED`, `PANEL_ONLY`, `UNKNOWN_AGENT`, `ALREADY_RUNNING`, `NOT_RUNNING`, `BAD_REQUEST`} ⇒ **不缓存**
  （这些都是"没动手"的拒绝，重试应当重新校验/重新尝试 —— 否则同一 id 重试会被一条 5 分钟前的
  `RATE_LIMITED` 永久挡住）；
- 其余 `ok:false`（如 destroy "没能确认退出、注册项已保留"）⇒ 缓存并回放（副作用发生过，重试不该再杀一次）。

---

## 2. PERF-15：1 Hz 广播只在变化时推送

- **原貌**：每秒把**所有** agent 的**全量**状态 `emit` 给**每个**面板订阅者，10 只 bot 一动不动也照推。
- **现在**（`:194` `broadcastStates`）：
  1. `stateFingerprintOf(states)` 做内容指纹，**剔除 `sampledAt`**（每轮必变），但**保留 `sampleStale`**
     （`false→true` 意味着"这帧变旧了"，是内容变化）；
  2. 指纹相同且心跳未到 ⇒ 不推（`stateBroadcastStats.skipped` 计数）；
  3. **心跳 10s**（`STATE_BROADCAST_HEARTBEAT_MS`）：到点必推一次。
     ★ 为什么不能纯去重：`sampledAt` 是前端算"数据年龄"的依据，若 30 秒不推，
     前端会把同一份帧的年龄算到 30 秒 ⇒ 界面谎报"数据陈旧"（其实每秒都在确认"没变"）。
  4. 新订阅者 `addListener` → `forceNextStateBroadcast()`（`:219`），1 秒内必有一帧；
  5. 每个订阅者的 `emit` 各自 `try/catch`：**一个**半断开的面板不再打断整轮（原来后面的订阅者全收不到）。
- 诊断：`export const stateBroadcastStats = { emitted, skipped, heartbeat }`（`:169`）。

---

## 3. SEC-06：`chat-message` 白名单拷贝

- **原貌**：`target.socket.emit('chat-message', curAgentName, json)` —— 发送方 agent 构造的
  **任意对象**整份进目标 bot 的会话队列；而 `send-message` 那条路径是逐字段白名单的（口径不一致）。
- **现在**：`sanitizeChatRelayPayload(json)`（`:1129`）投影成 `{message, start?, end?}`：
  - `message` 只取字符串（非空/≤2000 仍由上游先校验）；
  - `start`/`end` **只在布尔时保留**（不补默认值，保持"未声明"语义）；
  - 其它键进 `dropped` 并由调用点 `console.warn` 打出（**不静默**）。
- 白名单来源 = 发送方 `sendToBot()` 真正构造的键（`conversation.js` 里的 `{message, start, end}`），
  常量 `CHAT_RELAY_FIELDS` 与之一致。

### 3.1 与 core-agent 的边界（重要）

**本单没有改动 `conversation.js` 一行。** 报告要求"下游对未知键显式忽略"，
而白名单在**转发入口**做 ⇒ 未知键根本到不了 `conversation.receiveFromBot`，
下游"显式忽略"这件事在结构上成立（不需要在别人的写域里加代码）。
若将来有人绕过 relay 直接调 `receiveFromBot`，才需要在那一侧再加一道 —— 这属于 core-agent 的写域，
已在 `fix-core-killchain.md` 侧留边界，此处只记录事实。

---

## 4. SEC-08：`minecraft_version` 版本闸

- 唯一实现：`auth_gate.js:340` `isUsableMinecraftVersion(v)`，正则 `MC_VERSION_RE = /^\d{1,2}\.\d{1,2}(\.\d{1,2})?$/`（`:330`），
  另放行字面量 `'auto'`（语义是"由服务端探"）。
- 两处接线：
  1. `auth_gate.js:358` `sanitizeAgentSettings`：`minecraft_version` 在白名单里，但**值**要过闸，
     非法值走与"键不在白名单"同一条 `dropped` 路径（调用方打告警）；
  2. `mindserver.js:2330` assets 解析：`if (isUsableMinecraftVersion(preferred)) candidates.push(...)`，
     非法值丢弃并 `console.warn`，回退默认 `1.21.8`。
- 为什么两处用同一份判定：报告原文要求"auth_gate 按同一正则过滤"，两套正则必然漂移（本仓反复吃过的亏）。
- `set-agent-settings` 的告警文案同步改成"非白名单**或值不合法**"（`:3107`），否则日志会误导。

---

## 5. CORE-16：兜底计时器泄漏

- **原貌**：`Promise.race([round, new Promise(r => { const t = setTimeout(() => r(null), 6000); t.unref?.(); })])`
  —— `t` **没有任何人持有**；`round` 先赢时也不会被清 ⇒ 常态下**每秒泄漏一个 6s 定时器**。
- **现在**：句柄提到循环体外的 `roundFallbackTimer`（`:3668`），在 `finally` 里 `clearTimeout`（`:3708`），
  正常 / 兜底超时 / 中途抛错三条路都清。

---

## 6. 验证（全部实跑）

| 命令 | 结果 |
|---|---|
| `node --check src/mindcraft/mindserver.js`、`auth_gate.js` | 通过 |
| `npx eslint src/mindcraft/mindserver.js src/mindcraft/auth_gate.js` | 0 输出 / exit 0 |
| `node tools/lint_hard.mjs` | `no-undef = 0 · no-floating-promise = 0（190 文件）` |
| `node tmp/control_rest_probe.mjs` | **34/34 通过**（下表） |
| `node tools/mindserver_gate_unit.mjs` | 49 passed（SEC-08 改动后仍全绿） |
| `node tools/control_plane_guard_unit.mjs` | 73/73 |
| `node tools/control_plane_r6_unit.mjs` | 53/53 |
| `node tools/people_recovery_unit.mjs` | 31/31 |
| `node tools/unit_all.mjs` | **165/165 脚本通过，5 跳过** |

### 6.1 一次脚本的关键断言（`tmp/control_rest_probe.mjs`）

```
PASS SEC-07 解析新形状 (agentName,{requestId},cb)
PASS SEC-07 解析老形状 (agentName,cb) 且 requestId=null（向后兼容）
PASS SEC-07 对象但无 requestId ⇒ 不认幂等（不误判）
PASS SEC-07 老形状（无 meta）照旧每次执行、不写幂等表
PASS SEC-07 重复 requestId 只执行一次副作用   effects=1
PASS SEC-07 命中重复 ⇒ 回放上次 ack（带 requestId）{"ok":true,"requestId":"rid-A"}
PASS SEC-07 RATE_LIMITED 这类"没动手"的失败不入表 ⇒ 重试真的重跑  effects=2
PASS SEC-07 "副作用已发生但失败"的回执会缓存并回放（不再杀第二次）  effects=1
PASS SEC-07 一次执行只回一条 ack（ackOnce 幂等）  replies=1
PASS SEC-07 handler 抛错被隔离并回明确失败  内部错误：boom-handler
PASS SEC-07 TTL=5min：未过期不清、过期清空  size0=5 fresh=0 old=5
PASS SEC-07 容量上限生效（LRU 淘汰最旧）  size=1000 max=1000 插入=1050
PASS SEC-07 淘汰的是最旧的、保留最新的
PASS SEC-06 只保留 message/start/end（其余字段全丢）  keys=end,message,start
PASS SEC-06 未知字段被报告（调用方打告警，不静默）
PASS SEC-08 版本正则：合法版本/auto 通过，路径穿越与非版本串拒绝  13 例
PASS SEC-08 sanitizeAgentSettings 丢弃非法 minecraft_version
PASS SEC-08 assets 解析路径用的是同一份判定（isUsableMinecraftVersion）
PASS PERF-15 状态内容未变时不再每秒推送（命中内容指纹）  skipped=4 emitted=1 frames=1
   [core16] 兜底 timer: 创建=5 已清=5 活跃(1轮后)=0 活跃(5轮后)=0
PASS CORE-16 多轮之后活跃兜底 timer 不增长（每轮都 clear）
PASS PERF-15 内容变化时立刻推送（去重没吞掉真变化）  frames 1→2
PASS PERF-15 新订阅者 1 秒内就收到一帧（forceNextStateBroadcast）
PASS CORE-06 轮询里：空 ack ⇒ 沿用上一帧且 sampleStale=true
PASS PERF-15/CORE-16 订阅归零即停表
```

**CORE-16 的测量方式（关键，别用 `_getActiveHandles`）**：轮询 interval 与兜底 timer 都被 `unref` 过，
unref 的 timer **不出现在**活跃句柄里 —— 数出来 0 什么也证明不了。这里直接给
`setTimeout/clearTimeout` 打点，只统计 **6000ms** 那个兜底计时器：`创建=5 / 已清=5 / 活跃=0`。
（旧实现同一场景会留下 4~5 个活跃兜底 timer，且每秒 +1。）

---

## 7. 与 web-app（t8）的对接口径核对

| 项 | 客户端（`fix-web-rest.md` §3） | 服务端（本单） | 一致？ |
|---|---|---|---|
| 参数位置 | `emit(event, ...args, { requestId }, cb)` | `parseControlArgs` 取**倒数第二个**对象、**最后一位**函数 | ✅ |
| 字段名 | `requestId` | `requestId`（`parseControlArgs` / 回执里同名回带） | ✅ |
| 事件清单 | start/stop/restart/destroy-agent | 同上四个（`send-message`/`create-agent` 有意不接） | ✅ |
| 幂等语义 | 重试复用同一 id | 命中只回放、不再执行 | ✅ |
| TTL / 容量 | 建议 5 分钟 / 1000 | `IDEMPOTENT_ACK_TTL_MS=5min`、`IDEMPOTENT_ACK_MAX=1000` | ✅ |
| 失败回执带 id | `ControlResult.requestId?` | 回执里补 `requestId`（含回放） | ✅ |

> **协议未被改动**：本次没有发现"客户端形状在服务端不可解析"的情况 ——
> socket.io 对 `(agentName, {requestId}, cb)` 的传输与 ack 机制按预期工作（`tmp/control_rest_probe.mjs`
> 用 `EventEmitter` 桩模拟的正是 socket.io 的"最后一位是 ack"语义）。

---

## 8. 过程中的一次自伤（已修，写入台账备查）

`mindserver.js` 原本是**混合行尾**（部分行 LF、部分 CRLF）；我在 SEC-08 接线时用了一次
默认 `newline=None` 的 Python 读写，把整文件**归一化成 CRLF**（Windows 默认翻译）。
后果：`people_recovery_unit.mjs` 的 `R12b` 断言 `/bindings,\n/` 失配（CRLF 下是 `bindings,\r\n`）——
**不是**字段丢失，是行尾被改写。

修法：按仓约定（`.gitattributes: text eol=lf`，且 `src/**` 全是 LF）把 `mindserver.js` 整文件转回 LF：
`CRLF=0 / bareLF=3843`，`people_recovery_unit` 回到 **31/31**。
教训：本仓混用行尾的文件，**任何整文件读写都必须显式 `newline=''`**（否则 Windows 上静默改行尾）。

---

## 9. 残余风险

1. **幂等表是进程内内存表**：mindserver 重启后丢失，重连的客户端拿旧 id 重试会**真的重跑一次**。
   这是"控制面重启 = 世界状态已变"的合理边界（且 destroy/restart 本身有 `knownAgent`/限流兜底），
   但要在台账里说清：**幂等不跨进程重启**。
2. **`requestId` 不做归属校验**：任何持面板凭据的连接都能用别人的 id 拿到回放（只是回执信息，非越权动作）。
   当前只绑 localhost + 面板凭据单一来源，风险可接受；将来多面板/多用户要按 `(主体, requestId)` 建键。
3. **PERF-15 的指纹是 JSON 字符串**：`JSON.stringify` 每轮对每个 agent 做一次（10 只 × ~2KB ≈ 20KB/秒），
   比原来的**网络 emit + 前端 diff** 便宜一到两个数量级，但不是零成本。若将来 agent 数量级上升（>50），
   应改成"逐字段定长摘要"。
4. **心跳 10 秒**是固定值：面板若把"数据年龄 > 5 秒"标为陈旧，仍会短暂显示陈旧（心跳间隙）。
   这是"去重"与"新鲜度"的固有权衡；如需更严格，把 `STATE_BROADCAST_HEARTBEAT_MS` 调小即可。
5. `web-dist` 仍是旧构建（不含 SEC-07 客户端），**旧面板不会带 requestId** —— 这正好走"向后兼容"分支，
   不报错、只是没有幂等；面板重建后自动生效。

---

## 10. t13 复核返工：CORE-11（面板 `present` 恒 true + 缺 `type`/`startedAt`）

> 任务 **t19**（返工），起因：verifier 在 `t13` 复核中指出 CORE-11 只修了一半。
> 写域：`mindcraft/src/agent/mindserver_proxy.js`（+ 本节）。
> 未改：`mindcraft/src/agent/tasks/tasks.js`（`this.task_id` 那一半已被前一轮修好）。

### 10.1 复核结论成立：这是**两个独立根因**，前一轮只修了其中一个

| 根因 | 位置 | 前一轮 | 本轮 |
|---|---|---|---|
| `Task` 构造函数从未赋 `this.task_id` ⇒ 面板 `name` 恒 null、`resetHellsKitchenProgress()` 死代码 | `tasks.js:282` | ✅ 已修 | 不动 |
| `present` 用 `agent.task ?` 判断 ⇒ **恒 true**（`agent.task` 在 `agent.js:425` **无条件**创建） | `mindserver_proxy.js:339`（旧） | ❌ 仍是坏的 | ✅ 本轮修 |

为什么 `present` 恒 true：`agent.js:425` 的 `this.task = new Task(this, settings.task, taskStart)` 是**无条件**执行的
（`settings.task` 为空也建对象）；而"有没有任务在跑"的真正状态是 `task.data` ——
`tasks.js:316` 只在 `task_data` 非空时才 `this.data = task_data`，否则 `data` 保持 `null`（构造函数 `:269`）。

### 10.2 修法：唯一判据抽成 helper

`mindserver_proxy.js:409` 新增 `_taskStateOf(agent)`，回调处 `task: this._taskStateOf(agent)`（`:339`）：

```js
_taskStateOf(agent) {
    const task = agent?.task;
    const data = task?.data ?? null;
    const present = !!data;
    return {
        present,
        name: present ? (task?.task_id ?? null) : null,
        type: present ? (data?.type ?? task?.task_type ?? null) : null,
        startedAt: (present && Number.isFinite(task?.taskStartTime)) ? task.taskStartTime : null,
    };
}
```

口径逐条：

1. **`present = !!task?.data`** —— 报告 §3.2 的原口径「当前有没有正在跑的任务」。
2. **`type`** = `data.type`（= `task.task_type`，`tasks.js:317` 是同一个值；`data.type` 缺失时退回 `task_type`）。
3. **`startedAt`** = `task.taskStartTime`，且 **只在 `Number.isFinite` 时给数字，否则 `null`**。
   - 语义诚实边界：`taskStartTime` 只在 `Task` 构造时赋值（或从存档 `taskStart` 恢复），
     `setAgentGoal()` **不会**重设它。所以它的准确含义是"这轮 agent 启动/恢复时记录的任务起始时刻"，
     而不是"每个新任务重开一次计时"。**拿不到就 null，绝不用 `Date.now()` 伪造一个"刚刚开始"。**
   - 另：`data` 为空时 `task_id` 可能还留着上一单的名字，所以 `present=false` 时 `name` 也一律给 `null`，
     避免面板把"上一单的名字"当成"当前任务"。
4. **判据只在一处**：全文件对"有没有任务"的赋值只有 `present = !!data` 这一行（源码级断言见 §10.3 ⑥），
   `get-task-state` 回调只做 `task: this._taskStateOf(agent)`，不再自带一套三元表达式。

### 10.3 验证

**一次性脚本** `mindcraft/tmp/core11_task_state_probe.mjs`（16/16 通过）：

```
PASS ① 无 task ⇒ present=false 且三个字段全 null  {"present":false,"name":null,"type":null,"startedAt":null}
PASS ①b agent 为 undefined 也不炸（present=false）
PASS ② 有 task 但 data 为空 ⇒ present=false（原来恒 true 的破点已修）
PASS ②b data 为空时 name/type/startedAt 全 null
PASS ②c data 为空时不再把上一单的 task_id 当"当前任务"
PASS ③ 有 task 且有 data ⇒ present=true
PASS ③b name = task.task_id  build_house_001
PASS ③c type = task.data.type  construction
PASS ③d startedAt = task.taskStartTime（真值，不伪造）  1700000123456
PASS ④ taskStartTime 缺失 ⇒ startedAt=null（不伪造）
PASS ④ taskStartTime null ⇒ startedAt=null（不伪造）
PASS ④ taskStartTime NaN ⇒ startedAt=null（不伪造）
PASS ④ taskStartTime 字符串 ⇒ startedAt=null（不伪造）
PASS ⑤ data 里没 type 时退回 task_type（同一来源的两个名字）  techtree
PASS ⑥ "有没有任务"的判据只在一处（present 赋值仅 1 处）  count=1
PASS ⑥b get-task-state 回调里走同一个 helper（没有第二套判据）
```

**门禁**（均在 `mindcraft/` 目录下跑）：

| 命令 | 结果 |
|---|---|
| `node --check src/agent/mindserver_proxy.js` | 通过 |
| `npx eslint src/agent/mindserver_proxy.js` | 0 输出 / exit 0 |
| `node tools/lint_hard.mjs` | `no-undef = 0 · no-floating-promise = 0（190 文件）` |
| `node tools/unit_all.mjs` | **165/165 脚本通过，5 跳过** |

### 10.4 前端契约（留给 web-app 的可选增量，未在本轮改）

`web/src/views/DebugView.vue:154` 读的是 `task?.present` 与 `task?.name` —— 本轮两字段语义变正确
（`present` 不再恒 true），**不需要前端改动**即可恢复正常显示。
新增的 `type` / `startedAt` 是**纯增量字段**，前端目前未读；若要显示"跑了多久"，
在 `DebugView.vue` 里用 `startedAt` 算即可（`startedAt === null` 时必须显示"—"而不是算成 1970 年）。
`web/src/api/types.ts` 的 task 形状若要保持手抄同步，可加 `type?: string | null; startedAt?: number | null`（可选，不阻塞）。

---

## 11. P3 service 双形态：选择器 + remote 骨架（2026-11-16）

> 任务：`t5 P3 service 双形态：选择器 + remote 骨架`（任务书 `docs/arch/tasks/p3-dual-form.md`，前置 t1 P0）
> 执行者：dual-form-owner · attempt `cc9ec6ab-347d-4c65-99d7-3aa82eb9dde3`
> 写域：`mindcraft/src/{service,logic}/**`、`mindcraft/tools/deploy_*.mjs`、`mindcraft/src/mindcraft/mindcraft.js`（单点接线）、`mindcraft/src/{service,logic}/_README.md`、本文件
> 口径：**只加壳不改芯**（不搬 board 业务、不写远程协议）、不新增依赖、local 行为零变化

### 11.1 一句话

把 `config/network.json` 的部署模式接进 service 选择器：启动时**决定一次**形态、按模式注册
`logic/<域>/local.js` 或 `remote.js`、日志打印「当前形态：local/remote」；
配置缺失/非法一律**回落 local + 恰好一行警告**（不阻断启动）；board 域的 remote 骨架给出
**7 条缺失协议清单**，调用即抛 `NotImplementedError`，**不返回空对象**。

### 11.2 形态选择证据（验收 1）

`tools/deploy_probe.mjs` 是"最小启动夹具"：调的就是真实启动入口 `assembleAtStartup()`
（`mindcraft.js` 的 `init()` 里同一函数），只是不建 http/socket。

| 配置 | 启动日志（stdout 实际输出） | 注册的实现 | exit |
|---|---|---|---|
| `{"deployment":{"mode":"local"}}` | `[deploy] 当前形态：local（来源：config；实现：board/local, connection/local, terrain/local）` | 全 local | 0 |
| `{"deployment":{"mode":"remote"}}` | `[deploy] 当前形态：remote（来源：config；实现：board/remote, connection/remote, terrain/remote）` | 全 remote | 0 |

**形态运行中不变**：`assembleAtStartup()` 记忆化 —— 已装配后再次调用返回**同一对象**、不重读配置、
不重复注册（`deploy_mode_unit` 用例 ④ 断言 `r3 === r2` 且无新日志）。装配注入的 `deps` 被 `Object.freeze`。

### 11.3 remote 缺失协议清单（验收 3，`logic/board/remote.js` 的 `MISSING_PROTOCOL`）

调用 `board.listJobs` / `board.countJobs` **同步抛** `NotImplementedError`（`code=NOT_IMPLEMENTED`），
消息首行为 `board/remote.listJobs 尚未实现：board/remote.listJobs 缺少以下协议能力（均未定义，不得凭空编造）：`，
随后逐条列出（每条带稳定 `id` 供诊断/文档引用）：

| # | id | 需要什么 | 为什么非它不可（摘要） |
|---|---|---|---|
| 1 | `list` | 列表查询端点（state/assignee 过滤 + 分页游标） | 远程必须一次往返拿同一批；无游标只能全量拉 |
| 2 | `get` | 单条读取端点（按 job id） | 续租/完成前要用服务端最新状态校验归属 |
| 3 | `counts` | 按状态计数端点（与列表同一快照） | 两次独立请求在并发领活时给出互相矛盾的画面 |
| 4 | `subscribe` | 变更订阅通道（WS/SSE 推 `board:changed`） | 跨机没订阅只能轮询：延迟上限与机器数线性放大负载 |
| 5 | `lease-clock` | 租约的**服务端时钟**语义 | 本地判"谁先抢到"靠本机钟；跨机时钟偏移会让结果取决于谁的钟快 |
| 6 | `auth` | 鉴权与身份（谁能读写哪块板） | local 的"同机=同一人"假设在远程不成立 |
| 7 | `offline` | 断线语义（租约保持到过期？立即释放？） | 否则"两头都以为自己在做同一张单" |

**没有静默返回空对象**：单测断言 `listJobs` 抛错时返回值 `=== undefined`（不是 `[]`/`{items:[]}`），
且消息含全部 7 条的 `need` 文本与 `[id]` 标记 —— 否则上层会把"没接上"当成"板是空的"。

### 11.4 配置回落三例输出（验收 4，均为 exit 0）

| 例 | 输入 | stdout | stderr（**各恰好一行**） |
|---|---|---|---|
| ① 无文件 | `--network-config tmp/no-such-dir/network.json` | `当前形态：local（来源：default）` | `找不到 …no-such-dir/network.json ⇒ 按默认形态（local）处理` |
| ② 空对象 | `--network-config tmp/net-empty.json`（`{}`） | `当前形态：local（来源：default）` | `未设置部署形态（config/network.json 无 deployment.mode，环境变量 MINDCRAFT_DEPLOY_MODE 也未设置）⇒ 回落 local…` |
| ③ `mode:"xxx"` | `--network-config tmp/net-bad.json` | `当前形态：local（来源：default）` | `config/network.json 的 deployment.mode 非法："xxx"（只接受 "local" 或 "remote"）⇒ 已回落 local；请改正该字段` |

第四例（仓库真实 `config/network.json`，当前无 `deployment` 字段）同样 `local / 来源=default` + 一行警告 ——
**与改造前的实际形态一致**，所以现有用户感知不到变化。

★ 口径变化（写清以免当成回归）：P3 起 **配置/环境变量非法 ⇒ 回落 + 警告**（原来直接抛）。
显式传入的 `mode` 非法**仍然抛** —— 那是代码/自测入参，静默回落会造成"以为测了 remote 实际测了 local"的假通过。

### 11.5 门禁与验证（均在 `mindcraft/` 下实跑）

| 命令 | 结果 |
|---|---|
| `node tools/deploy_mode_unit.mjs` | **17/17 通过**（判据/回落三例/两形态注册/启动日志/运行中不变/remote 抛错/清单可枚举/local 零变化/优先级/矛盾告警/deps 冻结/启动接线） |
| `node tools/unit_all.mjs`（14:00，我的改动落地后**首次**全跑） | **165/166 脚本通过，5 跳过**；唯一失败 `web_dist_manifest_unit`（见 11.6，与本单无关） |
| `node tools/unit_all.mjs`（14:12，收尾复跑） | **154/166**；新增失败 11 条全部来自**并行同学正在改的文件**（见 11.7，与本单无关） |
| `node scripts/tests/ops-regression.mjs` | **ALL PASS: 194 passed, 0 failed** |
| `npm run lint`（`eslint src main.js`） | 0 problems / exit 0 |
| `node tools/lint_hard.mjs` | `no-undef = 0 · no-floating-promise = 0（219 文件）` |
| `node tools/lint_ratchet.mjs` | tools/ 272 ≤ 272、src/ 0 ≤ 0（新增文件未抬高基线） |
| `node --check`（7 个改动/新增文件） | 全通过 |
| 与我的写域/接线直接相关的三条既有门禁 | `control_plane_guard_unit` 73 用例 ✅、`module_cycle_unit` 30 用例 ✅（都 import/读 `mindcraft.js`：证明我加的 import 与 init 接线没引入环或破坏守卫）、`deploy_mode_unit` 17 用例 ✅ |

### 11.6 一条**与本单无关**的既有失败（如实登记，未修）

`web_dist_manifest_unit` 的「产物绑定的源码指纹与当前 web/src 一致」失败：
`MANIFEST.json` 记录 `sha256:5d031d03…`（`generatedAt=2026-11-16T05:13:37Z`），当前 `web/src` 指纹 `sha256:1f23989a…`。
证据指向**并行推进的前端改动**（`git status` 显示 `web/src/api/types.ts`、`web/src/api/types.gen.ts`、
`web/src/stores/{agents,terrain}.ts`、`web/src/components/StatusCard.vue` 均被修改，
`types.gen.ts` mtime `2026-11-16 13:23`，晚于产物生成时间）。

本单**一个 web/ 文件都没碰**（写域不含 web），且重建产物属于 P4「前端接入生成类型」的工作，
故按"不越界"原则不在此修。→ 给 P4/收尾的口径：`cd web && npm ci && npm run build && node ../mindcraft/tools/sync_web_dist.mjs` 后该门禁即回绿。

### 11.7 收尾复跑时新增的 11 条失败：全部来自并行改造（不是我引入的）

14:12 的复跑里 `unit_all` 变成 154/166。逐条核对失败**判据所指向的文件**，全部落在其他成员的写域：

| 失败脚本 | 失败判据指向 | 归属 |
|---|---|---|
| `sec_review_unit`（A6/A6c/C6）、`identity_binding_unit`（D1/D1b/D1b2）、`wiring_events_read_unit`（H1/H2）、`wiring_federation_unit`（G1）、`mindserver_gate_unit`、`people_recovery_unit` | `src/mindcraft/mindserver.js` 里"某个 socket 事件是否注册/是否委托给模块" | **P1 controller 拆分**（该文件 mtime `14:11:03`，就在复跑前 1 分钟内被改；handler 正被搬进 `controller/`） |
| `board_lease_expire_unit`（⑧-b：`UPDATE … assignee=NULL` 已不在 board_store 里）、`board_orphan_parent_unit`、`board_transition_guard_unit`、`board_open_*` 相关 | `src/agent/library/board_store.js` 的 SQL 位置 | **P2 dao 收口**（该文件 mtime `14:09:23`，SQL 正被搬进 `dao/`） |
| `proc_lifecycle_unit`（"shutdown 事件走 shutdownOnce"）、`prompter_path_unit` | 同上，`mindserver.js` 的文本结构 | P1 |

**为什么这些不是我的**：我的写域是 `src/{service,logic}/**` + `tools/deploy_*.mjs` + `mindcraft.js` 里的一行接线；
上述判据一个都没读这些文件。反向证据：三条**读/import `mindcraft.js`** 的既有门禁（`control_plane_guard_unit` 73、
`module_cycle_unit` 30、以及本单 `deploy_mode_unit` 17）在 14:12 的同一跑里**全绿** ——
如果我的接线引入环或破坏守卫，红的会是它们，而不是"handler 在哪注册"。

### 11.8 改动文件

| 文件 | 性质 |
|---|---|
| `src/logic/assemble.js` | 改：非法/缺失配置回落 local + 单行警告；`networkConfigUrl` 夹具入口；`assembleAtStartup()`/`currentDeployment()`/`formatDeploymentLine()`；deps 冻结 |
| `src/logic/board/remote.js` | 改：`MISSING_PROTOCOL` 7 条清单 + `describeMissingProtocol()`；所有方法抛错且消息含清单 |
| `src/service/deployment.js` | 新：形态判据（`DEPLOYMENT_MODES`/`DEPLOYMENT_SOURCES`/`isDeploymentMode`，委托 api 的 zod 枚举为单一真源） |
| `src/service/index.js` | 改：出口再导出上述判据（"选择器的判据部分"） |
| `src/mindcraft/mindcraft.js` | 改：`init()` 里一行 `assembleAtStartup()`（启动路径，不抛） |
| `tools/deploy_mode_unit.mjs` | 新：16 用例（自动纳入 `unit_all`，零登记） |
| `tools/deploy_probe.mjs` | 新：启动夹具（`--network-config/--mode/--json/--missing-protocol`） |
| `src/{service,logic}/_README.md` | 改：把"非法值直接抛"的旧口径改成"回落 + 警告"，并登记新文件/现状 |

### 11.9 残余风险 / 明确没做

- **远程实现仍不可用**（设计如此）：remote 形态下 `board.*` / `connection.connect` / `terrain.stat` 全部抛 `NotImplementedError`。
  切到 remote 前必须先有协议决策（ADR-0002 §远程形态）；本轮**没有**编造任何端点参数、鉴权方案或重试策略。
- **`config/network.json` 尚未加入 `deployment` 字段**：因此真实启动仍走 default(local)。
  加字段即可切换（`{"deployment":{"mode":"remote"}}`），但切过去之前请确认能接受"调用即抛"。
- 只把 board 一个域做成了带清单的 remote 骨架；terrain/connection 的 remote 仍是旧占位文案（不在本轮范围，避免一次改三个域）。
- `ServiceNotRegisteredError` 仍是"装配没做"的唯一信号；启动版装配失败只警告不退出，靠它在下游暴露（有意：可用性优先）。


## 12. P1 controller 拆分（move-only，2026-11-16）

> 依据：`docs/arch/tasks/p1-controller.md` + `docs/arch/00-分层设计.md` §2/§3/§8、ADR-0002。
> 一句话：`mindserver.js` 里 33 个字面 socket 事件 + 10 个 `fedOn` + 4 个 `diagRelay` 共 47 个事件处理器，
> 按域搬到 `src/controller/*.js`，**正文一个字节都没改**；`mindserver.js` 只剩 HTTP/socket.io 装配 + 逐域注册。

### 12.1 为什么必须"先注入、再搬家"

`src/controller/**` **不许** import 历史目录（eslint `no-restricted-imports` 的 `../mindcraft/**` 一条，
见 ADR-0002），而 `src/**` 全仓**不许有环**（`tools/module_cycle_unit.mjs` 静态门禁）。
两条合起来意味着：controller 若 `import { takeToken } from '../mindcraft/mindserver.js'`，
既是跨层违规、又和「mindserver 要 import controller」凑成环。

所以拆法是**依赖注入**：装配点每条连接建一份 `controllerDeps`（73 个键），
controller 用 `const { … } = deps;` 取用 —— 这样处理器正文可以**逐字不动**，
而这一层又天然能用假 deps 离线驱动。每域只声明它**真正用到**的名字（多一个都会被
`no-unused-vars` 抓出来）。

### 12.2 域划分与产出

| controller | 负责事件 | 拆前行区间（mindserver.js） |
|---|---|---|
| `system_controller.js` | `get-profiles` `get-profile` | 2452-2461 |
| `session.js`（每连接小工具工厂，非事件注册器） | —（产出 `isPanelConnection`/`requirePanel`/`knownAgent`/`ackFn`） | 2479-2530 |
| `identity_controller.js` | `identity-status` `identity-issue-code` `identity-unbind` `identity-recovery-issue` `identity-recovery-revoke` `identity-avatar-relink` | 2463-2477 + 2532-2761 |
| `federation_controller.js` | `federation:*`(8) `events:since` `events:stats` | 2763-2790 |
| `server_controller.js` | `server-status` `server-start` `server-stop` `server-log` `shutdown` | 2792-2827 + 3288-3352 |
| `agents_controller.js` | `create-agent` `get-settings` `set-agent-settings` `restart-agent` `stop-agent` `start-agent` `destroy-agent` `stop-all-agents` `listen-to-agents` | 2829-2977 + 3130-3286 + 3403-3419 |
| `channel_controller.js` | `connect-agent-process` `login-agent` `disconnect` `chat-message`（+ `bindAgentChannel`） | 2979-3128 |
| `messaging_controller.js` | `send-message` `bot-output` `get-output` `agent-event` | 3354-3401 |
| `relay_controller.js` | `request-map` `request-terrain` `get-events` `clear-events` `get-task-state` `get-memory`（原 `registerMapRelay` 整体搬入） | 3776-3875（+ `relayedSockets` 3624-3625） |

两条"跟随代码走"的状态（**同名、同初值，声明位置改到新家**）：
`curAgentName`（→ `channel_controller.js`，原 2445）、`taskModeShutdownFired`（→ `server_controller.js`，原 879）。
除这两处外**没有任何**处理器会写外部变量 —— 这点用脚本核过（迁移区间里对非局部名的裸赋值只有这 2 处）。

### 12.3 逐字节等价证明（**这是本单的核心证据**）

方法：按行区间从**拆分前**的文件切片 → 在搬运后的 controller 里 `includes()` 命中（命中即逐字节相等，
含注释/空行/缩进）→ 同时该切片必须**不再**出现在新 `mindserver.js` 里（真搬走，不是复制留底）。

| 域文件 | 原行区间 | 行数 | 搬后 sha256(前16) | 逐字节命中 | 原处已删 |
|---|---|---|---|---|---|
| `system_controller.js` | 2452-2461 | 10 | `7f4a70dcd99b3a5e` | ✓ | ✓ |
| `session.js` | 2479-2530 | 52 | `e5b746f7d95381b9` | ✓ | ✓ |
| `identity_controller.js` | 2463-2477 | 15 | `74637acfc8ed4c77` | ✓ | ✓ |
| `identity_controller.js` | 2532-2761 | 230 | `f03cb1318d030c86` | ✓ | ✓ |
| `federation_controller.js` | 2763-2790 | 28 | `01705ac3dd1ad2c7` | ✓ | ✓ |
| `server_controller.js` | 2792-2827 | 36 | `89c4e54d51f7b5cc` | ✓ | ✓ |
| `server_controller.js` | 3288-3352 | 65 | `b16ecac37b5dcf23` | ✓ | ✓ |
| `agents_controller.js` | 2829-2977 | 149 | `cc8a3e591d9f5eac` | ✓ | ✓ |
| `agents_controller.js` | 3130-3286 | 157 | `52bf23ecb8e563b2` | ✓ | ✓ |
| `agents_controller.js` | 3403-3419 | 17 | `691a4254825fb495` | ✓ | ✓ |
| `channel_controller.js` | 2979-3128 | 150 | `7c38821b81c4907f` | ✓ | ✓ |
| `messaging_controller.js` | 3354-3401 | 48 | `39f04e84c4417ef0` | ✓ | ✓ |
| `relay_controller.js` | 3776-3875 | 100 | `d1caab5884f021fb` | ✓ | ✓ |

守恒对账：
- `socket.on(` 出现次数 **40 = 40**（拆前 40；拆后 `mindserver.js` 6（其中 5 处是注释、1 处是
  `registerIdempotentControl` 包装器实现）+ controller 34）。
- 字面事件名 **0 丢失**；`fedOn` 事件 **10 个 0 丢失**；`diagRelay` 事件 **4 个 0 丢失**。

**为什么 controller 里有个裸块 `{ … }`**：搬过来的正文在 `io.on('connection')` 里是 8 空格缩进，
裸块让它保持原缩进 ⇒ 与拆分前**逐字节**可比。不要"顺手"缩进成 4 空格，那会让本节证据失效
（每个文件头部注释里也写了这条）。

### 12.4 注入正确性的静态证明链（防"某条分支才炸"）

单测绝大多数是读源码/纯函数，**不会**执行 `server-start`、`shutdown` 这类 handler。
所以注入漏一个名字 = 运行期 ReferenceError 且测试看不见。用三层机器判据堵住：

1. **eslint `no-undef`**（`npx eslint src/controller src/mindcraft/mindserver.js`）：
   controller 里任何**没被声明**的自由标识符都会报错 ⇒ 证明"用到的名字都拿得到"。
   实际抓到 1 个真漏：`readServerOnlineMode`（导入语句里它和一行注释同一个逗号片段，
   第一版脚本把整段跳过了）—— 已修，修完 0 problems。
2. **注入对账脚本**：controller 里 `const { a, b } = deps;` 的每个名字，必须出现在
   `mindserver.js` 的 `controllerDeps` 字面量里（或来自 `createSession` / 本文件模块级状态）。
   实测 73 个键全覆盖，0 缺失。
3. **启动冒烟**（真起 server + 真连 socket.io-client，每域至少打一发）：13/13 通过 ——
   控制面起得来、面板握手成功、`get-profiles`/`identity-status`/`federation-status`/`server-status`/
   `get-settings`/`listen-to-agents`/`get-output`/`request-terrain`/`login-agent` 各回正常或**可读拒绝**、
   1 Hz 轮询在跑、全程无未捕获异常/未处理拒绝。

另外 `node --check` 对 10 个改动文件全过。

### 12.5 验收实跑结果（2026-11-16 14:40 左右，最终）

- `cd mindcraft && npx eslint src` ⇒ **0 problems**（整仓，不只本单文件）。
- `cd mindcraft && node tools/unit_all.mjs` ⇒ **165/166 通过（5 跳过）**，唯一红是 `web_dist_manifest_unit`。
- 根仓 `node scripts/tests/ops-regression.mjs` ⇒ **ALL PASS: 194 passed, 0 failed**（与拆分前一致）。
- `node --check` × 10 个改动文件 ⇒ 全过。
- 启动冒烟（真起 server + 真连 socket.io-client，每域至少一发）⇒ **13/13**，无未捕获异常。

**唯一红：`web_dist_manifest_unit`（不是本单引入，也不在本单范围）**

| 红 | 原因 | 证据 |
|---|---|---|
| `web_dist_manifest_unit` | web 侧另一单改了 `web/src/**`（`types.gen.ts` / `stores/*` / 组件等）但**没重建** `web-dist` 产物，源码指纹对不上 | 报 `清单=sha256:5d031d0… 当前=sha256:1f23989…`；`git status` 里 `web/src/**` 有他人改动，`mindcraft/web-dist/**` 无改动；本单**未碰** `web/` 任何文件 |

修它需要 `cd web && npm ci && npm run build && node ../mindcraft/tools/sync_web_dist.mjs`
（属 web 那一单的收尾，不是 P1 的活；本轮**没有**替别人重建产物）。

**过程中的两次计数变化（留痕，避免后来者困惑）**

1. 拆分开始时的基线（13:52 实测）是 `164/165`，唯一红就是 `web_dist_manifest_unit`。
2. 我改完中间态时曾出现 `162/166`：其中 `board_lease_expire_unit` / `board_transition_guard_unit` /
   `board_orphan_parent_unit` 三条红，是**同一时刻** P2 dao 收口那位把 board SQL 搬进 `src/dao/board.js`
   但测试还没跟上造成的（三者都不读 `mindserver.js` / `src/controller/**`，可确证与本单无关）。
   等对方把测试跟上之后复跑即恢复绿色 —— 最终跑分已无这三条。
3. 总数 `165 → 166` 是期间 `tools/` 新增了 `*_unit.mjs`（`unit_all` 自动纳入，零登记），不是本单加的。

**结论**：本单**没有新增任何红**；除 web 产物重建那条外部红以外，全绿。

### 12.6 本单改过的测试（为什么必须改，改了哪些）

任务书原文：「`socket.on('<event>'` 的**字面锚点**：…要么保持 `socket.on` 原样，要么**同步改测试并说明**」。
保持原样在这里等于"不搬"（锚点抽查的就是 handler 体内），所以按第二条办：**判据（正则/语义）一字未改，
只把抽查对象从 `mindserver.js` 换成该事件现在的归属文件**；凡"必须证明在握手门后"的，
改成对**装配关系**断言（注册调用落在 `io.on('connection')` 回调体内）—— 语义等价，且比原来更严。

| 测试 | 改动 |
|---|---|
| `control_plane_guard_unit.mjs` | E1/E1b/E2/E2b/E3/E3b/E6 → `agents_controller`；E5/E5b → `channel_controller`；D1b 的 `relayedSockets` → `relay_controller`；E7 仍留 `mindserver`（实现 `readProfilesList` 没搬）+ 新增"handler 委托到它"的判据；**新增 E15**：八个域注册调用都在 `io.on('connection')` 之后 |
| `control_plane_r6_unit.mjs` | C2/C2b → `channel`；C3/C3b/C4/C4b/C12 → `agents`；C13/D5 → `identity`；C6 的 `mutateStoreFile` 计数改成 ms+identity+channel 合计（定义在 ms，3 个调用点随 handler 走） |
| `identity_binding_unit.mjs` | D1/D1b/D1b2 → `identity`；D2 → `channel`（作废码在 `disconnect` 里）；D3 改成"事件在 identity + 由 `io.on('connection')` 里的注册调用装上" |
| `mindserver_gate_unit.mjs` | D4 四个事件 → 各自的域文件 **且** 对应的 `registerXController(socket, controllerDeps)` 在 `io.on('connection')` 之后；D5/D6/D7 → `agents` |
| `sec_review_unit.mjs` | A6 → `messaging`；A6c → `channel`；C6 → `system` |
| `people_recovery_unit.mjs` | R12 系列 → `identity` |
| `wiring_federation_unit.mjs` | G1/G2/G3 → `federation`（**新增 G1b**：该域由 `io.on('connection')` 里的注册调用装上）；G5 的 `recordIdentityEvent` 行首判据 → `identity`；G6（"没有把返回值当业务判据"的反向断言）改成三份源码合并查 |
| `wiring_events_read_unit.mjs` | H1/H2 → `federation` |
| `proc_lifecycle_unit.mjs` | "shutdown 走 shutdownOnce" → `server_controller` |
| `prompter_path_unit.mjs` | create-agent 的名字校验顺序 → `agents_controller` |

**没有动的**：`board_*`、`web_dist_manifest`、`module_cycle_unit`、`dockerignore_coverage_unit` 等。
`unit_all` 总数从 165 涨到 166 是别人新增的 `*_unit.mjs` 自动纳入，不是本单加的。

### 12.7 没搬的部分与原因（本单交付边界）

| 留在 `mindserver.js` 的东西 | 为什么（有意） |
|---|---|
| **9 个 HTTP 路由**：`attachVaultApi`（7 条 `/api/vault/*`）、`attachConfigApi`（2 条 `/api/config`），以及 `/assets/item/:agent/:name.png`、`/console` 静态与 SPA 回退 | 任务书的域表是"socket handler 按域"，没点名 HTTP；保管库/配置的路由各自带**解锁门/confirm 门/CAS 回滚**，搬它们要连 `createUnlockLimiter`/`createConcurrencyGate` 的装配时序一起搬 —— 属于下一张单（更适合跟 P2/契约层一起做）。**不许**为了"目录好看"顺手搬。 |
| `broadcastStates` / `startStatePolling` / `stopStatePolling` / `agentsStatusUpdate` / `addListener` / `removeListener` / `stateFingerprintOf` | **出站**广播与 1 Hz 轮询的表本身是模块级状态（`listenerInterval`/`lastStateFingerprint`），且被单测直接驱动。它们不是"入站协议适配"，是控制面的推送机制。 |
| `takeToken` / `rateSubjectOf` / `RATE_BUCKETS` / `IDEMPOTENT_ACKS` / `idempotentHandler` / `registerIdempotentControl` / `parseControlArgs` | 横切：限流与幂等表。任务书要求"限流/幂等/连接表/广播的位置与调用顺序保持原样"——它们留在装配点、以**注入**方式被 handler 调用，调用点文本未变。 |
| `claimAgentChannel` / `installCrashGuards` / `credentialAgent` / `issueAgentToken` / `revokeAgentToken` / 通道与凭据实现 | 同样是"模块级能力 + 单测直接 import"的既有出口（`control_plane_guard_unit` 直接驱动它们）。搬走会让单测变成跨层 import。 |
| 身份/人表/联邦/events 的**实现函数**（`readProfilesList`、`previewStatus`、`federationIssueGrant`、`readEventsSince` …） | 本单只搬"协议适配那段"；实现仍在原处，controller 通过 deps 调用。真正的下沉是 P2（dao）/P3（logic）。 |
| 启动顺序、token 文件与 ACL 收口、端口/主机判定、关停入口 `shutdownOnce`、启动自检告警 | 装配与启动器职责，本来就应该留在入口。 |

`mindserver.js`：**3908 → 2949 行**（-959）。仍保留 2031-2419 的 HTTP/socket.io 装配、启动自检与
`attachVaultApi`/`attachConfigApi` 实现。

### 12.8 发现但**本轮不修**的问题（记台账，留给后续单）

1. **`send-message` handler 在源码里是 TAB 缩进**（拆前 3354 行起就是）。为守住"逐字节"，原样搬进了
   `messaging_controller.js` —— 那里现在有一段 TAB 缩进的代码，看着别扭但不是本单能改的（改了就没有等价性证明了）。
2. **`agentsStatusUpdate()` 无参调用**（`create-agent` 成功后、`stop-all-agents` 里）：无参时回落到
   `io.emit(...)` 全量广播，语义上没问题但读起来像漏参。既有行为，未改。
3. **`relay_controller.js` 里 4 个 `diagRelay` 事件（get-events/clear-events/get-task-state/get-memory）
   和地图/地形共处一个文件**：因为它们在原 `registerMapRelay` 里共用**同一道面板门 + 每 socket 只注册一次的幂等**
   （`relayedSockets`）。拆成两个文件就得复制闸门或再抽一层 = 改逻辑，所以整体搬、在文件头写清。
4. **`registerIdempotentControl` 无人调用**（拆前就只在测试/新代码用）。本单没动，也未删。
5. **`server_controller` 的 `shutdown` 依赖 `shutdownOnce` 注入**：这是 `createMindServer` 内层的
   `let __shuttingDown` 闭包，未来若把 shutdown 逻辑再下沉，应改成显式的生命周期对象。

### 12.9 回退方法

本单只动两类文件，回退干净：
- 新增：`src/controller/{system,session,identity,federation,server,agents,channel,messaging,relay}*.js`（9 个新文件）。
- 修改：`src/mindcraft/mindserver.js`（并删掉 `taskModeShutdownFired`/`curAgentName` 两处声明与 `relay` 相关搬迁）。
- 测试改动见 §12.6（10 个文件，判据未变）。

`git checkout -- src/mindcraft/mindserver.js && rm src/controller/{…}.js` 即回到拆分前；
测试改动可一并 `git checkout`（它们是"对象跟随"，不依赖新结构就能跑回去）。

## 12. P2 dao 收口（board 域，2026-11-16）

### 12.1 一句话

board 域 SQL 从 `src/agent/library/board_store.js`（2933 行 / 88 处 `db.prepare|db.exec` 调用点）
**搬进** `src/dao/board.js`（877 行）；`board_store.js` 只保留业务判断与事务边界，
**对外 69 个导出一个没变**（逐名比对：`MISSING=0 / ADDED=0`），所以所有调用方零改动。

### 12.2 什么时候搬的（一次一类，每类一验）

| 阶段 | 搬的语句类 | 搬完后实测 |
|---|---|---|
| 1 | **read**：`SELECT …`（任务/子单/候选/预约/共享/队伍） | SQL 集合哈希 + 行为指纹 + TRACE **与基线逐字相同**；board001/002/003/b3 全绿 |
| 2 | **write**：`INSERT/UPDATE/DELETE`（含动态 SET/WHERE 片段） | 同上（三哈希仍相同）；四组 board 用例全绿 |
| 3 | **schema**：`SCHEMA`、`PRAGMA`、`ALTER TABLE`、去重迁移、`BEGIN/COMMIT/ROLLBACK` | 同上；含"老库缺列 + claims 重复 key"迁移场景 |

每阶段都在**同一份夹具**上复跑，任何一次哈希变化都会当场暴露（见 12.4）。

### 12.3 迁移清单（搬了什么、搬到哪）

| 组 | 从 `board_store.js` 的原位置 | 到 `dao/board.js` 的入口 | 条数 |
|---|---|---|---|
| 结构 | `const SCHEMA`、`jobColumnDefs`、`ensureClaimsUniqueKey`、`migrateBoardSchema`、`applyTuningPragmas`、`proveBoardCorruption`、`runInImmediateTx` | `BOARD_SCHEMA`、`jobColumnDefs`、`duplicateClaimKeys`/`claimRowidsForKey`/`deleteClaimByRowid`/`dropLegacyClaimsKeyIndex`/`ensureUniqueClaimsKeyIndex`、`claimsTableExists`/`jobsTableExists`/`readUserVersionRow`/`writeUserVersion`/`jobTableInfoRows`/`addJobColumn`、`setJournalModeWal`/`setBusyTimeout`、`quickCheckRows`、`beginImmediate`/`commit`/`rollback` | 24 |
| jobs 读 | `getJob`、`listJobs`、`countOpenJobs`、`countJobs`、`claimFor` 候选、`expireLeases` 扫描、`reopenOrphanBlocked`、`reopenBlockedWithSatisfiedDeps`、`convergeOrphanParents`、`depDead`、`sweepDeadDepJobs`、`blockOrphanParents`、`rollupParent` | `selectJobById`、`selectJobRows`、`countOpenJobsRow`、`countAllJobsRow`/`countJobsByStateRow`、`selectClaimCandidates`、`selectExpiredLeaseIds`、`selectBlockedJobIdsNewestFirst`、`selectBlockedJobIds`/`selectBlockedChildIds`、`selectOrphanParentIds`/`selectChildIdStates`/`selectChildStates`、`selectJobIdStates`、`selectReadyWithDepsIds`、`selectOrphanParentCandidateIds`、`selectChildRows` | 18 |
| jobs 写 | `insertJobRow`、`convergeIfSatisfied` 的 UPDATE、`claimFor` 的原子 UPDATE、`heartbeat`、`finish`、`expireLeases`、`setState`、`updateJob` | `insertJobRow`、`convergeJobToDone`、`claimJobRow`、`heartbeatJobRow`、`finishJobRow`、`expireLeaseRow`、`setJobStateRow`、`patchJobRow` | 8 |
| 预约 | `reserve` 冲突查询/upsert、`release`、`expireClaims`、`renewClaims`、`listClaims` | `selectLiveClaims`/`upsertClaimRows`/`upsertClaimRow`、`deleteClaimByKey`/`deleteClaimsOfJob`、`selectExpiredClaimKeys`/`deleteExpiredClaims`、`renewClaimsOfJob`/`renewClaimsOfJobForOwner`、`selectClaimsOfJob`/`selectAllClaims` | 11 |
| 共享 | `putShared`/`getShared`/`listShared`/`delShared`/`migrateLocalToBoard` 计数 | `upsertSharedRow`、`selectSharedRow`、`selectSharedRowsByKind`/`selectAllSharedRows`、`deleteSharedRow`、`countSharedByKindRow` | 6 |
| 队伍 | `teamOfAvatar`/`createTeam`/`joinTeam`/`leaveTeam`/`listTeams`/`addTeamChest`/`listTeamChest` | `selectTeamOfAvatar`、`selectTeamIdByWorldName`/`insertTeamRow`/`insertTeamMemberRow`/`selectTeamById`、`selectTeamByIdInWorld`/`selectTeamByWorldName`、`deleteTeamMemberRow`/`selectTeamMembers`/`deleteTeamChestsOfTeam`/`deleteTeamRow`/`updateTeamMemberRole`、`selectTeamsByWorld`/`countTeamChestsRow`、`selectTeamChestDup`/`insertTeamChestRow`/`selectTeamChests` | 18 |
| 守卫片段 | `attemptGuardSql` 的 SQL 文本、`leaseGuard`/`stateGuard` 字面量 | `attemptGuard()`、`LEASE_OWNER_GUARD`、`STATE_GUARD` | 3 |

搬后 `board_store.js` 里 `db.prepare(`/`db.exec(` **代码级为 0 处**（唯一残留是 docblock 里引用历史代码的一句注释）。

### 12.4 行为等价（指纹，逐字相同）

同一份夹具、96 步剧本（建库→加单→认领→心跳→收尾→产出账→状态机→预约→拆单/收敛/幽灵父单/依赖已死→共享→队伍→老库迁移），
迁移**前后各跑一次**（`--sql-trace` 会记录**实际执行**的每条 SQL）：

| 指标 | 迁移前（HEAD 的 `board_store.js`） | 迁移后 | 结论 |
|---|---|---|---|
| `FINGERPRINT`（全表行 + `user_version` + 租约字段 + 每步返回值，id/时间/临时路径归一化） | `sha256:37e869d71da3a5274e009db7194aabd76e6b3dd9aa5859d82163b5b6ab903b67` | **同上（逐字相同）** | 行为等价 |
| `TRACE`（96 步返回值单独哈希） | `sha256:787322c9c07b93cb9856946a3425ad35890015e5037a91d6b5e495e6239800b0` | **同上** | 返回值等价 |
| `SQLHASH`（321 次执行 / **106 条不同语句**，空白归一化后排序） | `sha256:15b0281687c6748092575adea329af422bef71e219b2711e485bf1e4e6d22ac5` | **同上** | **SQL 文本零变化** |

★ 这三条是**机械证据**，不是"人眼比过 106 条 SQL"。剧本里的 2 条曾抛错（`rollupParent` 传参是我夹具的 bug：
把 `splitByCount` 的返回对象当成了 parent），修好后为 0 抛错 —— 也就是说 `rollupParent`/子单查询
这条路径**确实被执行并被比对过**，不是"没跑到所以看起来一样"。

### 12.5 性能对比（三条热路径）

两种测法都做了，**判据用 A/B**（同进程、同夹具、每轮交替顺序，消除"后跑的那个系统性偏慢"）：

| 热路径 | 迁移前 | 迁移后 | Δ | 结论 |
|---|---|---|---|---|
| 认领扫描（`claimFor`：候选 SELECT + 逐张过滤 + 原子 UPDATE） | 6594.91 µs | 6699.98 µs | **+1.6%** | 噪声内 |
| 认领物品（`reserve` + `release`：`BEGIN IMMEDIATE` + 冲突查询 + upsert） | 2532.31 µs | 2481.95 µs | **−2.0%** | 噪声内 |
| 租约续期（`heartbeat`：读单 + 条件 UPDATE） | 24.88 µs | 23.66 µs | **−4.9%** | 噪声内 |

参考（`board_dao_parity.mjs` 的**跨进程**单次读数，7 轮中位数）：认领扫描 6791→6895 µs（+1.5%）、
认领物品 751→781 µs（+4.0%）、租约续期 1245→1249 µs（+0.3%）。
两个进程先后跑时，后跑的那个受 WAL 增长/机器热噪声影响会偏慢 2~5%，所以这条只作参考，
**不作为判据** —— 这也是为什么要单写 `tools/board_dao_ab.mjs`。

★ 迁移中特意保住的两处性能语义：
① `reserve` 的 upsert 仍是**循环外 `prepare` 一次、循环内 `run` N 次**（`upsertClaimRows`），
   没有退化成"每个 key 都 prepare 一遍"；
② 热路径的语句**没有**新增缓存层 —— 迁移前每条语句都是"用时 prepare"，迁移后完全一致，
   不引入与 `PERF-04`/`PERF-09` 无关的第二套缓存。

### 12.6 明确**没搬**的部分（及原因）

| 留在 `board_store.js` 的 | 为什么不搬 |
|---|---|
| **跨表事务边界**（`reserve` / `mergeSharedChest` / `createTeam` / `joinTeam` / `leaveTeam` / `addTeamChest` 的 `BEGIN IMMEDIATE`…`COMMIT`） | 任务书硬约束："事务边界必须留在原处"。事务里包着**多条语句 + 业务判定**（"冲突就全不占"/"最后一人离队即解散"），那是业务原子性，不是 DAO 能表达的东西。DAO 只提供 `beginImmediate`/`commit`/`rollback` 三个"执行一条控制语句"的入口 |
| `rowToJob` / `sharedRowToObj` / `teamRowToObj` 与 `JSON.parse` 兜底 | 属于 DTO 口径（"解析失败怎么办"是业务决策）。P3 再往 `model/dto` 收，本单不搬（`dao/_README` 的两条硬纪律里也写了"JSON.parse 不在 dao"） |
| `JOB_STATE` / `TRANSITIONS` / `canTransition` / 重试码集合 / `mergeProgress` / `settleCraftLedger` / `convergeIfSatisfied` / `meetsRequires` / `dependsSatisfied` / `rollupParent` 的判定 | 全是**业务状态机**。DAO 里出现 `if (state === 'running' && …)` 就是走错了（`dao/_README` 明令） |
| `terrain3d.js` 的 28 处 SQL | 任务书明令不碰（地形模块刚做完 PERF-01/02） |
| `mindcraft/`（`config_center`/`federation`/`global_store`/…）、`agent/`（`coder`/`permissions`）、`secrets_vault`/`board_inventory`/`board_server` 的 SQL | 本单只做 board 域；其余登记为"待迁入"（P3/P4 逐域搬） |

### 12.7 顺带修的三条"读源码文本"用例（**没有放宽判据**）

搬完之后有 3 条用例红，它们不是行为用例，而是**读源码文本**的守卫：

| 用例 | 原来断言 | 现在断言 | 判据变了吗 |
|---|---|---|---|
| `board_lease_expire_unit` ⑧-b | `board_store.js` 文本里有 `UPDATE … assignee=NULL, lease_owner=NULL,` | 同一段文本，改读 `src/dao/board.js` | **没变**（仍要求"结算语句里真的清 assignee"） |
| `board_transition_guard_unit` ④ | `heartbeat`/`finish`/`setState` 的前置条件出现在 `board_store.js` 的 SQL 里 | 同上三条正则，改读 `dao/board.js`（片段变量名 `stGuard` → `guard`） | **没变**（仍要求"守卫落在 SQL 里，不能只写在 JS 里"） |
| `board_orphan_parent_unit` ⑨ | 把 `board_store.js` 拷进临时目录做变异体，只改写了 `./bot_paths.js` / `./board_claims.js` 两个相对 import | 追加一条改写：`../../dao/board.js` → **真实** dao 文件的绝对 `file://` URL | **没变**（变异点仍是 `kids.some` / `allDone` 两处业务判据，dao 不参与变异） |

★ 三条都不是"为了让门禁变绿而放松断言"：判据字面没动，只是**指针跟着代码搬家**走了。
`board_open_*` 那几条读 `board_store.js` 的用例本来只查"还有没有 SQL 残留/迁移函数在不在"，
搬后仍绿 —— 说明它们查的是"顺序判断在不在 store 里"，与 SQL 位置无关。

### 12.8 门禁与验证（均在 `mindcraft/` 下实跑）

```bash
node tools/unit_all.mjs                 # 165/166（唯一红：web_dist_manifest_unit，见 12.9）
npx eslint src main.js                  # 0 problems
node tools/lint_hard.mjs                # no-undef = 0 · no-floating-promise = 0（229 文件）
node tools/lint_ratchet.mjs             # tools 272 ≤ 272 · src 0 ≤ 0
node tools/board_dao_parity.mjs --sql-trace          # FINGERPRINT/TRACE/SQLHASH 与基线逐字相同
node tools/board_dao_ab.mjs --before <迁移前 board_store.js>   # 三条热路径 A/B（12.5）
# board 四组（任务书点名）：14 / 17 / 30 / 23 全绿
for t in board001_claim_scan_unit board002_claim_items_unit board003_attempt_lease_unit board_b3_unit; do node tools/$t.mjs; done
```

迁移前的基线可随时重建（`tmp/` 在 .gitignore 里，别依赖我的临时副本）：

```bash
git show HEAD:src/agent/library/board_store.js > /tmp/base/board_store.mjs
git show HEAD:src/agent/library/board_claims.js > /tmp/base/board_claims.js
node tools/board_dao_parity.mjs --module /tmp/base/board_store.mjs --sql-trace   # 应复现 12.4 的左列
```

### 12.9 一条**与本单无关**的既有失败（如实登记）

`web_dist_manifest_unit`：报"产物绑定的源码指纹与当前 `web/src` 不一致
（清单 `sha256:5d031d03…` vs 当前 `sha256:1f23989a…`，48 个输入）"。
含义是 **`web-dist` 产物比 `web/src` 旧**（改了前端没重建产物），与 board 域零关系：
我在**动手前**的基线跑里它就是唯一红的（`164/165`），本单没动 `web/`、没动 `web-dist/`。
修法是 `cd web && npm ci && npm run build && node ../mindcraft/tools/sync_web_dist.mjs`，
属前端/P4 的活，未在本单执行（避免把别人的产物改动混进 dao 收口）。

★ 另注：`unit_all` 的脚本总数在本单期间由 165 变 166 —— 并行改造新加了 `tools/deploy_mode_unit.mjs`
（P3 的），不是本单新增。本单新增的两个脚本 `board_dao_parity.mjs` / `board_dao_ab.mjs`
**不叫 `*_unit.mjs`**，不会被 `unit_all` 当成用例自动纳入（它们是探针，不是单测）。

### 12.10 改动文件

| 文件 | 性质 |
|---|---|
| `mindcraft/src/dao/board.js` | **新**（877 行）：board 域 SQL 唯一出口（schema/read/write/守卫片段 + 两个 P1 契约签名） |
| `mindcraft/src/agent/library/board_store.js` | 改：2933 → 2744 行；SQL 全部换成 dao 调用，业务判断与事务边界原样保留 |
| `mindcraft/src/dao/board_dao.js` | 改：P1 骨架占位 → **纯 re-export**（实体只在 `board.js`，不留第二份 SQL） |
| `mindcraft/src/dao/index.js` | 改：一行注释标明实体在 `board.js`（出口路径暂时不动，P3 再切） |
| `mindcraft/src/dao/_README.md` | 改：现状段重写（board.js 是唯一出口 + 两条验证命令） |
| `mindcraft/src/model/entity/board_job.js` | 改：新增 `BOARD_DEFAULT_MAX_ATTEMPTS`（DDL 默认值与业务判耗尽同源，消掉两个 3） |
| `mindcraft/src/logic/board/local.js` | 改：两处注释/异常文案里的 `dao/board_dao.js` → `dao/board.js` |
| `mindcraft/tools/board_dao_parity.mjs` | **新**：行为指纹 + SQL 文本追踪 + 单跑耗时（探针） |
| `mindcraft/tools/board_dao_ab.mjs` | **新**：同进程 A/B 热路径耗时（判"性能不得退化"用） |
| `mindcraft/tools/board_{lease_expire,orphan_parent,transition_guard}_unit.mjs` | 改：读源码文本的指针改到 `dao/board.js`（判据不变，见 12.7） |

### 12.11 残余风险 / 明确没做

- **SQL 文本等价的证据边界**：`SQLHASH` 只覆盖"剧本真正执行到的 106 条"。未被剧本触发的分支
  （例如 `renewClaims` 的"预约行存在但单行不存在"的另一种组合、`ensureClaimsUniqueKey` 里
  `until IS NULL` 与 `until` 同值的排序分支）靠**逐字搬迁 + 代码评审**保证，没有机械证据。
  想彻底闭合就把剧本再加几步 —— 工具已经支持，加步骤不需要改实现。
- **`dao.countJobsByState` 仍抛 `NotImplementedError`**：它需要一条**新的** `GROUP BY` 语句，
  不属于"搬家"（本单只搬现役语句）。按单状态计数目前可用 `countJobsByStateRow(db, state)`。
  这是 P1 骨架留下的契约，P3 连同 DTO 一起收。
- **`board_dao.js` 这个兼容文件还在**：P3 把 `dao/index.js` 直接指向 `./board.js` 后应删除，
  否则"一个域两个模块名"会一直留着（现在它只是 re-export，没有第二份 SQL）。
- **`findJobs` 的语义**：P1 骨架给的是"签名占位"，本单用现役 `listJobs` 的查询把它**真实现**了
  （`state`/`assignee`/`limit` 三个条件）；若将来要更复杂的过滤，加在 `board.js` 里，
  别在 `board_store` 里再拼一份。
- **没有并发压测**：`reserve`/`finish` 的原子性靠既有用例（board002/board003）与"语句文本未变"保证；
  本单没做多进程并发跑（那是 12.5 之外的另一个维度）。
