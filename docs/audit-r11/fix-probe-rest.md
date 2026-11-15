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
