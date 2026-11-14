# 第 2 项：create-agent 走统一 ack 层（断线不许进 socket.io sendBuffer）

owner: web-ack　｜　设计冻结于 [`00-修复计划.md`](00-修复计划.md) 第 2 项　｜　状态：**实现完成 + 终验通过（§9，web-nav-finish 独立重跑）；4 条验证全绿；另有 2 条既有脚本断言需改写（§6）**

## 1. 结论

| 项 | 结果 |
|---|---|
| 断线时 `create-agent` 是否还会进 sendBuffer | **不会**（`OFFLINE` 且 `emit` 调用次数 = 0，单测断言 + 变异体双向证明） |
| `cd web && npm run typecheck` | **0 错**（exit 0） |
| `node web/scripts/ack-offline-unit.mjs` | **24 passed, 0 failed**（exit 0） |
| `node web/scripts/world-events-race-unit.mjs` | **ALL PASS**，无退化（exit 0，198 条 PASS 行，其中 11 条 `FAIL` 是脚本**故意**让变异体变红的部分） |
| `node scripts/tests/ops-regression.mjs` | **122 passed, 0 failed**（exit 0） |
| 自查 `grep "socket.emit('create-agent'"` | 无命中（exit 1） |
| 既有 `web/scripts/offline-audit-web001.mjs`（socket.ts 回归） | **29 passed, 0 failed**（改造后 `request`/`requestRead` 行为未变） |
| 既有 `web/scripts/offline-audit-web-batch2.mjs` | **36 passed, 2 failed** —— 见 §6，两条断言钉住的是**被本项按设计删掉的旧实现细节**，脚本不在我的可改范围 |

## 2. 改了哪些文件

| 文件 | 性质 | 说明 |
|---|---|---|
| `web/src/api/ack-core.mjs` | **新增** | 纯 JS、零依赖的 ack 实现：`createAckRequest({isConnected, emit, event, args, timeoutMs, messages})`、`AckError`、`ackError()`、`ACK_TIMEOUT_MS` |
| `web/src/api/socket.ts` | 改 | `request` / `requestRead` 改为 ack-core 薄封装（导出名、`RequestError`、15s/可调超时口径、中文文案全部不变）；新增 `requestWithTimeout(event, args, timeoutMs)` |
| `web/src/views/SetupView.vue` | 改 | `create-agent` 改走 `requestWithTimeout('create-agent', [settings], CREATE_ACK_TIMEOUT_MS)`；删除裸 `socket.emit` 与本地 `ackTimer` 记账；`OFFLINE`/`UNKNOWN_RESULT`/其它异常三分支文案；`S-1` 二次确认逻辑原样保留 |
| `web/scripts/ack-offline-unit.mjs` | **新增** | 直接 `import ../src/api/ack-core.mjs` 的离线语义单测（24 条断言） |
| `docs/audit-r7/web-create-agent.md` | **新增** | 本文件 |

未触碰：`web/src/stores/**`、`web/src/api/humanize*`、`scripts/**`、`mindcraft/**`、`00-修复计划.md`。未执行任何 git 写操作。

## 3. 语义（与 WEB-001 同口径，行为不变）

`createAckRequest` 只有三条出口：

1. `isConnected()` 为假 ⇒ **立即** `reject(AckError{code:'OFFLINE'})`，**一次都不 emit**
   —— 这是本项的要害：不 emit ⇒ 进不了 `sendBuffer` ⇒ 重连后没有"迟到的 spawn"。
2. 已 emit 但 `timeoutMs` 内无回执 ⇒ `reject(AckError{code:'UNKNOWN_RESULT'})`（"结果未知"≠"失败"）。
3. 回执到达 ⇒ `resolve(回执值)`。

补充保证：`settled` 闸门使 `resolve`/`reject` **只落一次**（超时后迟到的回执被静默忽略、重复回执只认第一次）；
三条出口共用 `finish()`，其中 `clearTimeout` 在**成功路径也执行**（不留悬挂定时器）。

