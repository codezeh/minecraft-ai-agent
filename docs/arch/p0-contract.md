# P0 契约层做实 —— 执行记录

> 执行者：contract-owner ｜ 任务书：`docs/arch/tasks/p0-contract.md` ｜ 设计：`docs/arch/00-分层设计.md`
> 结论：**五道验收全过**（证据在文末「验证命令与结果」）。本轮是**补齐覆盖面 + 接线 + 门禁可用**，
> 不是重建：`src/api/` 原有的 `board.js` / `connection.js` / `events.js` / `json_schema.js` 一行未动。

> **2026-11-30 后续更新（W2）**：`job:list/stop/retry/state/changed` 已登记契约并生成类型；
> `panel_job_server.js` 已降为位置参数/ack adapter，转发与超时在 `logic/job/**`，
> `agent_control` 仅在 composition root 绑定 supervisor。W2 的详细任务记录见
> `docs/superpowers/plans/2026-11-30-w2-job-control-plane.md`。

> **2026-11-30 后续更新（W1）**：board 的 `list/get/set-state` 已完成契约登记并进入
> `EVENT_SCHEMAS` / `SCHEMAS` 与生成类型；下文 §1.1 / §6.3 中“board 未进生成清单”“应答只登记地形”
> 的描述是当时的执行记录，不代表当前状态。当前事实以 `src/api/index.js`、`web/src/api/types.gen.ts`
> 和 `docs/arch/00-分层设计.md` 为准。

## 1. 补齐/新增的 schema 清单

### 1.1 已有、本轮**未重写**（登记清楚，便于判断"哪些是真做过")

| 文件 | 内容 | 状态 |
| --- | --- | --- |
| `src/api/agents.js` | `Vec3` / `FullState` / `AgentStateEntry` / `StateUpdatePayload` / `RequestMeta` / `AgentControlArgs` + `parseStateUpdate` / `parseAgentControlArgs` / `describeIssues` | 沿用 |
| `src/api/terrain.js` | `TerrainStatQuery` / `TerrainStat` / `TerrainRequest` / `TerrainBBox` / `TerrainFailPoint` / `TerrainSuccess` / `TerrainFailure` / `TerrainResponse` + `parseTerrainRequest` / `parseTerrainResponse` | 沿用 |
| `src/api/board.js`、`connection.js` | 任务板 / 部署自描述（本轮不进生成清单，见 §6 缺口） | 未动 |
| `src/api/events.js` | 骨架期通用登记（`defineEvent` / `parseEventPayload`，两条 `exampleOnly`） | 未动 |
| `src/api/json_schema.js`、`protocol_codes.js` | JSON Schema 导出工具 / 协议层码 | 未动 |

### 1.2 本轮**新增/补齐**的事件契约（`src/api/index.js` 的 `EVENT_SCHEMAS`）

登记表从 **5 条 → 7 条**，并给地形两条件补上**应答契约**：

| 事件 | 方向 | 请求 schema | 应答 schema | 补齐原因 |
| --- | --- | --- | --- | --- |
| `state-update` | out | `StateUpdatePayload` | — | 原有（WEB-01 白屏源头） |
| `request-terrain` | in | `TerrainRequest` | **`TerrainResponse`（新增）** | 面板 → 控制面；**应答**原来没有契约，`ok:true` 缺 `pos/types/count` 时前端解码器只会静默画空图 |
| `get-terrain` | in | `TerrainRequest` | **`TerrainResponse`（新增）** | 控制面 → agent，与上一条同一份 opts 契约 |
| `start-agent` | in | `AgentControlArgs` | — | 原有（SEC-07 幂等） |
| `stop-agent` | in | `AgentControlArgs` | — | 原有（SEC-07 幂等） |
| `restart-agent` | in | `AgentControlArgs` | — | **新增**：与 start/stop 经同一个 `idempotentHandler` → `parseControlArgs`，meta 在倒数第二、ack 最后 |
| `destroy-agent` | in | `AgentControlArgs` | — | **新增**：同上 |

新增的薄封装（`src/api/index.js`）：

```js
// 按事件名校验"我们回出去的应答"，与 parseEvent 分工：parseEvent 管请求，本函数管应答。
// 失败不抛（数据问题），只有"没登记契约 / 没声明 response"才抛（编程错误）。
export function parseEventResponse(event, payload) → {ok:true,data} | {ok:false,reason}
```

