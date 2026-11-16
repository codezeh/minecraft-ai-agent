# P0 前端：`types.ts` 收敛为薄扩展层 —— 执行记录

> 执行者：web-owner ｜ 任务书：`docs/arch/tasks/p0-web.md` ｜ 前置：`docs/arch/p0-contract.md`（契约层已做实）
> 结论：**`types.ts` 里与服务端契约重复的手写定义已清零**（223 → **177** 行），
> typecheck 探针法与实跑均绿，`npm run build` 过；**没有为了编过去写一个 `as`/`any`**，
> 反而顺手删掉了 3 处历史遗留的 `as any` / `any`。产物（`dist`）一条未提交。

## 1. 删掉了哪些定义（全部改为从 `types.gen.ts` 转出）

`types.ts` 现在是 `export type * from './types.gen'` + 少量扩展。删掉的手写重复定义：

| 原手写定义 | 处置 | 依据 |
| --- | --- | --- |
| `interface FullState`（32 行） | **删** | `types.gen.ts:23` 已有同形（且更准：`facing` 必填、`lastFailure: unknown`、带 `sampledAt`/`sampleStale`） |
| `interface TerrainResult`（14 行） | **删**，改用生成的 `TerrainResponse`（判别联合） | `types.gen.ts:44`；手写那份是"所有字段都可选"的宽形状，正是漂移温床 |
| `interface Vec3`（1 行） | **删** | `types.gen.ts:50` |
| `const T`（方块码表，10 行） | **删**（全仓 0 引用） | 它是"码值 → 名字"的第二份拷贝；前端实际只用 `TYPE_META`，码值本身在 `TerrainSuccess.types` 里 |

用 `export type *`（而不是逐个列名字转出）是有意的：以后 schema 加一条 → 重新生成即可，
**不用再回来维护这个文件**（手写清单就是下一份"手抄同步"债）。下游 5 处 import 一行未改。

## 2. 保留清单与原因（每处都注明了"为什么不是生成的"）

保留 = 生成器**表达不了**的东西，共 13 项，分三类：

### 2.1 契约缺口（服务端有形状，但没登记进 `SCHEMAS`）—— 10 项

| 定义 | 为什么不是生成的 |
| --- | --- |
| `AgentInfo` | `agents-status` 未登记进 `src/api/index.js` 的 `EVENT_SCHEMAS`（p0-contract §6.3-2） |
| `TeamMemberRow` / `TeamRow` / `TeamChestRow` | `board.js` 的 schema 未进 `SCHEMAS`（§6.3-4）：`team:list`、`team:chest-list` |
| `StockItemRow` / `StockContainerRow` / `ReservationRow` / `LedgerRow` | 同上：`inventory:snapshot`、`inventory:ledger` |
| `VisitGrantRow` / `KnownPeerRow` / `AllowedPeerRow` / `FederationStatusResult` | `federation-status` 未登记（§6.3-2 的"其余 handler"） |

★ 这一组**是债不是设计**：契约层把 `board.js` / `federation-status` 登记进 `SCHEMAS` 之后，
这 10 个定义应当**整段删除**（`types.ts` 会掉到 ~55 行）。已在 §7 报给 contract-owner。

### 2.2 前端自己的字段 —— 1 项

| 定义 | 为什么不是生成的 |
| --- | --- |
| `GlobalEventRow` | `events:since` 服务端**还没接**（wiring-web.md §5）；且 `payloadText` 是**客户端预计算**字段（WEB-07 去重计算），服务端永远不会发 ⇒ 生成类型里不该有它 |

### 2.3 UI 专用常量 —— 1 项

| 定义 | 为什么不是生成的 |
| --- | --- |
| `TYPE_META`（码 → 中文名/颜色） | 生成器只 emit **类型**不 emit 值；而且"显示成什么颜色"是前端职责，不是服务端契约 |

## 3. 生成类型更严而报错的地方：`as`/`any` 冲突清单

**没有一处是"服务端 schema 写窄了"** —— 三处全是**前端用法错了**，按任务书要求改前端：

