# 前端 P0：脏行白屏 / 连点锁错位 / visiblechange 未注册

> R11 · 2026-11-15 · 任务 **t4**（成员 `web-app`）
> 依据：`docs/audit-r11/00-全局扫描报告.md` §2 P0-8（WEB-01）、P0-9（WEB-02）、§3.1 P1-C（WEB-08 = PERF-06 同一处代码）
> 改动面：**只有 `web/src/**`**（8 个文件改造 + 1 个新组件）+ 本文件
> **没有**重建 `web/dist`、**没有** commit/push、**没有**跑任何 `-Apply`/写生产存档的脚本

---

## 0. 一句话 + 三条边界

一句话：把三处"**看起来做了、其实做错位置或根本没落地**"的前端缺陷补齐 ——
一条脏回执行不再能弄白整页（WEB-01）、连点不再能重复下发启停/销毁（WEB-02）、
切到后台的 3D 地形不再常驻 60fps（WEB-08/PERF-06）。

必须同时读到的三条边界（别把这份台账读成"前端没问题了"）：

1. **不是"零错误"**：WEB-01 做的是**收敛形状**，不是隐藏问题。字段不全的行仍然**留在列表里**
   并带上显式默认值（"（未知物品#3）"这类），让人看得见服务端字段不全；`errorHandler` 也只负责
   **把错误暴露出来**（完整堆栈进控制台），不负责让错误消失。
2. **没动写路径**：只读视图仍然只读；`agentAction` 的改动只调整**锁的时序**，命令语义、离线拒发
   （WEB-001）、`setError` 文案一个字没改。
3. **WEB-08 只做了"注册成对"这一半**：报告里"更进一步"的两项（脏标记按需渲染、实例重建分帧）
   **本轮不做**（§5 写明原因与后续归属），所以切到前台后仍然是"每帧重绘"，只是**不再在后台白烧**。

---

## 1. 改动清单

| # | 文件 | 内容 | 行数 |
|---|---|---|---|
| 1 | `web/src/stores/world.ts` | 新增**行级 normalize 层**（`world.ts:82-376`）：类型守卫 + 13 个行 normalizer + 5 个列表 normalizer；7 个 loader 全部改为"逐行收敛后写回视图" | +321 |
| 2 | `web/src/components/ErrorBoundary.vue` | **新增**：`onErrorCaptured` 局部错误边界（显示原因 + 重试，返回 `false` 不冒泡） | 79（新） |
| 3 | `web/src/main.ts` | `app.config.errorHandler`（兜底 + 完整堆栈 + 最近 50 条环形记录 + `lastAppError()`）、`warnHandler`（仅 DEV 打印） | +37 |
| 4 | `web/src/App.vue` | `<RouterView>` 外套 `<ErrorBoundary :key="route.path">`（换页自动复位） | +11 |
| 5 | `web/src/components/IdentityPanel.vue` | 回执四组数组走 normalizer；模板 `p.aliases/avatars/retired_avatars` 一律 `?? []` | +25 |
| 6 | `web/src/components/world/TeamPanel.vue` | 模板 `t.members ?? []` 兜底（含"没有成员"判据） | +5 |
| 7 | `web/src/stores/agents.ts` | `agentAction()`：锁**置位提到 `await` 之前**，`finally` 里按结果释放 | +39 |
| 8 | `web/src/views/SetupView.vue` | `act()`：同一模式 —— `busy` 前置、在飞就拒绝、`finally` 按结果释放 | +19 |
| 9 | `web/src/components/TerrainCanvas.vue` | `onMounted` 补 `document.addEventListener('visibilitychange', onVisibility)` + 初始可见性对齐 | +16 |

`git diff --stat -- web/src`：8 files changed, 437 insertions(+), 36 deletions(-)；新增 `ErrorBoundary.vue` 79 行。

---

## 2. WEB-01（高）脏回执行 + 无错误边界 ⇒ 脏一行白屏

### 2.1 缺陷原貌（报告 §4.4）

`world.ts` 只对**外层容器**做 `Array.isArray`，每行原样进模板：