设计取舍（写进代码注释，也是本轮的判断）：

- **应答挂在同一条事件条目上**（`{schema, response, …}`），不另起一行。注册表是「事件名 → 契约」，
  同名事件一入一出会互相覆盖，谁后写谁赢 = 运气问题。放一起才能保证"要么都有、要么都没有"。
- **四个控制事件逐条登记**（而不是"两条够用了"）。没登记的事件在 `parseEvent` 里会抛，
  这正是我们要的：加 handler 必须先登记契约。若只登记两条，另两条就成了"看起来没契约"的灰区。
- **不新造类型名**：`SCHEMAS`（生成清单）仍是 12 个类型，`types.gen.ts` 内容哈希未变
  （`bcf667c00fc5…`）—— 补覆盖面用的是**已有 schema 的复用与登记**，不是加新形状。
  这一点让本轮对前端**零影响**（没有新增/改名类型）。

### 1.3 任务书措辞与真实协议的差异（如实记录，不迁就）

任务书写「`get-terrain` 的请求（`mode`/`bbox`/`name`）与响应（`cells`/`columns`/`bbox`/`stats`/base64）」
——照代码核对后**不成立**，契约按代码登记（`src/api/terrain.js:28-47` 有完整记录）：

| 任务书说法 | 实际（出处） |
| --- | --- |
| 请求带 `name` | `name` 是**独立位置参数**（`socket.on('request-terrain', (agentName, opts, cb))`），不在 opts 里 |
| 请求带 `bbox` | 客户端**不发** bbox；`bbox` 由服务端算完**回传** |
| 响应有 `cells`/`columns`/`stats` | 那三个是 `scanSphere()`（3D 扫描）的返回字段；地形拉取回的是 `count` + base64 的 `pos`/`types` + `bbox`/`origin`/`dtype`/`lod` |

按错的那份去改前端，会把本来正确的调用改成错的。所以差异留在这里，也留在 `terrain.js` 的注释里。

## 2. 接入点：前后对比（只改接入点，其余逻辑一行未动）

三个接入点，全部在 `src/mindcraft/mindserver.js`。

### 2.1 `state-update` 出站 —— 仅开发模式/开关打开时校验

**前**：`broadcastStates()` 算完指纹直接 `listener.emit('state-update', states)`。

**后**（`broadcastStates()` 内，`RESPONSE_OUTBOUND_VALIDATE` 同节的开关见 2.3）：

```js
let outStates = states;
if (STATES_OUTBOUND_VALIDATE) {
    const checked = parseStateUpdate(states);
    if (!checked.ok) {
        console.warn(`[mindserver][dev] state-update 出站校验拦下脏数据：${checked.reason}`);
        // 只剔除坏条目，好条目照发 —— 一个 bot 的状态坏掉不该让整块面板空掉
        outStates = {};
        for (const [name, st] of Object.entries(states ?? {})) {
            if (!checked.badKeys.includes(name)) outStates[name] = st;
        }
    }
}
```

**为什么这样分（注释已写进代码）**：

- 生产**不**校验：这是"每个 agent × 每秒"一次的路径。对 10 只 bot 做一遍 `FullState` 的深遍历
  （record + union + 40 个字段）是纯 CPU 税，而它拦下的是**开发期**该发现的问题。
- 仍然要有：WEB-01「一条脏行整页白屏」就是没人能在**发出前**看见脏行。
- 开关：`NODE_ENV=development` 或 `MINDCRAFT_VALIDATE_STATES=1`。
- 校验失败**不阻断**整轮：剔除坏条目、打印可读原因、好条目照发（与本轮"面板不该整块空掉"的目标一致）。

### 2.2 `request-terrain` 入站 —— 总是校验（成本只在用户点的时候）

**前**：

```js
socket.on('request-terrain', async (agentName, opts, callback) => {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    const agent = agent_connections[agentName];
    ...
```

**后**（插在取值之前，后续分支一字未改）：

```js
socket.on('request-terrain', async (agentName, opts, callback) => {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    const checked = parseEvent('request-terrain', opts ?? {});
    if (!checked.ok) {
        console.warn(`[mindserver] 拒绝 request-terrain：${checked.reason}`);
        callback({ ok: false, code: CONTROL_CODE.BAD_REQUEST, reason: checked.reason });
        return;
    }
    const agent = agent_connections[agentName];
    ...
```