| # | 报错点 | 归因 | 处置 |
| --- | --- | --- | --- |
| 1 | `terrain.ts` `terrain.stats = res?.reason` —— `reason` 只在 `ok:false` 分支上存在 | **前端用法错**（旧代码依赖"所有字段都可选"的宽形状） | 改成显式判别 `if (!res \|\| !res.ok)`，失败分支里再取 `res.reason` |
| 2 | `terrain.ts` `(res as any).dtype`（2 处） | **前端用法错**（旧代码靠 `as any` 绕过） | `dtype` 已由契约生成（`'int16' \| 'int32'`）⇒ 直接 `res.dtype`，**删掉 2 个 `as any`** |
| 3 | `StatusCard.vue` `f.message \|\| f.code`（`lastFailure` 从 `any` 变 `unknown`） | **前端用法错**（靠 `any` 直接取属性） | 用 `'message' in f` / `'code' in f` 逐字段收窄，**不写 `as`** |
| 4（附带） | `terrain.ts` `(st?.gameplay as any)?.dimension` | 历史遗留 `as any`（不是本次报错，但同一类病） | 契约给了 `gameplay.dimension: string` ⇒ 改 `st?.gameplay?.dimension`，再删 1 个 `as any` |
| 5（附带） | `GlobalEventRow.payload: any` | 历史遗留 `any` | 改 `unknown`（唯一入口 `payloadText()` 照样收，先过 `redactPayload`） |

`FullState.facing` 从"可选"变"必填"、`lastFailure` 从 `any` 变 `unknown`：**前端调用点本来就用
`?.` / 可选链容错**，所以这两条没有引发改动 —— 这正是"契约变严、前端不变"的正常结果。

★ 还留着的 `any` 都在**边界**上（`isFullState(v: any)` 类型守卫的入参、socket 回调的 `p: any`、
`catch (e: any)`）。它们不进 `types.ts`，且守卫函数本身就是"把 any 收窄成 FullState"的闸门；
本轮不动（改它们属于边界重构，超出"只加壳不改芯"）。

## 4. 探针证据（证明 typecheck 非空转）

探针文件 `web/src/api/__typecheck_probe.ts`（临时，取证后已删），从 `./types` 取类型并**故意写错**：

```ts
import type { FullState, TerrainResponse } from './types'
const probeFullState: FullState = { name: 'bot' }      // 缺 7 个必填字段
const probeTerrain: TerrainResponse = { ok: true }     // 缺 mode/lod/bbox/origin/…
```

**① 带探针** —— `cd web && npm run typecheck`：

```
src/api/__typecheck_probe.ts(3,7): error TS2740: Type '{ name: string; }' is missing the following properties
  from type 'FullState': gameplay, action, surroundings, inventory, and 3 more.
src/api/__typecheck_probe.ts(4,7): error TS2322: Type '{ ok: true; }' is not assignable to type 'TerrainResponse'.
  Type '{ ok: true; }' is missing the following properties from type '{ ok: true; mode: …; pos: string; … }':
  mode, lod, bbox, origin, and 4 more.
PROBE_EXIT=2                      ← ★ 非 0（证明这两个类型不是 any/unknown）
```

**② 删掉探针** —— 同一条命令：

```
AFTER_EXIT=0                      ← ★ 0
```

两次都贴了退出码：`2` → `0`。改动前同一命令也是 `0`（基线干净），所以这个 `2` 确实来自探针，
不是"本来就有一堆错误、看起来非空转"。

## 5. 前后行数与改动面

| 文件 | 变化 | 说明 |
| --- | --- | --- |
| `web/src/api/types.ts` | **223 → 177 行**（−46，−21%） | 4 个重复定义删除；剩 177 行的构成见下 |
| `web/src/stores/agents.ts` | 5 行（纯改名） | `TerrainResult` → 生成的 `TerrainResponse` |
| `web/src/stores/terrain.ts` | +34/−16 | `ok` 判别 + 删 3 处 `as any` |
| `web/src/components/StatusCard.vue` | +16/−2 | `lastFailure: unknown` 的 `in` 收窄 |
| `web/scripts/offline-audit-web-batch2.mjs` | 1 条断言的代理文本 | 见 §6.3 |

**177 行的构成（没有一行是契约复写）**：

| 部分 | 行数 | 性质 |
| --- | --- | --- |
| 文件头纪律说明 + `export type *` 转出 | ~22 | 薄层本体 |
| 契约缺口 10 个定义 | ~120 | **债**（§2.1，补齐后删除） |
| `GlobalEventRow`（含 `payloadText`） | ~24 | 前端派生 |
| `TYPE_META` + `AgentInfo` | ~14 | UI 常量 / 契约缺口 |

为什么不继续压：剩下的行几乎全是 §2.1 那 10 个 DTO 的**字段列表**。前端再"瘦"只能靠
契约层把 `board.js` / `federation-status` 登记进 `SCHEMAS` —— 那是 contract-owner 的活，
不是前端复制一遍字段的理由（也不可能靠搬去另一个文件变少）。

## 6. 验证命令与结果

### 6.1 任务书四道验收