`SetupView` 只做分类显示，不再自己管定时器：
- `OFFLINE` ⇒「未发送（当时断线），可以安全重试：X 还没有被创建。」
- `UNKNOWN_RESULT` ⇒ 原有路径保留：先说"结果未知"，等 800ms，再查 `store.agents`（服务端 `create-agent` 无论 ack 是否丢都会紧跟一次 `agentsStatusUpdate()`）；额外区分 `store.agentsStale`，断线时如实说"列表是断开前的旧数据"，不假装已确认。**没有新造服务端事件**（已核实 `get-agents` 之类入口不存在）。

## 4. 验证原始输出

### 4.1 `cd web && npm run typecheck`

```
> mindcraft-panel@0.1.0 typecheck
> vue-tsc --noEmit

typecheck_exit=0
```

（`ack-core.mjs` 无 `.d.ts`，`tsconfig` 未开 `allowJs`；按其红线不新增依赖/声明文件，改用 `socket.ts` 顶部带原因的 `@ts-ignore` 单点压制，类型仍由 `RequestError` 收口。）

### 4.2 `node web/scripts/ack-offline-unit.mjs`

```
PASS A 断线时 reject.code === OFFLINE → OFFLINE
PASS A 断线时 emit 调用次数为 0（事件没进 sendBuffer） → emits=0
PASS A 断线时错误是 AckError 实例
PASS A 断线时错误带 event 字段 → create-agent
PASS A 断线时文案说明"未发送"（可安全重试） → 未连接到 mindserver，请求未发送：create-agent
PASS A isConnected 传布尔 false 同样是 OFFLINE 且不 emit → OFFLINE, emits=0
PASS B 正常回执原样 resolve → {"success":true,"name":"bot-ok"}
PASS B emit 收到事件名与展开后的 args → emits=1, ev=create-agent
PASS B emit 的最后一个参数是 ack 回调
PASS B 默认超时常量仍是 15s（request() 的历史口径） → 15000
PASS C 不回执 ⇒ reject.code === UNKNOWN_RESULT → UNKNOWN_RESULT
PASS C 真的等到了 timeoutMs（>=110ms） → 123ms
PASS C 不回执时 emit 已发生 1 次（确实发出去了） → emits=1
PASS C 文案表达"结果未知"（不许当成确定失败） → 请求已发出但没有回执，结果未知：create-agent
PASS D 等待回执期间 ack-core 恰好挂了 1 个定时器（探测器灵敏） → live=1
PASS D 回执到达后 resolve 正确
PASS D 成功后定时器已被清掉（不留悬挂定时器） → live=0
PASS D 超时路径也把定时器清干净 → live=0
PASS E 超时后迟到的回执被忽略（不二次 settle、不抛错） → UNKNOWN_RESULT, threw=false
PASS E 迟到回执也不会留下定时器 → live=0
PASS E 重复回执只认第一次 → {"n":1}
PASS E 重复回执后定时器也归零 → live=0
PASS F 成功后进程能自然退出（60s 定时器没有吊住进程） → child-resolved true
PASS G ackError 工厂产出 code/event/message 齐全的错误

ALL PASS: 24 passed, 0 failed
ack_unit_exit=0
```

### 4.3 `node web/scripts/world-events-race-unit.mjs`（既有乱序回归，无退化）