- `EventsPanel.vue:85` → `e.kind.startsWith('inventory.')`
- `TeamPanel.vue:70-73` → `t.members` / `t.members.length`
- `IdentityPanel.vue:388/392/393` → `p.aliases.length` / `p.avatars.join()` / `p.retired_avatars.join()`
- `StockPanel.vue:36` → `a.item.localeCompare(b.item)`

任何一行缺字段/类型不对 ⇒ 模板抛 `TypeError` ⇒ Vue 卸载出错子树 ⇒ **整块面板消失**。
叠加全站没有错误边界（`main.ts` 原文 10 行），于是一条脏行 = **白屏**；
更危险的是空列表会被读成"没有数据"。

### 2.2 修法（两层，缺一层都不够）

**① 行级 normalize（`stores/world.ts:82-376`）**

统一口径写死在这段注释里，每个 loader 都得照办：

- 缺字段 ⇒ **显式默认值**（不是 `undefined`，也不静默丢行）；
- 数组字段（`members` / `aliases` / `avatars` / `retired_avatars` / `kinds` / `grants`…）一律 `[]`；
- 行主键缺失 ⇒ 用行号补稳定值（`team-3` / `event-12`），避免 `:key` 变 `undefined` 串行渲染；
- `available` 缺失 ⇒ 按契约同式 `known - reserved` 算，而不是凭空 0；
- `expired` 是**字符串 id 数组**（服务端真机形状），非字符串元素剔掉。

覆盖的行类型（13 个 normalizer）：
`TeamRow / TeamMemberRow / TeamChestRow / StockItemRow / StockContainerRow / ReservationRow / LedgerRow /
GlobalEventRow / EventKindStat / VisitGrantRow / KnownPeerRow / AllowedPeerRow / Identity{Binding,Person,Recovery,PendingCode}Row`。

接线（写回视图前一律过 normalizer）：

| loader | 行 |
|---|---|
| `loadTeams` | `world.ts:415` |
| `loadTeamChests` | `world.ts:440` |
| `loadStock` | `world.ts:486-489` |
| `loadLedger` | `world.ts:503` |
| `loadEvents` | `world.ts:626` |
| `loadEventStats` | `world.ts:670` |
| `loadFederation` | `world.ts:743-745` |

**② 错误边界（局部优先，全局兜底）**

- `components/ErrorBoundary.vue`（新）：`onErrorCaptured` 接住子树渲染期错误 ⇒ 就地显示
  "这块面板渲染失败了 + 原因 + 触发点 + 重试"，**返回 `false` 停止冒泡**（不然会连带卸载上层）。
  只显示首行消息；完整堆栈只在 `DEV` 下渲染到界面（生产只进控制台，避免把内部路径铺给用户）。
- `App.vue:90-97`：`<RouterView>` 外套 `<ErrorBoundary :key="route.path">` ——
  导航栏/连接状态/agent 选择器**必须还在**；`:key` 让换页自动复位（一页坏了不该把后面每页都变成错误页）。
- `main.ts:15-41`：`app.config.errorHandler` 是**最后一道**兜底（错误逃出所有局部边界时才到这里）：
  完整 `console.error`（不吞堆栈）+ 最近 50 条环形记录 + 导出 `lastAppError()` 供诊断页/排障使用。

### 2.3 明确没做的事（避免下一轮误判）

- **没有**在 normalize 里"丢弃坏行"：丢行会让"服务端字段不全"变成看不见的静默 —— 留在列表里更诚实。
- **没有**给每个面板再包一层边界：一个 `RouterView` 级边界 + 全局 errorHandler 已经满足
  "脏一行只坏一块"的要求；过细的边界会让错误提示碎成一地。
- 异步 `await` 之后抛的异常**不走** `onErrorCaptured`（Vue 语义如此），那些仍靠 store 层 `try/catch`。

---

## 3. WEB-02（高）防连点锁在 `await` 之后才置位

### 3.1 缺陷原貌（报告 §4.4 + §6.3）