- **入站总是校验**：成本只发生在用户操作时（不是 1 Hz），且它能**挡住**脏请求（回可读原因 + 既有
  `BAD_REQUEST` 协议码，不新造码；面板 `refreshTerrain()` 会把这个 `reason` 直接显示出来）。
- 注意这里**是拒绝**（与出站不同）：脏请求本来就要失败，失败得早一点、原因清楚一点更好。

### 2.3 `request-terrain` 应答 —— 仅开发模式校验，且**照发不拦**

**新增**（`await` 到 agent 应答之后、`callback(terrain)` 之前）：

```js
if (RESPONSE_OUTBOUND_VALIDATE) {
    const shape = parseEventResponse('request-terrain', terrain);
    if (!shape.ok) {
        console.warn(`[mindserver][dev] request-terrain 应答与契约不一致（已照发，仅告警）：${shape.reason}`);
    }
}
callback(terrain);
```

开关与 2.1 同判据，但**单独起名**（`RESPONSE_OUTBOUND_VALIDATE`），免得以后有人只想开其中一个时
误改另一个的语义。**照发不拦**的理由：应答是 agent 产生的既有数据，拦下来等于把"面板拉不到地形"
换个说法，还会让开发模式与生产行为不一致、掩盖真问题。校验的价值是**有人能在发出去之前看见漂移**。

## 3. 三例校验（原文输出）

脚本：`cd mindcraft && node tools/api_contract_demo.mjs`（28 条断言，`exit 0`）。
为什么不放进 `unit_all`：验收要求"原因**可读**"，那是对**输出**的要求；放进 `*_unit.mjs`
会改动 `165/165` 这个全员对表的数字，而它守护的东西需要人看输出。

```
【一】state-update 出站载荷
  PASS  1.1 合法载荷通过
        ↳ 解析出 1 只 bot
  PASS  1.2 缺字段被拒（且只点名坏条目的字段）
        ↳ state-update 形状非法：dirty → inventory.counts: Invalid input: expected record, received undefined
  PASS  1.3 类型错被拒（原因指出 gameplay.health）
        ↳ state-update 形状非法：wrongtype → gameplay.health: Invalid input: expected number, received string
  PASS  1.4 {error} 条目是合法形状（失败态不该被当成脏行）
  PASS  1.5 整包不是对象时被拒
        ↳ state-update 形状非法：(根): Invalid input: expected record, received null

【二】四个控制事件入参（start / stop / restart / destroy）
  PASS  2.x start-agent / stop-agent / restart-agent / destroy-agent：
              老客户端 ['bot'] 合法 + SEC-07 ['bot', {requestId}] 合法（8 条）
  PASS  2.5 requestId 类型错被拒（指出 requestId）
        ↳ 控制事件参数非法：1.requestId: Invalid input: expected string, received number
  PASS  2.6 空参数被拒（没有 agentName）
        ↳ 控制事件参数非法：(根): Too small: expected array to have >=1 items
  PASS  2.7 空串 requestId 被拒（否则幂等键会退化成"永远命中"）
        ↳ 控制事件参数非法：1.requestId: Too small: expected string to have >=1 characters

【三】地形 request-terrain / get-terrain（请求 + 应答）
  PASS  3.3 radius 越界被拒（8..256）
        ↳ 地形请求参数非法：radius: Too small: expected number to be >=8
  PASS  3.4 mode 取值错被拒（指出 mode）
        ↳ 地形请求参数非法：mode: Invalid option: expected one of "around"|"full"
  PASS  3.7 成功应答缺 base64 字段被拒（指出 pos/types）
        ↳ 地形应答形状非法（按 成功形状校验）：pos: Invalid input: expected string, received undefined；types: Invalid input: expected string, received undefined
  PASS  3.8 count 为负被拒（指出 count）
        ↳ 地形应答形状非法（按 成功形状校验）：count: Too small: expected number to be >=0
  PASS  3.9 ok 缺失被拒（应答必须明确成功/失败）
        ↳ 地形应答形状非法（按 失败形状校验）：ok: Invalid input: expected false；reason: Invalid input: expected string, received undefined

【四】注册表纪律
  PASS  4.1 给未登记事件校验 ⇒ 抛
        ↳ 事件 no-such-event 未在 src/api/index.js 登记（先登记契约，再接 handler）
  PASS  4.2 对没有 response 契约的事件校验应答 ⇒ 抛
        ↳ 事件 start-agent 没有声明 response 契约（单方向的入站事件不该走这个函数）

合计 28 PASS / 0 FAIL
```