```
PASS 真实源码：事件侧乱序断言全部通过  → 13/13
PASS 真实源码：四个 loader 乱序断言全部通过  → 14/14
PASS 变异体-events（删掉 events/stats 守卫）能红：恰好红在 5 条乱序断言上  → 红了 5/5
PASS 变异体-events 的 loader 断言仍全绿（删事件守卫不误伤 loader）  → 14/14
PASS 变异体-teams：只删该 loader 的守卫 ⇒ 恰好红在它自己的断言上  → 红：B1 旧的 team:list 回执最后到达 ⇒ 不覆盖新队伍 | B1 旧队伍回执也不会再去拉上一队的共享仓
PASS 变异体-teams：其它 loader 断言仍全绿（逐条有效，不是一删全红）  → 绿 12/14
PASS 变异体-teams：事件断言仍全绿（两套机制互不牵连）  → 13/13
PASS 变异体-chest：只删该 loader 的守卫 ⇒ 恰好红在它自己的断言上  → 红：B2 旧队仓库回执最后到达 ⇒ 不覆盖新队仓库
PASS 变异体-chest：其它 loader 断言仍全绿（逐条有效，不是一删全红）  → 绿 13/14
PASS 变异体-chest：事件断言仍全绿（两套机制互不牵连）  → 13/13
PASS 变异体-stock：只删该 loader 的守卫 ⇒ 恰好红在它自己的断言上  → 红：B3 旧快照回执最后到达 ⇒ 不覆盖新快照
PASS 变异体-stock：其它 loader 断言仍全绿（逐条有效，不是一删全红）  → 绿 13/14
PASS 变异体-stock：事件断言仍全绿（两套机制互不牵连）  → 13/13
PASS 变异体-ledger：只删该 loader 的守卫 ⇒ 恰好红在它自己的断言上  → 红：B4 旧账本回执先到（新的还在飞）⇒ 仍 loading、不落旧数据
PASS 变异体-ledger：其它 loader 断言仍全绿（逐条有效，不是一删全红）  → 绿 13/14
PASS 变异体-ledger：事件断言仍全绿（两套机制互不牵连）  → 13/13
PASS 变异体-fed：只删该 loader 的守卫 ⇒ 恰好红在它自己的断言上  → 红：B5 旧联邦回执最后到达 ⇒ 不覆盖新结果
PASS 变异体-fed：其它 loader 断言仍全绿（逐条有效，不是一删全红）  → 绿 13/14
PASS 变异体-fed：事件断言仍全绿（两套机制互不牵连）  → 13/13
PASS teams/chest/stock/ledger/fed 每个 loader 都有对应乱序断言  → teams,chest,stock,ledger,fed

ALL PASS: 20 passed, 0 failed
world_race_exit=0
```

说明：`grep -c '^FAIL'` 会看到 11 行，全部来自 `[变异体-*]` 段——脚本**故意**去掉守卫以证明断言逐条有效，随后由 `PASS 变异体-…能红` 收口。真实源码段 27/27、变异体元断言 20/20 全绿，退出码 0。

### 4.4 `node scripts/tests/ops-regression.mjs`

```
PASS OPS-001 找到 $panelUrl 赋值行 → $panelUrl = "${panel}?token=$tok"
...
PASS P2-7④ start-panel.ps1 里没有第二份内联 CIM 匹配（只许委托判据库） → CIM 出现 0 次

ALL PASS: 122 passed, 0 failed
ops_reg_exit=0
```

### 4.5 附带回归（证明改造没有改变 `request` / `requestRead` 的行为）

```
node web/scripts/offline-audit-web001.mjs
ALL PASS: 29 passed, 0 failed   (exit 0)
```

它是 WEB-001 的原门禁：用 esbuild 把 `socket.ts` 打包、把 `socket.io-client` 换成记录用假 socket，
断言"断线时 `request()` 立即 `OFFLINE`、`emit` 0 次、不进 `sendBuffer`、错误仍是 `RequestError` 实例"。
改造后仍全绿 ⇒ `request`/`requestRead` 的语义与错误类型**没有变**，只是实现搬进了 ack-core。

### 4.6 自查：SetupView 里不再有裸发

```
$ grep -n "socket.emit('create-agent'" web/src/views/SetupView.vue
（无输出）
exact_grep_exit=1   ← 1 = 没有命中
```

（首轮 `grep "socket.emit"` 曾命中一处**注释**里引用的旧写法，已把该注释改写成"裸 socket.emit"，
现在全文件只剩散文式提及，没有可执行的裸发。）

`allow_insecure_coding` 首次点击的二次确认逻辑**逐字未变**（仍是最前面那段）：

```ts
if (form.value.allow_insecure_coding && !confirmInsecure.value) {
  confirmInsecure.value = true
  createMsg.value = 'allow_insecure_coding 等于把本机 root 交给模型：再点一次「创建」确认'
  setTimeout(() => { confirmInsecure.value = false }, 5000)
  return
}
```