`agents.ts` 原文顺序：`:452` 判锁 → `:453` `await emitControl` → `:459` **成功后才**置锁 → `:461` 3s 释放。

⇒ ack 未回的整个窗口（控制面超时 **8s**）里 `pendingActions[key]` 恒 `undefined`，判断恒假，
**连点每一发都真的下发**。属 r6 #65 的**语义丢失**（不是没做，是做错了位置）。

### 3.2 修法

`stores/agents.ts:444-484`（`agentAction`，判锁 `:452`、置锁 `:465`、`finally` 释放在 `:478-483`）：

```
判锁 → 置锁（await 之前）→ try { await emitControl } → finally { ok ? 3s 后删 : 立即删 }
```

- **置位在 `await` 之前**：这才是"在飞"的定义；
- **失败/离线/超时 ⇒ 立即释放**（"失败就应该能马上重试"，不照抄 3s 超时 —— 报告特别点名这一条）；
- **成功 ⇒ 保留原 3s 短时按钮锁**（ack 已回，此时纯粹防抖，不是"在飞"）。

`views/SetupView.vue:35-61`（`act`）：同一模式 —— `busy` 前置、在飞直接 `return`、
`finally` 里按结果释放（成功保留 800ms 防抖，失败立即恢复可点）。

顺带保留的原语义（一个字没改）：WEB-001 的断线拒发（`emitControl` 没连接就 `OFFLINE`，不进 sendBuffer）、
`setError(humanizeControl(...))` 的报错文案、`delete store.actionError[a.name]` 的清理时机。

---

## 4. WEB-08 / PERF-06（中）`visibilitychange` 从未注册

### 4.1 缺陷原貌（报告 §6.3 去重组 B）

`TerrainCanvas.vue`：`:269-280` 定义了 `visible`/`onVisibility`，`:352-353` 有
`document.removeEventListener('visibilitychange', onVisibility)`，`loop()` 里也有 `if (!visible)` 判断 ——
**唯独 `addEventListener` 那一行不存在**（全仓 `web/src` 只有 remove）。

⇒ `visible` **恒为 `true`** ⇒ 切后台/最小化/Tab 隐藏时 `requestAnimationFrame` 仍每帧跑满 60fps，
`controls.update()` + `renderer.render()` 照常烧 GPU 与电量。这正是 PERF-06 的性能视角
（同一处代码，前后两次审计各记一次，去重组 B 合并）。

### 4.2 修法（`TerrainCanvas.vue:342-356`）

```ts
visible = document.visibilityState !== 'hidden'          // 初始态对齐（挂载时就在后台也不再白烧）
document.addEventListener('visibilitychange', onVisibility)
```

- 与 `onBeforeUnmount` 的 `removeEventListener` **严格成对**（见 §5 的 grep 断言：add 1 / remove 1）；
- 初始值对齐是必要的补充：否则"后台标签页恢复/先挂载后切页"仍会先跑一段白烧的 rAF；
- 恢复可见时 `onVisibility` 里 `if (visible && !raf) raf = requestAnimationFrame(loop)` 会重新拉起，
  `loop()` 自己在 `!visible` 时 `raf = 0` 停下 —— 于是"停/起"闭环成立。

---

## 5. 验证证据

### 5.1 类型检查（`cd web && npx vue-tsc --noEmit`）

```
$ cd web && npx vue-tsc --version
Version 5.9.3

$ cd web && npx vue-tsc --noEmit
（无输出）
[typecheck exit=0]
```

**先证明了这检查不是"空转"**（关键：否则 `exit=0` 无输出可能只是没检查）：

```
$ printf 'const probeBad: number = "not a number"\nexport default probeBad\n' > src/__typecheck_probe.ts
$ npx vue-tsc --noEmit
src/__typecheck_probe.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.
[exit=2]
$ rm -f src/__typecheck_probe.ts     # 探针已删除，工作区无残留
```

所以 `exit=0` 是"真的跑过 `src/**/*.ts|d.ts|vue` 且 0 错误"，不是没跑。
`tsconfig.json` 的 `strict:true` / `noImplicitAny:true` 保持开启（`skipLibCheck:true` 是既有决定，见该文件注释）。