**三例的要义**（任务书要求的三条，逐条对应）：

| 例 | 输入 | 结果 | 原因可读性 |
| --- | --- | --- | --- |
| 合法 | `{deepseek: FullState}` | `ok:true` | — |
| 缺字段 | 去掉 `inventory.counts` | `ok:false` + `badKeys:['dirty']` | `dirty → inventory.counts: … received undefined`（**点名坏条目 + 字段**，好条目照发） |
| 类型错 | `health: "20"` | `ok:false` | `wrongtype → gameplay.health: expected number, received string` |

★ 为什么"缺字段"那条特别重要：`AgentStateEntry` 是 union，zod 只会报"两个分支都不匹配"——
那样等于没说。`parseStateUpdate` 因此对每个坏条目**再单独跑一次 `FullState`**，拿到真正的字段路径，
并把好条目/坏条目分开（只列前 3 条原因，避免刷屏）。这正是 WEB-01 当时缺的那句提示。

## 4. `--check` 演示（漂移门禁）

```
$ cd mindcraft && node tools/gen_api_types.mjs            # 连跑两次
✓ web/src/api/types.gen.ts 未变化（幂等）：12 个类型，hash bcf667c00fc5…
✓ web/src/api/types.gen.ts 未变化（幂等）：12 个类型，hash bcf667c00fc5…
$ sha256sum ../web/src/api/types.gen.ts
f793771f74f5fb1b94d317c8eab2c626aa7cacaa132e6f1f3af793ef7d0b9be5   （两次逐字节相同）

$ node tools/gen_api_types.mjs --check                    # 干净
✓ web/src/api/types.gen.ts 与契约一致（hash bcf667c00fc5…，12 个类型）   exit 0

# ── 手工改坏（模拟有人直接改生成物，正是 WEB-01 的手抄路线）──
$ printf '\nexport type HandEdited = { hacked: true };\n' >> ../web/src/api/types.gen.ts
$ node tools/gen_api_types.mjs --check ; echo $?
✗ web/src/api/types.gen.ts 与契约**不一致**：重新生成后再提交。
  磁盘内容哈希: 2a1a12feb19e…（4830 字节）
  契约生成哈希: bcf667c00fc5…（4753 字节）
  修法：node tools/gen_api_types.mjs
1                                                         # ★ exit 1（可直接当 CI 门禁）

$ cp <备份> ../web/src/api/types.gen.ts && node tools/gen_api_types.mjs --check
✓ … 与契约一致（hash bcf667c00fc5…，12 个类型）            exit 0
```

要点：

- 退出码可判定（`0`/`1`），失败时给**一行修法**（`修法：node tools/gen_api_types.mjs`），
  不给"请检查契约"这种要人猜的提示。
- 哈希只覆盖**输入契约**（schema 的 JSON Schema 形态 + 源文件名），与机器/时间/路径无关，
  所以"是否漂移"是可判定的，不是碰运气。
- 幂等：输出里没有时间戳、没有绝对路径、无 Map 迭代顺序依赖 ⇒ 两次逐字节相同（上文 sha256 为证）。

## 5. 验证命令与结果（五道验收）

| # | 验收项 | 命令 | 结果 |
| --- | --- | --- | --- |
| 1 | 语法 | `node --check src/api/*.js src/mindcraft/mindserver.js tools/api_contract_demo.mjs` | 全过 |
| 1 | lint | `cd mindcraft && npx eslint src` | **0 problems**（exit 0，无输出）。`tools/` **未**加进 lint 覆盖面（避免上一轮 272 个假红） |
| 2 | 生成器幂等 | `node tools/gen_api_types.mjs` ×2 | 逐字节相同（sha256 `f793771f…`），hash `bcf667c00fc5…` |
| 2 | 漂移门禁 | 改坏后 `node tools/gen_api_types.mjs --check` | **exit 1** + 一行修法；恢复后 exit 0 |
| 3 | 三例校验 | `node tools/api_contract_demo.mjs` | 28 PASS / 0 FAIL，后两例原因含具体字段路径（原文见 §3） |
| 4 | 离线单测 | `cd mindcraft && node tools/unit_all.mjs` | **165/165 个脚本通过，5 个跳过**（必须在 `mindcraft/` 下跑） |
| 5 | 协议码门禁 | `cd mindcraft && node tools/test_codes.mjs` | **6 PASS / 0 FAIL** |