## 5. "断线 ⇒ 不 emit" 是怎么被证明的

四层证据，互相独立：

1. **代码路径上只有一条出口**：`createAckRequest` 在 `if (!connected) return Promise.reject(...)` 之后才调用 `emit`；
   `SetupView` 已无其它发送路径（§4.6 grep），`socket.ts` 的 `request/Read/WithTimeout` 都只经 `runAck → createAckRequest`。
2. **语义断言（门禁）**：`ack-offline-unit.mjs` 的 A 组用假 `emit` 计数，
   断言 `emit` 调用次数 `=== 0` 且 `reject.code === 'OFFLINE'`
   —— 即"断线时事件根本没交给 socket.io"，而不只是"报了错"。
   同时 C 组断言反向事实：发出去了才会 `emit === 1` 并得到 `UNKNOWN_RESULT`，两者不会混。
3. **变异体证明断言能红（不是空转）**：把 ack-core 的断线闸门删掉（= 回到修复前的裸 emit 语义）后重跑，
   A 组立刻红：

   ```
   FAIL A 断线时 reject.code === OFFLINE → UNKNOWN_RESULT
   FAIL A 断线时 emit 调用次数为 0（事件没进 sendBuffer） → emits=1
   FAIL A 断线时文案说明"未发送"（可安全重试） → 请求已发出但没有回执，结果未知：create-agent
   FAIL A isConnected 传布尔 false 同样是 OFFLINE 且不 emit → UNKNOWN_RESULT, emits=1
   HAS FAILURES: 20 passed, 4 failed
   exit_m1=1
   ```

   注意变异体下 `emits=1` —— 这正是原缺陷的形态（事件被交给 socket.io，于是进 `sendBuffer`），
   而断言把它抓成了红。（变异体只存在于临时目录，真实文件事后 `sha256sum`/`diff` 校验与备份**完全一致**，
   未被改动。）

4. **端到端接线断言**：`offline-audit-web001.mjs` 用真实 `socket.ts` 打包 + 假 socket.io，
   断言断线时 `sendBuffer` 计数为 0（§4.5）。`create-agent` 现在走同一条 `runAck`，所以同一条保护对它成立。

同理，定时器不残留由两条独立方式证明：包一层 `setTimeout/clearTimeout` 记账（D 组：等待期 `live=1` 证明探测器灵敏，
成功/超时后 `live=0`），以及**子进程自然退出**（F 组：把 ack 超时设成 60s，成功后若不 `clearTimeout`，子进程会被吊住，
15s 看门狗即判红；实测 `child-resolved true` 正常退出）。删掉 `clearTimeout` 的变异体下 D/E/F 共 5 条转红，
其中 F 报 `子进程被看门狗杀掉（SIGTERM）= 定时器残留`。

## 6. 既有脚本需更新（不在我的可改范围，按要求只报不修）

`node web/scripts/offline-audit-web-batch2.mjs` → `HAS FAILURES: 36 passed, 2 failed`（exit 1），两条都是**源码文本断言**：

```
FAIL WEB-009 ack 有超时分支（timedOut）
FAIL WEB-009 finally 里清掉定时器且复位 creating
```

对应断言（`web/scripts/offline-audit-web-batch2.mjs:98,101`）：

```js
check('WEB-009 ack 有超时分支（timedOut）', /timedOut/.test(setup))
check('WEB-009 finally 里清掉定时器且复位 creating',
  /clearTimeout\(ackTimer\)/.test(setup) && /creating\.value\s*=\s*false/.test(setup))
```

