# P0 任务书：契约层做实（zod + 生成器 + 接入）

> 执行者：contract-owner ｜ 必读：`docs/arch/00-分层设计.md`

## 现状（已存在的，不要重写）

`mindcraft/src/api/` 已有 `board.js` / `connection.js` / `terrain.js` / `events.js` / `json_schema.js` / `protocol_codes.js`；
`mindcraft/tools/gen_api_types.mjs` 已能 zod → JSON Schema → `web/src/api/types.gen.ts`，**已验证幂等**（hash `bcf667c`，12 个类型）。

本单是在此之上**补齐覆盖面**，不是重建。

## 要做三件事

### 1. 补齐 schema 覆盖面

现有 12 个类型覆盖不全。至少要覆盖：

- `state-update` 的**出站** payload（这是 `WEB-01` 一条脏行整页白屏的源头，最重要）
- `get-terrain` 的请求（`mode`/`bbox`/`name`）与响应（`cells`/`columns`/`bbox`/`stats`/base64 字段）
- agents 控制事件入参：`start-agent` / `stop-agent` / `restart-agent` / `destroy-agent`，含 SEC-07 的 `{requestId}` meta 位置（倒数第二参）

对每个 schema 配 `parseEventPayload(evt, payload)` 风格的薄封装，返回 `{ok:true,data}` 或 `{ok:false,reason}`——**失败必须给可读原因**，不能只 throw。

### 2. 接入一个真实 handler（证明有用，不是摆设）

在 `mindserver.js` 里选 **`state-update` 的入站处理**接入校验（若入站无此事件，则接 `get-terrain` 的入参）。

**关键分寸**：生产路径**不要**对每条出站广播做全量校验——40 个 handler、每秒多次广播，那是纯开销。正确做法：
- 入站：总是校验（成本只在用户操作时）
- 出站：仅 `NODE_ENV=development` 或显式开关时校验
- 两处都要注释说明为什么这样分

只改接入点，`mindserver.js` 其余逻辑一行不动。

### 3. 生成器加 `--check` 的可用性

`gen_api_types.mjs` 已有 `--check`。请确认并演示：手工改坏 `types.gen.ts` 后 `--check` 必须 exit 1，并给出「怎么重新生成」的一行提示。这条会成为 CI/发布门禁。

## 验收

1. `node --check` 新文件全过；`npx eslint src` 0 problems（注意：`tools/` 不在 lint 覆盖面，别加进去，上一轮 captain 加过导致 272 个假红）。
2. 生成器连跑两次逐字节相同；`--check` 在改坏后 exit 1。
3. 三例校验：合法 payload 通过 / 缺字段被拒 / 类型错被拒，后两例原因必须可读（贴原文）。
4. `cd mindcraft && node tools/unit_all.mjs` ⇒ **165/165**（必须在 `mindcraft/` 下跑，从仓库根跑会因相对路径全部 ENOENT）。
5. `node tools/test_codes.mjs` ⇒ 6/0（协议层码不要塞进 `contract.CODES`）。

## 产出

追加到 `docs/arch/p0-contract.md`：新增/补齐的 schema 清单、接入点前后对比、三例校验输出、`--check` 演示、以及**哪些字段还表达不出来**（生成器不支持的 JSON Schema 子集）。