另：**协议层码没有塞进 `contract.CODES`**。`BAD_REQUEST` / `INTERNAL_ERROR` 自 `src/api/protocol_codes.js`
提供，`test_codes.mjs` 仍扫动作层 `CODES`（41 个注册码、26 个实际使用），口径未被污染。

## 6. 还表达不出来的东西（诚实清单）

### 6.1 生成器不支持的 JSON Schema 子集（`tools/gen_api_types.mjs:66`）

这些构造一出现就 emit `unknown` **并记进生成物文件头的「未覆盖」清单**（不猜）：

| 构造 | 现状 |
| --- | --- |
| `$ref`（含 `$defs` 复用） | 不支持 → `unknown`。当前 schema 全为内联，`--check` 报告"未覆盖构造（无）" |
| `allOf` | 不支持 → `unknown` |
| `not` / `if` / `then` / `else` | 不支持 → `unknown` |
| `patternProperties` | 不支持 → `unknown` |
| 其它（`dependentSchemas`、`unevaluatedProperties` 等） | 未特判，落入 `default` 分支 → `unknown` + 记账 |

### 6.2 TS 类型**结构上装不下**的约束（不是生成器 bug，是类型系统表达力）

| schema 里的约束 | 生成的 TS | 后果 |
| --- | --- | --- |
| `radius: int 8..256`、`lod: 1..8`、`count >= 0` | `number` | 范围只在**运行时**（zod）拦；前端表单必须自己再校验一次 |
| `.min(1)` / `.int()` | `string` / `number` | 同上 |
| `z.literal(true)` 的分支判别 | `{ok: true}` / `{ok: false}` | 可用（判别联合正常） |
| `lastFailure: z.unknown().nullable()` | `unknown \| null` | 生产端给 `{}` 或任意结构，真实形状未建模 → 前端仍要自己收窄 |
| `looseObject` 的"允许额外字段" | 不体现（刻意） | 运行时宽松由 zod 保证；TS 侧不补索引签名（补了会把字段读取全退化成 `unknown`） |

### 6.3 覆盖面上的缺口（本轮**没做**，留给 P1/P4）

1. **事件名→契约的映射没有生成成前端常量**：`SCHEMAS` 只 emit 类型，前端仍手写 `'state-update'` 这类字符串。
   要根治得让生成器额外 emit 一个 `EVENTS` 常量表（本轮不做：会改前端调用点，超出"只加壳不改芯"）。
2. **登记了 7 条 / 真实 handler 40 个**：`task:added`、`bot-output`、`get-map`、`get-output`、
   身份绑定、配置面等仍是"形状散在 handler 里"。补登记 = 逐条按 `socket.on` 核对，一次一域。
3. **9 条 HTTP 路由无契约**（`/api/config`、`/api/vault` 等）：`api/` 目前只覆盖 socket 通道。
4. **`board.js` / `connection.js` 的 schema 未进 `SCHEMAS`**：它们还不是"已接线事件"，进生成清单
   会产生前端用不到的类型。
5. **应答契约只登记了地形两条**：其余 ack（`start-agent` 回执含 `ok/code/message/requestId`）未建模，
   而 `idempotentHandler` 会**改写**回执（补 `requestId`）—— 这个改写形状值得进契约。

## 7. 回退

本阶段是**纯增量**，回退 = 还原这 4 处（`mindcraft/` 不在 git 跟踪范围内，按文件备份回退）：

| 文件 | 回退动作 |
| --- | --- |
| `src/api/index.js` | 删 `restart-agent` / `destroy-agent` 两条、删两处 `response`、删 `parseEventResponse` |
| `src/mindcraft/mindserver.js` | 删 `parseEventResponse` 导入、`RESPONSE_OUTBOUND_VALIDATE` 常量、2.3 的应答校验块（2.1/2.2 是前一次接线的，按同样方式各自独立可回退） |
| `tools/api_contract_demo.mjs` | 删文件（无引用） |
| `web/src/api/types.gen.ts` | 本轮内容未变化（hash 未变），无需回退 |

三处接线彼此独立：出站校验（开发模式）/ 入站请求校验（总是）/ 应答校验（开发模式）任一关掉都不影响其余两条。