| # | 验收项 | 命令 | 结果 |
| --- | --- | --- | --- |
| 1 | 类型检查 | `cd web && npm run typecheck` | **exit 0**（改动前也是 0；探针期 2，见 §4） |
| 2 | 探针法 | 同上（带/不带探针） | `2` / `0` |
| 3 | 构建 | `cd web && npm run build` | **exit 0**，`✓ built in 1.57s` |
| 4 | 产物不入库 | `git status --porcelain \| grep -i dist` | 空（`/web/dist/` 在 `.gitignore:17`） |

### 6.2 前端既有离线门禁（`web/scripts/`，逐个跑）

| 脚本 | 结果 |
| --- | --- |
| `state-freshness-unit.mjs` | 92 passed / 0 failed |
| `ack-offline-unit.mjs` | 24 passed / 0 failed |
| `config-patch-unit.mjs` | 50 passed / 0 failed |
| `identity-receipt-unit.mjs` | 49 passed / 0 failed |
| `world-events-race-unit.mjs` | 20 passed / 0 failed |
| `offline-audit-web-batch2.mjs` | 36 passed / **2 failed（改动前就红，见 6.3）** |
| `offline-audit-web001.mjs` | 28 passed / **1 failed（改动前就红，见 6.3）** |

### 6.3 为什么会有"红"的：一条是我改的代理文本，三条是历史遗留

| 断言 | 状态 | 说明 |
| --- | --- | --- |
| `batch2` WEB-007「数据无效时把 decoded 清成 null」 | **本轮修改代理文本** | 原断言盯 `terrain.stats = res?.reason` 这个**字符串**；生成类型下该写法已不可能编过。仍盯同一件事：`decoded = null` 且原因落到 `stats`（`/terrain\.stats = [^\n]*reason/`）。行为断言强度未降 |
| `batch2` WEB-004「容量不足时重建且记录 `_cap`」 | 改动前就红 | `TerrainCanvas.vue`（本轮**未改**）里 `HEAD` 就 0 处 `_cap = Math.max(1, needed)` |
| `batch2` WEB-010「面实例与失败点都调 refreshBounds」 | 改动前就红 | `HEAD` 里 `refreshBounds(failMesh)` ×2 但 `refreshBounds(mesh)` 只 ×1 |
| `web001` E「`agentAction()` 走 `emitControl`」 | 改动前就红 | 断言盯 `emitControl(evt, a.name)`；SEC-07 之后代码是 `emitControlWithId(evt, rid, a.name)`（`HEAD` 已如此） |

三条历史红已用 `git show HEAD:<file>` 具体核对过（不是"我没跑"）：**它们与本次改动无关**，
按纪律不顺手改别人的断言，只在这里登记。

另：`mindcraft/tools/web_dist_manifest_unit.mjs` 现在 **9 passed / 1 failed**
（"产物绑定的源码指纹与当前 `web/src` 一致"）—— 因为改了 `web/src` 而**没有重建产物**。
这是**预期内**：任务书要求"产物由单独的产物重建流程处理"，本轮不碰产物。修法（whoever 跑产物流程）：

```bash
cd web && npm run build
node ../mindcraft/tools/sync_web_dist.mjs     # 重算 mindcraft/web-dist + MANIFEST 指纹
```

`mindcraft/` 整个目录在 `.gitignore:13`，所以这条红**不会**混进任何提交。

## 7. 报给 contract-owner 的事项

1. **`AgentInfo`（`agents-status`）没有契约**：前端唯一的 `agents` 列表类型还是手抄。
2. **`board.js` 的 schema 没进 `SCHEMAS`**：`TeamRow` 等 7 个 DTO 仍是手抄（本条 p0-contract §6.3-4 已登记，这里确认它挡着前端瘦身）。
3. **`federation-status` 没有契约**：`FederationStatusResult` / `VisitGrantRow` / `KnownPeerRow` / `AllowedPeerRow` 手抄。
4. **`events:since` 事件不存在**（服务端未接）：`GlobalEventRow` 的契约形状只能先按 `global_store.rowToEvent` 约定。

> 结论：**没有"schema 写窄了"的情况需要改后端**。上面 4 条是**覆盖面缺口**——
> 补齐后 `types.ts` 可从 177 行降到 ~55 行，且前端零改动（只删解释性段落）。

## 8. 回退

纯前端改动，逐文件独立可回退：

| 文件 | 回退动作 |
| --- | --- |
| `web/src/api/types.ts` | 还原该文件（4 个定义回来） |
| `web/src/stores/agents.ts` / `terrain.ts` / `StatusCard.vue` | 还原对应文件（`TerrainResult` 名字与宽形状回来） |
| `web/scripts/offline-audit-web-batch2.mjs` | 还原那 1 条断言的代理文本 |

`types.gen.ts` **本轮未改**（改动树里的那份是契约层上一次重新生成的，hash `bcf667c00fc5…` 与 p0-contract §1.2 记录一致）。