它们钉住的是**本项按设计删除的旧实现细节**：本地 `new Promise(resolve => setTimeout(() => resolve({timedOut:true})))`
与 `clearTimeout(ackTimer)`。冻结设计明确要求"删掉本地 ackTimer 记账（定时器归 ack-core）"，
所以这两条断言**必然**要随之改写（`timedOut` → `e?.code === 'UNKNOWN_RESULT'`；
`clearTimeout(ackTimer)` → `requestWithTimeout` + 由 ack-core 保证清定时器）。
该脚本不在我的可改文件清单内，故**未动**，交 Lead 指派。其语义意图已被本项新门禁覆盖：
- "有超时分支" ⇒ `ack-offline-unit` C 组（`UNKNOWN_RESULT` + 等够 `timeoutMs`）；
- "超时后核对 agent 列表" ⇒ 该脚本第 99 行 `store.agents.some` **仍绿**；
- "finally 复位 creating" ⇒ `creating.value = false` 仍在 `finally` 里（同一断言的另一半仍绿）。

## 7. 剩余风险 / 未验证

1. **没有真机 e2e**：本项证据到"事件未交给 socket.io + ack 语义正确"为止。真实 socket.io 的
   `sendBuffer` 行为由既有 `offline-audit-web001.mjs` 的假 socket 建模（它显式建模"未连接即计数 buffered"），
   未在真实断线-重连时序下抓包复现"重连后不再出现迟到 spawn"。
2. **`agents-status` 推送时序依赖**：`UNKNOWN_RESULT` 分支靠"服务端 ack 后紧跟一次 `agentsStatusUpdate()`"
   来核对（已读代码确认 `mindserver.js` 在 `create-agent` 末尾无条件调用）。若后端将来调整该顺序，
   界面会退回"仍未看到 X：可能创建失败，也可能后端还在处理"的中性提示——不会误报成功，也不会误自动重试。
3. **没有 `get-agents` 这类只读刷新入口**：已核实服务端不存在（`grep socket.on(` 全表），
   按"不要新造服务端事件"的要求没有新增；断线时界面如实标注列表为旧数据（`store.agentsStale`）。
4. `@ts-ignore` 压制 `.mjs` 无声明：若将来给 `web/tsconfig.json` 开 `allowJs` 或补 `ack-core.d.mts`，
   应删掉该行（已在注释里写明）。

## 9. 终验复核（web-nav-finish，本轮终验，2026-11-14）

本节由终验人独立重跑，**未改动第 2 项任何实现代码**；结果与 §4 一致。命令一律在仓库根 `E:\我的世界ai` 执行。

### 9.1 四条命令的真实输出（重跑）

| # | 命令 | 结果 |
|---|---|---|
| 1 | `cd web && npm run typecheck` | `vue-tsc --noEmit` 无输出、**exit 0** |
| 2 | `node web/scripts/ack-offline-unit.mjs` | **ALL PASS: 24 passed, 0 failed**，exit 0 |
| 3 | `node web/scripts/world-events-race-unit.mjs` | **ALL PASS: 20 passed, 0 failed**，exit 0 |
| 4 | 自查 `grep -n "socket.emit('create-agent'" web/src/views/SetupView.vue` | **无命中（exit 1）**；`grep socket\.emit` 只剩 3 处**注释**（第 4、112、117 行），无可执行裸发 |

```
$ cd web && npm run typecheck
> mindcraft-panel@0.1.0 typecheck
> vue-tsc --noEmit
typecheck_exit=0

$ node web/scripts/ack-offline-unit.mjs
PASS E 超时后迟到的回执被忽略（不二次 settle、不抛错） → UNKNOWN_RESULT, threw=false
PASS E 迟到回执也不会留下定时器 → live=0
PASS E 重复回执只认第一次 → {"n":1}
PASS E 重复回执后定时器也归零 → live=0
PASS F 成功后进程能自然退出（60s 定时器没有吊住进程） → child-resolved true
PASS G ackError 工厂产出 code/event/message 齐全的错误

ALL PASS: 24 passed, 0 failed
ack_exit=0

$ node web/scripts/world-events-race-unit.mjs
PASS teams/chest/stock/ledger/fed 每个 loader 都有对应乱序断言  → teams,chest,stock,ledger,fed

ALL PASS: 20 passed, 0 failed
world_race_exit=0

$ grep -n "socket.emit('create-agent'" web/src/views/SetupView.vue
（无输出）
exact_grep_exit=1
```