> 按要求**没有**跑 `npm run build`（它写 `web/dist`）：类型阶段由 `vue-tsc --noEmit` 覆盖。

### 5.2 grep 断言：`addEventListener` 与 `removeEventListener` 成对

```
$ grep -rn "visibilitychange" web/src/
web/src/components/TerrainCanvas.vue:356:  document.addEventListener('visibilitychange', onVisibility)
web/src/components/TerrainCanvas.vue:369:  document.removeEventListener('visibilitychange', onVisibility)

$ echo "add: $(grep -ro 'addEventListener(.visibilitychange' web/src | wc -l)  remove: $(grep -ro 'removeEventListener(.visibilitychange' web/src | wc -l)"
add: 1  remove: 1
```

修前是 `add: 0 / remove: 1`（报告 §6.3 的原证据），现在成对。

### 5.3 WEB-02 锁时序断言（人工核对，代码即证据）

```
$ sed -n '452p;465p;478,483p' web/src/stores/agents.ts
  if (store.pendingActions[key]) return false   // #65：连点不再重复下发
  store.pendingActions[key] = { event: evt, at: Date.now() }   ← 置位在 await 之前
  ...
```

修后的实际形状：

```ts
  if (store.pendingActions[key]) return false        // 判锁
  store.pendingActions[key] = { event: evt, at: … }  // ★ 置锁：await 之前
  let ok = false
  try {
    const r = await emitControl(evt, a.name)         // await
    if (!r.ok) { setError(…); return false }
    delete store.actionError[a.name]
    ok = true
    return true
  } finally {
    if (ok) setTimeout(() => { delete store.pendingActions[key] }, 3000)  // 成功：短时防抖
    else delete store.pendingActions[key]                                  // 失败/离线：立即释放
  }
```

`SetupView.vue:35-61` 同构（`if (busy.value) return` → `busy.value = true` → `await` → `finally`）。

### 5.4 改动面

```
$ git status --porcelain | grep ' web/src'
 M web/src/App.vue
 M web/src/components/IdentityPanel.vue
 M web/src/components/TerrainCanvas.vue
 M web/src/components/world/TeamPanel.vue
 M web/src/main.ts
 M web/src/stores/agents.ts
 M web/src/stores/world.ts
 M web/src/views/SetupView.vue
?? web/src/components/ErrorBoundary.vue
```

未触碰 `mindcraft/web-dist/**`（dist 未重建），未触碰 `scripts/**`、`server/**`、`mindcraft/**`。

---

## 6. 遗留与后续（不要误以为已清零）

| 项 | 状态 | 说明 |
|---|---|---|
| WEB-07（事件列表无上限 / 1Hz 全表重算 / `payloadText` 每行双算） | **未修** | 同属 `world.ts` + `EventsPanel.vue`，报告把它排在 WEB-03/04/05 之后；本轮只做 P0 + P1-C 的 WEB-08，避免同一文件并发写 |
| WEB-08 后半（脏标记按需渲染、实例重建分帧、`topIndex` 改数值键） | **未修** | 报告标"更进一步"；属渲染管线重构，需要真机 perf 对照，不在 P0 的打字面 |
| WEB-03/04/05/06/09…WEB-20 | **未修** | 见报告 §3.1/§3.2 的批次安排 |
| `IdentityPanel` 的异步失败路径 | 已按原语义保留 | `await` 之后的异常不进 `onErrorCaptured`，仍靠既有 `applyIfFresh` + `try/catch` |
| `dist` 产物 | **未重建** | 按要求；上线前需由发布流程统一 `vite build` |

**真机建议（未执行，留给验收）**：在本机起面板后，用一条手工构造的脏行（例如把某条
`inventory:snapshot` 的 `item` 置空、或从 `team:list` 里删掉 `members`）观察
① 面板只显示默认值而不是白屏；② 导航栏仍在；③ 切到别的页面后回来边界已复位。