### 9.2 「断线 ⇒ 一次都不 emit」具体靠哪条断言

`web/scripts/ack-offline-unit.mjs` 的 **A 组**（文件内第 42–70 行），核心两条：

```
PASS A 断线时 reject.code === OFFLINE → OFFLINE
PASS A 断线时 emit 调用次数为 0（事件没进 sendBuffer） → emits=0
```

- 第 57 行是**要害断言**：`check('A 断线时 emit 调用次数为 0（事件没进 sendBuffer）', emits === 0, ...)`
  —— 它用假 `emit` 计数（`web/scripts/ack-offline-unit.mjs:45,50`），断线时断言计数**恰好为 0**。
  这证明的不是"报了个 OFFLINE 错误"，而是**事件根本没交给 socket.io** ⇒ 进不了 `sendBuffer` ⇒ 重连后没有迟到的 spawn。
- 第 69–70 行是同语义的第二种入参形态（直接传布尔 `false`）：
  `check('A isConnected 传布尔 false 同样是 OFFLINE 且不 emit', err2?.code === 'OFFLINE' && emits2 === 0, ...)`。
- 反向对照在 C 组：`PASS C 不回执时 emit 已发生 1 次（确实发出去了） → emits=1` —— 说明这个计数器是灵敏的
  （不是"永远是 0"的空断言），两种情形不会混。
- 对应实现只有一条出口：`web/src/api/ack-core.mjs:68-69` 在 `if (!connected)` 里直接 `reject(AckError('OFFLINE'))`，
  `emit` 调用在第 103 行之后 —— 断线路径**物理上到不了** `emit`。

### 9.3 `allow_insecure_coding` 首次点击的二次确认：逐字未变

`web/src/views/SetupView.vue:100-106`（在 `creating.value = true` 之前，仍是函数最前面的守卫）：

```ts
// ★ S-1：服务端对 allow_insecure_coding 要求 confirm:true（= 本机 root，同「停止服务」那样两次点击）
if (form.value.allow_insecure_coding && !confirmInsecure.value) {
  confirmInsecure.value = true
  createMsg.value = 'allow_insecure_coding 等于把本机 root 交给模型：再点一次「创建」确认'
  setTimeout(() => { confirmInsecure.value = false }, 5000)
  return
}
```

与 §4.6 引用一致；`confirm: true` 仍在第 128 行随 settings 一起发出，未被 ack 改造动到。

### 9.4 终验附带发现（第 2 项改了 `web/src` 的连带影响）

1. **`mindcraft/tools/web_dist_manifest_unit.mjs` 转红**（全量 `node tools/unit_all.mjs` 里唯一红点，159/160）：
   原因是本项改了 `web/src/api/socket.ts`、`web/src/views/SetupView.vue` 并新增 `web/src/api/ack-core.mjs`，
   产物 `mindcraft/web-dist/` 的源码指纹随之失效。已用 `git archive HEAD web` 复算证明**改前指纹逐字匹配**
   （`sha256:ce56f338…`，39 个输入；现在 40 个输入、`sha256:033c8795…`）⇒ 属本轮引入的**产物漂移**，非逻辑失败。
   修法 `cd web && npm ci && npm run build && node ../mindcraft/tools/sync_web_dist.mjs`，写 `mindcraft/web-dist/**`，
   **不在本终验可改文件范围**，交 Lead 收尾时重建。详见 [`nav-scan.md`](nav-scan.md) §6.2。
2. **`node web/scripts/offline-audit-web-batch2.mjs` 仍是 `36 passed, 2 failed`**（重跑确认）：两条断言钉住的是
   本项按设计删掉的旧实现细节（`timedOut` / `clearTimeout(ackTimer)`），语义已被 `ack-offline-unit` 覆盖。
   该脚本不在可改文件清单内，**未动**，仍需 Lead 指派改写（同 §6）。
3. `node web/scripts/offline-audit-web001.mjs` 重跑仍 **29 passed, 0 failed** —— `request`/`requestRead` 语义未变。
