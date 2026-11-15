# 前端与 API 层审计（web/src）— global-scan-r11 / t4

- 审计对象：`web/src`（Vue 3 + TS + Vite）、`web/index.html`、`web/vite.config.ts`、`web/src/api/ack-core.mjs`
- 审计方式：**只读**静态审计。逐文件通读 + 逐条 grep 核对行号；**未运行应用、未构建 dist、未改动任何源码**。
- 行号口径：全部为 `E:\我的世界ai` 下的 UTF-8 行号，已用 `read`/`grep -n` 逐条复核（见文末「核对方法」）。
- 覆盖文件（38 个，全量）：`api/*`（4）、`stores/*`（10）、`views/*`（8）、`components/*`（含 `components/world/*`，9）、`types/three-shim.d.ts`、`main.ts`、`router.ts`、`App.vue`、`styles/tokens.css`、`index.html`、`vite.config.ts`、`package.json`。

## 0. 结论摘要

| 严重度 | 条数 | 说明 |
|---|---|---|
| 阻断 | 0 | 本层未发现可直接被外部利用、或必然导致数据损坏的缺陷 |
| 高 | 2 | WEB-01（未校验回执行直接进模板 + 无错误边界）、WEB-02（控制面连点竞态） |
| 中 | 8 | WEB-03 ~ WEB-10 |
| 低 | 11 | WEB-11 ~ WEB-21 |

一句话结论：**这一层的"安全"做得比"健壮性"好** —— XSS 面被彻底消除（全仓零 `v-html`）、ack 三态语义与竞态守卫是认真做过的；真正剩下的风险集中在三处：**(a) 服务端回执的形状没人校验，脏一行就整页白屏，而全站没有错误边界兜底；(b) 控制类按钮的"防连点"锁置位时机都在 `await` 之后，等于没锁；(c) 只读视图的时间列按 1 Hz 全表重算 + 事件列表无上限累积，长开页面会持续吃掉 CPU/内存。**

---

## 1. 安全 / 渲染注入（XSS）

### WEB-10 快捷指令把用户输入直接拼进命令串，未做引号/括号转义（中）

- 位置：`web/src/components/QuickCommands.vue:32`、`web/src/components/QuickCommands.vue:38`
- 证据摘录：
  ```ts
  // QuickCommands.vue:31-41
  cmd: `!goToPlayer("${targetPlayer.value}")`,
  cmd: `!followPlayer("${targetPlayer.value}", 3)`,
  ```
  其中 `targetPlayer = computed(() => player.value.trim() || nearbyPlayer.value)`（`:17`），`player` 是自由文本输入框（`:55`），`nearbyPlayer` 取自 `currentState.nearby.humanPlayers[0]`（`:12-15`）。
- 影响：命令解析器（`src/agent/commands/index.js` 的 `commandRegex`）按 `"双引号字符串"` 切参。玩家名里若含 `"` / `)` / `,`，就会把一条命令切成多条或改变参数个数，例如输入 `a"), !stay(-1), ("b` 实际下发的是 `!goToPlayer("a"), !stay(-1), ("b")`。**边界说明（不夸大）**：这条通道的权限主体就是面板操作者本人，且 MC 玩家名被限制为 `[A-Za-z0-9_]`（`SettingsView.vue:154` 同一条正则），所以**不构成越权**；风险是"一次点击意外触发一串命令"，其中可能包含 `!stop` 这类破坏当前任务的动作。
- 修复建议：在 `fire()` 前对参数做白名单转义（`name.replace(/["\\]/g, '')` 或改用命令层支持的转义方式），并在 `targetPlayer` 上做 `^[A-Za-z0-9_]{1,16}$` 校验后禁用按钮；`quick` 数组里改存 `{cmd, args}` 由单一拼装函数生成，避免第二处再拼一次。
- 验证方式：给 `player` 输入 `a"), !stop, ("b`，点「过来」，在 `DebugView → 输出日志` 里确认下发的是**一条**命令且参数被剥离；或对拼装函数写单测断言输出中 `"` 计数恒为 2。

### WEB-21 面板没有 CSP，XSS 防护完全依赖"没有 v-html"这一人工约定（低）

- 位置：`web/index.html:1-12`
- 证据摘录：`web/index.html` 全文无 `<meta http-equiv="Content-Security-Policy">`；`grep -rn "Content-Security-Policy" server web --include=*.js --include=*.html` 只命中 `web/node_modules/vite/**`（dev server 内部），**宿主机侧没有任何地方为面板设置 CSP 头**。
- 影响：注入口径目前是干净的（见 §7 已验证项：全仓零 `v-html`/`innerHTML`/`eval`，所有插值默认转义）。但一旦将来有人为了渲染富文本引入 `v-html`，或服务端把 `bot-output` 内容当 HTML 回灌，浏览器侧将**没有任何第二道闸**。
- 修复建议：优先在 HTTP 层加 CSP（`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`，`style-src 'self' 'unsafe-inline'` 因 Vue scoped style 需要），这属服务端改动、超出本任务范围；前端侧可先在 `index.html` 加一条同口径 meta 作为兜底，并在 code-review 清单里把 `v-html` 列为红线。
- 验证方式：`curl -sI http://127.0.0.1:8080/console/ | grep -i content-security-policy`；或在浏览器 DevTools → Network → 文档响应头确认。

---

## 2. 类型安全 / 协议校验（对照 types.ts 与实际使用）

### WEB-01 只读回执的行没有形状校验，直接进模板取成员；全站又没有错误边界（高）

- 位置：`web/src/components/world/EventsPanel.vue:85`、`web/src/components/world/TeamPanel.vue:73`、`web/src/components/IdentityPanel.vue:388`、`web/src/components/IdentityPanel.vue:392-393`、`web/src/components/world/StockPanel.vue:36`、`web/src/main.ts:1-10`
- 证据摘录：
  ```vue
  <!-- EventsPanel.vue:85 —— e.kind 由服务端给，行本身未校验 -->
  <span class="tag" :class="e.kind.startsWith('inventory.') ? ...">{{ e.kind }}</span>
  ```
  ```vue
  <!-- TeamPanel.vue:73 —— store 侧用 (t.members || []) 兜了，模板侧没有 -->
  <span v-if="!t.members.length" class="faint">没有成员</span>
  ```
  ```vue
  <!-- IdentityPanel.vue:388/392/393 —— aliases / avatars / retired_avatars 三个数组字段 -->
  <span v-if="p.aliases.length" class="faint">别名 {{ p.aliases.join(' / ') }}</span>
  <span>分身：{{ p.avatars.length ? p.avatars.join('、') : '（无）' }}</span>
  ```
  ```ts
  // StockPanel.vue:36 —— item 为 undefined 时 localeCompare 直接抛
  .sort((a, b) => a.available - b.available || a.item.localeCompare(b.item))
  ```
  `main.ts` 全文 10 行，只有 `initStore()/initDiag()/createApp().use(router).mount()`，**没有** `app.config.errorHandler` 或 `onErrorCaptured`。
- 影响：`world.ts:120/144/190-193/330/446-448` 只对**外层容器**做了 `Array.isArray` 兜底，**没有校验每一行的字段**（对比 `agents.ts:222-235` 的 `isFullState`：状态帧是校验过的，只读视图没有）。服务端一条缺字段的行（旧版本、迁移中间态、手改库）就会让模板抛 `TypeError`；由于没有错误边界，Vue 会卸载出错子树 —— 表现为**整页空白/整块面板消失**，而不是"这一行显示不全"。这是"看起来没坏比坏更危险"的典型面：空列表还能被读成"没数据"。
- 修复建议：
  1. 在 `stores/world.ts` 里补一层行级 normalize（`normalizeEventRow`/`normalizeTeamRow`/…），缺字段给显式默认值并在 `message` 里注明"服务端字段不全"，与 `sanitizeStates` 同一口径；
  2. 模板侧对数组字段一律 `(p.aliases ?? [])`，或改成在 normalize 阶段保证 `string[]` 不变式；
  3. `main.ts` 加全局兜底：`app.config.errorHandler = (e, i, info) => { setError(...); console.error(e) }`，并在 `App.vue` 的 `<RouterView>` 外套一个 `onErrorCaptured` 的局部错误边界组件，把"崩了"变成一条可见提示。
- 验证方式：在 `EventsPanel` 用 devtools 临时把某行改成 `{id:'x', at:Date.now()}`（无 `kind`），刷新页面确认是否白屏；修复后应显示该行"字段不全"且其余行正常。单测层面：给 `normalizeEventRow` 喂 `[{id:'a'}]` 断言返回 `kind === '(未知)'`。

### WEB-06 `call<T>()` 用 `as T` 断言吞掉形状，视图链式取值（中）

- 位置：`web/src/stores/config.ts:153`、`web/src/stores/vault.ts:95`、`web/src/views/SettingsView.vue:202-204`、`web/src/views/SettingsView.vue:581`、`web/src/views/SettingsView.vue:587`、`web/src/views/SettingsView.vue:596`、`web/src/views/SettingsView.vue:602`
- 证据摘录：
  ```ts
  // config.ts:141-153
  const text = await res.text()
  let data: unknown = null
  if (text) { try { data = JSON.parse(text) } catch { data = null } }
  ...
  return data as T          // ← 形状从未校验
  ```
  ```ts
  // SettingsView.vue:202-204
  const policy = computed(() => config.data?.meta.policy ?? null)
  const pendingNetwork = computed(() => config.data?.meta.pendingApply.network === true)
  const backupLog = computed(() => config.data?.meta.backupLogTail ?? { exists: false, lines: [] })
  ```
- 影响：`?.` 只保护了 `config.data` 这一层。服务端只要返回 `{network:…, identity:…}`（缺 `meta`，例如降级到旧版 mindserver、或某次 PUT 后 `loadConfig()` 读到半截响应），`config.data?.meta.policy` 立刻 `TypeError`，`SettingsView` 整页崩掉（`meta` 是 `ConfigResponse` 的必填字段，类型上"应该"在，但运行时没有任何保证）。同理 `vault.ts:104` 的 `vault.items = await call<VaultItem[]>('/items')` 未做 `Array.isArray`，`v-for="it in vault.items"` 遇到对象响应会抛。
- 修复建议：把 `call<T>` 换成 `call(path, guard: (v: unknown) => v is T)` 的校验式签名（或引入极小的 `assertConfigResponse`/`assertVaultItems`），失败时抛 `ConfigError('BAD_SHAPE', …)` 由视图显示"服务端版本不匹配"；视图侧把 `config.data?.meta` 提成 `const meta = computed(() => config.data?.meta ?? null)` 再用 `meta?.policy`。
- 验证方式：`fetch('/api/config').then(r=>r.json())` 手动删掉 `meta` 后塞回 `config.data`（或起一个返回缺字段的桩），确认页面从白屏变为可读错误提示。

### WEB-17 组件层的可选链只保护第一层，与边界校验不对称（低）

- 位置：`web/src/components/StatusCard.vue:46`、`web/src/components/StatusCard.vue:56`、`web/src/components/StatusCard.vue:61`、`web/src/components/StatusCard.vue:75`、`web/src/components/StatusCard.vue:78`、`web/src/components/InventoryGrid.vue:56`、`web/src/views/TerrainView.vue:14`
- 证据摘录：
  ```vue
  <!-- StatusCard.vue:46 -->
  <div class="sub faint">{{ s?.gameplay.biome || '未知群系' }} · {{ s?.gameplay.dimension || '-' }}</div>
  <!-- StatusCard.vue:78 -->
  <span v-if="s?.nearby.humanPlayers.length">{{ s.nearby.humanPlayers.join(', ') }}</span>
  <!-- InventoryGrid.vue:56 -->
  占用 {{ currentState?.inventory.stacksUsed ?? '-' }} / {{ currentState?.inventory.totalSlots ?? '-' }} 格
  ```
  而同文件 `:16-19` 的注释明确写了「原来写 `s.value?.gameplay.health` —— 可选链只保护了 `s`，`gameplay` 是 undefined 时仍然抛」。
- 影响：`script` 里已改成 `g.value?.health`（`:19-21`），但 `template` 里仍是单层可选链 —— 修法只落了一半。当前之所以不炸，是因为 `agents.ts:222-235` 的 `isFullState` 拦住了非 FullState 载荷；**这是唯一的防线**，任何新增的状态写入路径（例如将来接 replay/离线快照、或有人放宽 `isFullState`）都会把 WEB-002 那份崩溃原样带回来，且崩在模板里（比 script 里更难定位）。
- 修复建议：模板统一改成 `s?.gameplay?.biome`、`s?.nearby?.humanPlayers?.length`、`currentState?.inventory?.stacksUsed`；并把 `s` 换成已归一化的 `const g = computed(...)`（StatusCard 已有 `g`，只需模板改用 `g`）。
- 验证方式：把 `isFullState` 临时改成 `return true`，跑一遍控制台页，确认状态卡/背包显示降级文案而不是抛错；恢复后 `npm run build` 应无 TS 报错（`vue-tsc` 不会报，因为类型上字段是必填 —— 这正是本条的成因）。

### WEB-15 保管库条目列表未校验数组（低）

- 位置：`web/src/stores/vault.ts:104`、`web/src/stores/vault.ts:175`
- 证据摘录：
  ```ts
  vault.items = await call<VaultItem[]>('/items')     // :104
  const item = await call<VaultItem>(`/items/${encodeURIComponent(name)}`, { method: 'PUT', ... })  // :175
  ```
- 影响：与 WEB-06 同源。`/api/vault/items` 返回 `{}` 时 `v-for="it in vault.items"` 会渲染出奇怪结果或抛错；`putVaultItem` 里紧接着 `item.name`/`item.hint` 拼 notice，缺字段时提示变成 `已保存 undefined：undefined`。
- 修复建议：`Array.isArray(v) ? v : []`；`putVaultItem` 用 `typeof item?.name === 'string'` 兜底并回退到本地 `name`。
- 验证方式：桩一个返回 `{}` 的 `/api/vault/items`，确认列表显示"暂无条目"而不是抛错。

---

## 3. 状态一致性 / 竞态 / 乐观更新

### WEB-02 控制类按钮的"防连点"锁在 `await` 之后才置位，等于没有锁（高）

- 位置：`web/src/stores/agents.ts:451-461`、`web/src/views/SetupView.vue:44-47`
- 证据摘录：
  ```ts
  // agents.ts:451-461
  const key = `${a.name}:${evt}`
  if (store.pendingActions[key]) return false   // #65：连点不再重复下发
  const r = await emitControl(evt, a.name)      // ← 这里在等 ack（最长 8 秒）
  if (!r.ok) { setError(...); return false }
  store.pendingActions[key] = { event: evt, at: Date.now() }   // ← 锁在这之后才上
  setTimeout(() => { delete store.pendingActions[key] }, 3000)
  ```
  ```ts
  // SetupView.vue:44-47
  const r = await emitControl(evt, name)
  if (!r.ok) { err.value = humanizeControl(r.code, r.message); return }
  busy.value = true                     // ← 同样是 ack 之后才置位
  setTimeout(() => { busy.value = false }, 800)
  ```
- 影响：`emitControl` 的 ack 超时是 8 秒（`socket.ts:166`）。在这 8 秒窗口内 `pendingActions[key]` 仍是 `undefined` ⇒ 判断恒为假 ⇒ **第二次、第三次点击都会真的把事件发出去**。后果按事件分级：`start-agent` 重复下发可能触发两次 spawn 尝试（服务端有 `ALREADY_RUNNING` 兜底，但仍会出现一次成功一次失败的红条）；`destroy-agent` 重复下发则是删除类操作连击。注释里写的"#65：连点不再重复下发"因此在最需要它的场景（网络慢、ack 迟迟不回）恰好失效 —— 这是典型的"锁放错位置"而非"没做"。
- 修复建议：把置位提到 `await` **之前**，并在 `finally` 里按结果释放：
  ```ts
  store.pendingActions[key] = { event: evt, at: Date.now() }
  try {
    const r = await emitControl(evt, a.name)
    ...
  } finally {
    // 成功时保留 3s 视觉锁定，失败/OFFLINE 立即释放
    setTimeout(() => { delete store.pendingActions[key] }, r.ok ? 3000 : 0)
  }
  ```
  `SetupView.act()` 同理（`busy.value = true` 提到 `emitControl` 前，`finally` 复位）。注意保留既有语义：`UNKNOWN_RESULT` 不许自动重试（`socket.ts:51-58` 的口径）。
- 验证方式：把 `emitControl` 的 ack 人为延迟 3 秒（devtools 打桩），快速点 3 次「启动」，观察服务端日志里收到的 `start-agent` 次数应为 **1**（修复后）而不是 3。

### WEB-03 `store.lastError` 直写绕过 `setError()`，时间戳不同步导致报错"秒消失"或"永不消失"（中）

- 位置：`web/src/stores/agents.ts:636`、`web/src/stores/agents.ts:654`、对应清理逻辑 `web/src/stores/agents.ts:396-398`
- 证据摘录：
  ```ts
  // agents.ts:84-92 —— 唯一"正规"写入口，同时维护 lastErrorAt
  export function setError(msg: string) { store.lastError = msg; store.lastErrorAt = Date.now() }
  ```
  ```ts
  // agents.ts:636（地形未连接）与 :654（地形加载失败）—— 绕过 setError
  store.lastError = reason
  ...
  else store.lastError = '地形加载失败：' + (res.reason || 'unknown')
  ```
  ```ts
  // agents.ts:396-398 —— state-update(1 Hz) 里按 lastErrorAt 判断"15 秒前的临时错误自动消失"
  if (store.lastError && store.lastErrorAt && Date.now() - store.lastErrorAt > 15000) dismissError()
  ```
- 影响：两条错误路径都只写了文本、没写时间戳，于是出现两种都错的表现：
  1. `lastErrorAt` 还是**上一条**错误的时间（比如 60 秒前）⇒ 下一帧 `state-update`（≤1s 后）立即 `dismissError()` ⇒ **地形失败提示一闪而过**，用户只看到"点了没反应"；
  2. 若此前从未 `setError`（`lastErrorAt === 0`）⇒ 条件恒假 ⇒ 这条错误**一直挂在顶部横幅**，直到用户手动点 ×。

  `App.vue:81-85` 依赖 `store.lastError` 渲染横幅，读数会被带偏。
- 修复建议：`agents.ts:636/654` 改用 `setError(...)`（本就是同文件内的函数）；再把语义固化成"只有 `setError` 能写 `lastError`"（改 `readonly` + 内部 `_lastError`，或至少加注释）。`diag.lastError`（`diag.ts:164/175/195/219`）是另一套独立字段，不需要跟随，但应同样在成功路径显式清空（见 WEB-18）。
- 验证方式：断开 mindserver，点「加载地形」，恢复连接后立刻观察横幅：修复前提示会在 1 秒内消失或永不消失（取决于此前是否报过错），修复后应稳定显示 ≥15 秒或直到下一次成功请求清掉。

### WEB-04 `refreshTerrain` 无请求代号、超时后迟到回执照写缓存，地形缓存也从不失效（中）

- 位置：`web/src/stores/agents.ts:639-658`、`web/src/stores/agents.ts:74`
- 证据摘录：
  ```ts
  store.terrainLoading = true
  try {
    const res = await new Promise<TerrainResult>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, reason: '超时(30s)' }), 31000)
      socket.emit('request-terrain', a.name, {...}, (r: TerrainResult) => { clearTimeout(timer); resolve(r || {...}) })
    })
    if (res.ok) store.terrainCache[a.name] = res
  } finally { store.terrainLoading = false }
  ```
- 影响：三点叠加：
  1. **无代号**：`terrain.ts:152-158` 的 `loadSeq` 只保护 `decodeTerrain` 的写回，`refreshTerrain` 自己仍会把结果写进 `store.terrainCache`。两次「加载地形」并发（第一次 30s 未回、用户又点一次）时，先发后到的旧结果会覆盖新结果进缓存；`terrainLoading` 也会被先完成的那次提前置回 `false`，按钮提前解锁。
  2. **超时后的迟到回执**：31s 超时 `resolve` 之后，服务端 ack 若更晚到达，回调仍会执行 `resolve(...)`（Promise 已 settle，被忽略）—— 那次 `clearTimeout` 与回执结果就白做了，而 `terrainCache` 里留下的是超时那一刻的 `{ok:false}` 形态。
  3. **缓存不失效**：`terrainCache` 只在成功时写入（`:653`），断线（`disconnect` 处理器 `:315-336`）与切 bot 都不清理；`terrain.ts:170-180` 的 watch 只清 `terrain.decoded`，不碰 `terrainCache`。
- 修复建议：给 `refreshTerrain` 加 `const mySeq = ++terrainSeq`，写缓存前 `if (mySeq !== terrainSeq) return res`；超时分支标记 `settled` 让迟到回执直接丢弃；`disconnect` 处理器里 `store.terrainCache = {}`，`destroy-agent` 成功后 `delete store.terrainCache[name]`。
- 验证方式：把服务端 `request-terrain` 的 ack 延迟 35 秒，点两次「加载地形」；修复后 `terrain.stats` 应显示"已丢弃过期地形响应"，`terrainCache` 里不该留下 `{ok:false}`。

### WEB-05 任务板 `board:changed` 无防抖、`refreshBoard` 无请求代号（中）

- 位置：`web/src/stores/board.ts:69-85`、`web/src/stores/board.ts:128-136`、`web/src/stores/board.ts:99-118`
- 证据摘录：
  ```ts
  // board.ts:132-135
  socket.on('board:changed', () => {
    if (!board.watching || board.loading) return    // 忙时直接跳过（丢更新），不忙时立刻打一发
    void refreshBoard()
  })
  ```
  ```ts
  // board.ts:69-85 —— 没有 seq/代号
  export async function refreshBoard(): Promise<void> {
    board.loading = true
    try {
      const r = await request<{ ok: boolean; jobs?: Job[]; reason?: string }>('board:list', {...})
      if (!r?.ok) { board.error = r?.reason || '读取任务板失败'; return }
      board.jobs = Array.isArray(r.jobs) ? r.jobs : []
    } finally { board.loading = false }
  }
  ```
- 影响：`board:changed` 是"每次单状态变化"推送（创建/领取/心跳/完成都会触发），批量调度时可能每秒数次；每次都发一次 `board:list`（`limit:200`）。`board.loading` 的跳过逻辑又使"忙时丢弃、闲时补发"变成漏更新 + 抖动。并发时 `board.jobs` 谁后到谁生效，没有代号 ⇒ 旧回执能盖掉新回执（`world.ts` 为同类问题专门做了 `RACE-GUARD`，这里没做，口径不一致）。
- 修复建议：`board:changed` 加 300-500ms 防抖；`refreshBoard` 引入 `let boardSeq = 0`，回执前 `if (seq !== boardSeq) return`；`board.loading` 改为"允许并发 + 代号裁决"，或改为"标记 dirty，结束后补一次"。
- 验证方式：批量创建 20 张单，观察 Network 面板里 `board:list` 的请求数（修复前 ≈ 20+，修复后应 ≈ 1-3）。

### WEB-11 `chatGap` 只置 `true` 从不复位，断线提示永久常驻（低）

- 位置：`web/src/stores/agents.ts:328`（置 true）；重置点缺失（`connect` 处理器 `web/src/stores/agents.ts:302-313` 未重置）
- 证据摘录：`socket.on('disconnect', () => { ... store.chatGap = true ... })`；`socket.on('connect', () => { store.connected = true; ... dismissError() ... })` 中没有 `chatGap = false`。`ChatStream.vue:126-128` 据此渲染 `— 期间可能断线过，断线窗口内的输出服务端不补发 —`。
- 影响：一次网络抖动之后，这条分隔提示会**在整个会话里一直挂着**，语义上变成"曾经断线过"而不是"这次断线窗口"。用户久了会忽略它，于是真正需要提示的那一次失去作用。
- 修复建议：在**下一次成功 `state-update`** 时清（`agents.ts:390-394` 那一段已有类似收尾逻辑），或做成一次性"本次断线"标记：保留到用户滚动/发送后清除。
- 验证方式：断开/恢复网络一次，观察分隔提示：修复前刷新页面仍在；修复后应在收到第一帧状态后消失。

---

## 4. socket 与重连

### WEB-12 `connect` 路径裸 `socket.emit` 绕开 ack 层，限流信息被丢弃（低）

- 位置：`web/src/stores/agents.ts:311`（对照 `web/src/stores/agents.ts:155-169`、`web/src/api/socket.ts:83-99`）
- 证据摘录：
  ```ts
  // agents.ts:311（connect 处理器内）
  socket.emit('listen-to-agents')
  ```
  ```ts
  // agents.ts:155-162（重试路径）—— 走 request() 并能读懂 RATE_LIMITED
  void request<{ ok?: boolean; code?: string; retryAfterMs?: number }>('listen-to-agents')
    .then((r) => { if (r && r.ok === false && r.code === 'RATE_LIMITED') { ... } })
  ```
- 影响：同一条事件有两种发法。`connect` 路径拿不到 ack，因此**服务端拒绝订阅（`PANEL_ONLY` / `RATE_LIMITED`）在这一刻是静默的** —— 只能靠 `armSubscribeWatch` 12 秒后"没收到状态帧"反推，退化成注释里批评的旧做法（`agents.ts:139-143`）。**已核实不会造成重复订阅**：服务端 `mindserver.js:2989-2992` 对同一 socket 幂等（`if (agent_listeners.includes(socket)) { ack({ok:true}); return }`），所以本条只损失信息，不造成服务端副作用。
- 修复建议：`connect` 内改成 `void request('listen-to-agents').catch(...)` 并复用 `armSubscribeWatch` 的限流处理（抽一个 `subscribe()` 函数，两处共用），消除两套口径。
- 验证方式：在服务端把 `takeToken` 的容量临时改成 0，重连页面，观察是否出现 `subscribeError` 文案（修复前恒为"未确认订阅"）。

### WEB-18 诊断页 `lastError` 不复位、`copy()` 无 catch（低，性能部分并入 WEB-07）

- 位置：`web/src/stores/diag.ts:175`、`web/src/stores/diag.ts:227`、`web/src/views/DebugView.vue:35-43`、`web/src/views/DebugView.vue:94`
- 证据摘录：
  ```ts
  // diag.ts:175 —— 写错误，但 pullEvents 成功时没有任何地方清它
  if (!res?.ok) { diag.lastError = res?.reason || '拉取事件失败'; return }
  // diag.ts:227 —— 只有 clearEvents 成功才清
  diag.lastError = ''
  ```
  ```ts
  // DebugView.vue:36-42 —— 剪贴板不可用/被拒时是未处理拒绝
  const text = ...; await navigator.clipboard?.writeText(text)
  ```
  ```vue
  <!-- DebugView.vue:90-94 —— 每行、每次重渲染都调 eventDetail（内部 JSON.stringify） -->
  <span class="detail">{{ eventDetail(e) }}</span>
  ```
- 影响：(1) 一次 `get-events` 失败的红字会在后续所有成功拉取后仍留在工具条上，误导排障；(2) `copy()` 在 `navigator.clipboard` 不可用（非 https/无权限）时抛未处理拒绝；(3) `eventDetail(e)` 在模板里调用，400 条事件 × 每次事件到达/过滤输入都会重跑 `JSON.stringify`（`diag.ts:269-278`），属可避免的重复计算。
- 修复建议：`pullEvents` 成功分支加 `diag.lastError = ''`；`copy()` 包 try/catch 并提示"复制失败：需要 https 或手动选中"；把 `eventDetail` 结果在落库时预计算成字段（`e._detail`），模板只读。
- 验证方式：让 `get-events` 先失败一次再成功，观察工具条红字是否消失；在非安全上下文点「复制」确认有提示而不是静默。

---

## 5. 性能（TerrainCanvas / 大列表 / 深监听 / computed 重算）

### WEB-08 TerrainCanvas：「隐藏页暂停 rAF」是死代码；实例重建全量同步遍历（中）

- 位置：`web/src/components/TerrainCanvas.vue:277-280`、`web/src/components/TerrainCanvas.vue:352-353`、`web/src/components/TerrainCanvas.vue:108-145`、`web/src/components/TerrainCanvas.vue:51-60`
- 证据摘录：
  ```ts
  // :277-280 —— 定义了 onVisibility，注释写"W13：窗口在后台/最小化时停 rAF"
  function onVisibility() {
    visible = document.visibilityState !== 'hidden'
    if (visible && !raf) raf = requestAnimationFrame(loop)
  }
  // :352-353 —— 卸载时移除，但**全仓没有任何 addEventListener('visibilitychange', onVisibility)**
  onBeforeUnmount(() => { document.removeEventListener('visibilitychange', onVisibility); ... })
  ```
  已用 `grep -rn "addEventListener\|visibilitychange" web/src` 核实：唯一命中就是这行 `removeEventListener`（见文末核对记录）。
- 影响：(1) W13 的"后台停渲染"**从未生效** —— `visible` 恒为 `true`，`loop()` 永远自我续帧。浏览器对隐藏标签页本身会节流 rAF，所以不是灾难，但"我在后台不烧 GPU"这个已声明的保证是**假的**；更糟的是它给人"这里已经处理过"的错觉。(2) `rebuildInstances()` 在主线程对 `d.count` 逐面循环并 `setMatrixAt`/`setColorAt`（`:122-139`），`buildTopIndex()` 每面拼一个 `` `${x},${z}` `` 字符串进 `Map`（`:55-59`）—— 十万级面时切一次图层/切一次 `topOnly` 就是几百毫秒到数秒的卡顿，且发生在点击回调里。
- 修复建议：`onMounted` 里补 `document.addEventListener('visibilitychange', onVisibility)`（并把 `visible` 初值设为 `document.visibilityState !== 'hidden'`）；实例重建改成分帧（按 2 万面切片 `setTimeout(0)` / `requestIdleCallback`）；`topIndex` 的键改用数值编码（`x * 1e7 + z`）避免每面字符串分配；`watch(() => props.data)` 追加 `flush: 'post'`。
- 验证方式：切到别的标签页 30 秒，回到地形页用 Chrome Performance 记录，确认隐藏期间无 `render` 采样（修复前会有，可临时在 `loop()` 内加 `console.count('render')` 观察）。大图卡顿：加载 `mode:'full'` 后连点「只看最上层」10 次，看是否出现 `Long Task`。

### WEB-09 terrain.ts：`types` 被解码两次、bbox 缺失时对大数组做展开、stats 每面拼字符串（中）

- 位置：`web/src/stores/terrain.ts:100`、`web/src/stores/terrain.ts:116`、`web/src/stores/terrain.ts:130-134`、`web/src/stores/terrain.ts:143-145`
- 证据摘录：
  ```ts
  const typesBytes = b64ToBytes(res.types)      // :100  第一次解码
  ...
  const types = b64ToBytes(res.types)           // :116  第二次解码（同一份 base64 再 atob 一遍）
  ```
  ```ts
  const bbox = res.bbox || {                    // :130-134  服务端没给 bbox 时走这里
    x0: Math.min(...x), x1: Math.max(...x),
    z0: Math.min(...z), z1: Math.max(...z),
    y0: Math.min(...y), y1: Math.max(...y),
  }
  ```
  ```ts
  const multi = new Set<string>()               // :143-145  每面拼一个 "x,z" 字符串
  for (let i = 0; i < count; i++) multi.add(x[i] + ',' + Math.floor(z[i]))
  ```
- 影响：(1) `types` 的 base64 解码是 O(n) 且 `atob` 会分配两次完整缓冲区 —— 纯浪费，`typesBytes` 只用于长度校验；(2) `Math.min(...x)` 把 TypedArray 展开成实参，**实参上限约 6.5 万~12.5 万**，超过即 `RangeError: Maximum call stack size exceeded`。这个异常被 `loadTerrain` 的 try/catch（`:160-166`）接住并显示"地形解码失败"，所以**不会白屏**，但结果是"服务端没回 bbox 的大图永远显示不出来"；(3) `multi` 每面一次字符串拼接 + Set 插入，只为算一句 stats 文案，是解码路径上不必要的 O(n) 分配。
- 修复建议：`:100` 之后复用同一个 `Uint8Array`（`:116` 直接 `const types = typesBytes`）；bbox 缺失时用一次 `for` 循环求 min/max；`multi` 改成按 `Math.floor(x) * 1e7 + Math.floor(z)` 的数值 Set，或把"列数"交给服务端统计字段。
- 验证方式：构造 `{ok:true, pos, types, count: 200000}`（无 `bbox`）的桩响应喂给 `decodeTerrain`：修复前 `terrain.stats` 显示"地形解码失败：Maximum call stack size exceeded"，修复后正常出图；`performance.now()` 对比两次解码耗时约减半。

### WEB-07 只读视图：事件列表无上限累积 + 时间列 1 Hz 全表重算 + 每行双算 payload（中）

- 位置：`web/src/stores/world.ts:331`、`web/src/components/world/EventsPanel.vue:84`、`web/src/components/world/EventsPanel.vue:88`、`web/src/components/world/StockPanel.vue:138`、`web/src/components/world/StockPanel.vue:163`、`web/src/components/world/FederationPanel.vue:80`、`web/src/components/world/FederationPanel.vue:104`
- 证据摘录：
  ```ts
  // world.ts:331 —— 继续往后读时只 append/merge，没有任何上限
  eventsView.events = reset ? rows : mergeEvents(eventsView.events, rows)
  ```
  ```vue
  <!-- EventsPanel.vue:84/88 —— clock.now 是 1 Hz 的响应式对象；payloadText 每行调两次 -->
  <span class="c-at" :title="e.id">{{ fmtTime(e.at) }}<i class="faint"> · {{ fmtAgo(e.at, clock.now) }}</i></span>
  <span class="c-payload mono" :title="payloadText(e.payload)">{{ payloadText(e.payload) }}</span>
  ```
  `clock` 由 `world.ts:465-471` 的 `setInterval(…, 1000)` 驱动，是 `reactive`，全局共享。
- 影响：(1) `loadMoreEvents` 每次 append，用户连续点「继续往后读」到几千条也没有截断 —— 与 `store.chat`（500）/`store.output`（1000）/`diag.events`（400）都有上限的口径**不一致**，长开页面内存单调增长；(2) `clock.now` 每秒变化 ⇒ 整个事件表/库存表/凭证表**每秒重新渲染一遍**，而其中绝大多数行的时间文案并没有变；(3) `payloadText` 内部是 `JSON.stringify(redactPayload(...))`（`world.ts:406-414`），每行每次渲染算两遍（title + 文本），500 行 × 2 = 1000 次 stringify/秒。
- 修复建议：`eventsView.events` 加 `MAX_EVENTS_VIEW = 1000`，merge 后 `splice(0, len - MAX)` 并在 UI 注明"只保留最近 N 条"；时间列拆成独立子组件（只订阅 `clock`）或用 `v-memo`；`payloadText` 结果在 `mergeEvents` 时预计算进行对象（`e._payloadText`）。
- 验证方式：事件页连点 20 次「继续往后读」，看 Memory 快照里 `eventsView.events` 的长度（修复前无上限）；DevTools Performance 录制 10 秒空转，确认无每秒一次的长时间 `render`（修复前有稳定 1 Hz 主线程活动）。

---

## 6. 文案 / 一致性 / 小缺陷

### WEB-13 `redactPayload` 的正则锚定在结尾，前缀式敏感键名漏网（低）

- 位置：`web/src/stores/world.ts:393`、`web/src/stores/world.ts:395-404`
- 证据摘录：
  ```ts
  const SECRET_KEY_RE = /(token|secret|passwd|password|hash|sha256|pubkey|private|signature|sig)$/i
  ```
- 影响：`$` 锚定使匹配条件变成"键名以这些词**结尾**"。`token`、`accessToken`、`token_sha256` 会命中，但 `tokenValue`、`secret_key`、`pubkey_hex`、`privateKeyId` 不会 —— 一旦服务端将来把凭据塞进 payload 的这类键名，第二道闸就漏了。**当前没有实际泄漏**（服务端 `GRANT_PUBLIC_FIELDS` 白名单本来就不含 token，事件表只写标识），所以定级低；但注释明确把它定位为"第二道闸（防将来有人往 payload 里塞凭据）"，按这个目标它现在不达标。
- 修复建议：改成"包含即脱敏"：去掉 `$` 锚（`/(token|secret|passwd|password|hash|sha256|pubkey|private|signature|sig)/i`），接受少量误伤（例如 `tokenizer` 也被隐藏，成本可忽略）；或改白名单式投影。
- 验证方式：给 `redactPayload` 喂 `{tokenValue:'x', secret_key:'y', accessToken:'z'}`，断言三者都变成 `（已隐藏）`。

### WEB-14 保管库值的长度校验用 `length` 却对外称"字节"（低）

- 位置：`web/src/views/VaultView.vue:70`、`web/src/stores/vault.ts:213`
- 证据摘录：
  ```ts
  // VaultView.vue:68-72
  if (value.length > VAULT_MAX_VALUE_BYTES) return `值不能超过 ${VAULT_MAX_VALUE_BYTES} 个字符`
  // vault.ts:213
  export const VAULT_MAX_VALUE_BYTES = 4096
  ```
- 影响：`String.length` 是 UTF-16 码元数，不是 UTF-8 字节数。中文/emoji 值（1 字 = 3~4 字节）在前端"通过"却会被服务端按字节拒；提示里的"字符"与服务端的"字节"也对不上，排查时两种口径互相打架。
- 修复建议：改用 `new TextEncoder().encode(value).length` 与常量比，文案写"字节"。
- 验证方式：粘贴 2000 个汉字（≈6000 字节），修复前前端放行、服务端 400；修复后前端就地提示超限。

### WEB-16 模板里残留 Markdown 星号，界面上直接显示 `**`（低）

- 位置：`web/src/views/SettingsView.vue:216`、`web/src/components/world/StockPanel.vue:117`、`web/src/components/world/StockPanel.vue:189`、`web/src/components/world/StockPanel.vue:220`、`web/src/components/world/FederationPanel.vue:160`、`web/src/components/world/TeamPanel.vue:105`
- 证据摘录：
  ```vue
  <!-- SettingsView.vue:216 -->
  四个配置源统一到一页；**生效方式各不相同**，每组标题旁有标签，别改完以为立刻就生效了。
  <!-- StockPanel.vue:189 -->
  账本只记**物理上真的动了**的数量（取用为负、对账修正为差额）；
  ```
- 影响：Vue 模板里的纯文本节点不做 Markdown 渲染，`**…**` 会原样出现在界面上。属于"注释写成 Markdown 后漏改"，不影响功能，但会让界面显得没打磨过（这几处星号正好包住关键词，可读性反被破坏）。
- 修复建议：改成 `<strong>` / `<b>`，或直接去掉星号（这几处都是正文强调，`<strong>` 最合适）。
- 验证方式：打开「设置」「存档 → 库存/联邦/队伍」，用 `Ctrl+F` 搜 `**` 确认为 0。

### WEB-19 可访问性 / 错误提示（简要，不展开）（低）

- 位置：`web/src/App.vue:81-85`、`web/src/views/SettingsView.vue:610-626`、`web/src/components/InventoryGrid.vue:47-52`
- 证据摘录：
  ```vue
  <!-- App.vue:81 —— 横幅没有 role/aria-live，读屏不会 announce 这条错误 -->
  <div v-if="store.lastError" class="banner">
  <!-- SettingsView.vue:610 —— 确认弹窗没有 role="dialog"/aria-modal，也没有 Esc 关闭与焦点捕获 -->
  <div v-if="confirmInsecure" class="modal-mask">
  <!-- InventoryGrid.vue:47-48 —— 装备槽只有 title，无 aria-label -->
  <div v-for="slot in equipment" :key="slot.key" class="slot" :title="slot.item || '空'">
  ```
- 影响：错误横幅是异步出现的关键信息（断线、token 失效），无 `aria-live` 时读屏用户永远不知道它出现了；`confirmInsecure` 弹窗是"把本机 root 交出去"的二次确认，无 `role="dialog"`/焦点捕获意味着键盘用户可以 Tab 到背景里的其它按钮再回车，二次确认的保护被绕过一半（**这是本条里唯一有实质意义的**）。注：`SettingsView.vue:264-283` 的开关已正确使用 `role="switch"` + `aria-checked`，`SetupView.vue:284-307` 的 profile 选择已改成原生 `button` + `role="radio"`，这两处是正面例子。
- 修复建议：横幅加 `role="alert"`（或 `aria-live="assertive"`）；确认弹窗加 `role="dialog" aria-modal="true"` + 打开时聚焦"取消" + Esc 关闭 + 关闭后焦点回到触发按钮；装备槽用 `aria-label` 替代纯 `title`。
- 验证方式：只开键盘，Tab 到设置页危险开关并回车，确认焦点不会跑到弹窗外；用 DevTools → Accessibility 树确认横幅出现时被 announce。

### WEB-20 生产环境 `console.warn` 直出；`(current as any)._cap` 私有字段（低）

- 位置：`web/src/stores/diag.ts:190`、`web/src/components/TerrainCanvas.vue:79`、`web/src/components/TerrainCanvas.vue:90`
- 证据摘录：
  ```ts
  // diag.ts:190
  console.warn(`[diag] ${owner} 的游标 ${since} 超出服务端已产生的最大 seq ${serverSeq}：判定为进程重启，重置游标并补拉`)
  ```
  ```ts
  // TerrainCanvas.vue:79/90
  const cap = (current as any)?._cap ?? current?.instanceMatrix?.count ?? 0
  ;(next as any)._cap = Math.max(1, needed)
  ```
  全仓 `console.*` 只有这一处（`grep -rn "console\." web/src` 已核实）。
- 影响：`console.warn` 把 agent 名与内部 seq 打到浏览器控制台，面板是给运维同学用的界面，这类日志通常无意义且会泄漏内部状态；`_cap` 是往 three 的对象上挂私有字段 —— 升级 three 后若 `InstancedMesh` 变为不可扩展，`_cap` 会静默丢失，`ensureCapacity` 回落到 `instanceMatrix.count`（那是**矩阵缓冲容量**，与 `mesh.count` 是两个概念，`_cap` 存在的意义正是区分它们）。
- 修复建议：日志加 `if (import.meta.env.DEV)` 门；`_cap` 挪到模块级 `WeakMap<InstancedMesh, number>`，不污染第三方对象。
- 验证方式：`grep -rn "console\." web/src` 应为 0 命中（或只在 DEV 分支内）；`WeakMap` 改造后跑一遍地形加载/切图层，确认 `ensureCapacity` 不复建。

---

## 7. 已核实为"没有问题"的点（避免下一轮重复排查）

这些点都做过针对性核对，结论是**当前实现正确**，列出来是为了让后续审计不必再花时间：

1. **XSS 面已被彻底消除**：`grep -rn "v-html|innerHTML|outerHTML|insertAdjacentHTML|document.write|eval\(|new Function" web` → **零命中**。所有用户/服务端文本都走 `{{ }}`（默认转义）；动态 `:style` 只有 `TYPE_META` 常量色（`TerrainView.vue:88`）与数值宽度百分比（`StatusCard.vue:55/60`），不构成样式注入。
2. **CSRF 已被 SameSite=Strict 挡住**：`config.ts`/`vault.ts` 的写操作都带 `credentials: 'same-origin'` 且无 CSRF token，看起来像风险；但服务端 `mindcraft/src/mindcraft/auth_gate.js:277-279` 发的 cookie 是 `HttpOnly; SameSite=Strict`，跨站请求不会带上它（`auth_gate.js:20-22` 的注释也明确说明）。**不报为问题**。
3. **ack 层"只落一次"的语义是对的**：`ack-core.mjs:77-107` 的 `settled` 门 + 三条落地路径统一 `clearTimeout`，超时后迟到回执不会二次 resolve；`OFFLINE` 时**一次都不 emit**（`:68-70`），确实堵住了 socket.io `sendBuffer` 导致"迟到执行"的坑。`socket.ts:60-77` 的 `RequestError` 分类与 `UNKNOWN_RESULT ≠ 失败` 的口径也一致。
4. **`listen-to-agents` 不会重复订阅**：`mindserver.js:2989-2992` 对同一 socket 幂等（`agent_listeners.includes` 直接 `ack` 返回，且在消耗限流令牌之前就 return）。因此 `connect` + `armSubscribeWatch` 双路径不构成"重复计时器/重复 state-update"。
5. **只读视图的"请求代号"（RACE-GUARD）实现正确**：`world.ts` 里 `teamsSeq/chestSeq/stockSeq/ledgerSeq/eventsSeq/eventStatsSeq/federationSeq` 七处都有 `if (seq !== xxxSeq) return`，且 `loadTeamChests` 还额外校验 `teamSeq !== teamsSeq`（防"上一队的仓库"覆盖新队）。`diag.ts:69-98` 的 per-agent 游标与 `identity-receipt.ts:45-68` 的"bot+序号"双判据也都对，切换 bot 时同时 `invalidate()` 与清显示状态。
6. **地形归属校验（WEB-007）是完整的**：`terrain.ts:67-87` 同时校验 `seq`/`owner`/`dimension`，丢弃时把原因写进 `terrain.stats`（不当成静默成功）；数据无效时把 `decoded` 显式清 `null`（`:88-95`），不留旧图。
7. **配置 patch 的"共享引用"根因已修**：`config-patch.ts:43-72` 的 `copyPlayers` + 逐字段赋值确实切断了 `form.network.players` 与基准数组的别名关系，`diffGroup` 的 JSON 逐键比较因此可信（`SettingsView.vue:74-87` 的调用顺序也对）。
8. **敏感信息不回显**：`vault.ts` 全路径无 value 回填（`putVaultItem` 只回 `hint`，`VaultView.vue:120-123` 保存后立即清空局部明文）；`type="password"` + `autocomplete="new-password"/"current-password"` 用法正确；`iconUrl` 用 `encodeURIComponent`（`InventoryGrid.vue:27-29`）挡住路径穿越。
9. **`tsconfig.json` 已开 `strict: true` + `noImplicitAny: true`**（`web/tsconfig.json:29-31`），唯一的 `@ts-ignore` 是 `socket.ts:5` 对无类型声明的 `.mjs`（有注释说明并有 `RequestError` 兜住形状）；`three-shim.d.ts` 把 three 全部降级为 `any` 是**已知并写明代价**的取舍（`:31-35` 明确写"不提供用对了没有的保障"），不重复计为缺陷。

---

## 8. 修复优先级建议

- **批次 1（先修，改动小、收益直接）**：WEB-02（锁提前置位）、WEB-03（`setError` 收口）、WEB-08 的 `addEventListener` 一行、WEB-11（`chatGap` 复位）、WEB-16（星号）。
- **批次 2（协议健壮性）**：WEB-01 的两半 —— `main.ts` 错误边界（十几行）+ `world.ts` 行级 normalize；WEB-06（`call()` 加守卫）。
- **批次 3（性能）**：WEB-07（事件上限 + 时间列拆组件 + `payloadText` 预算）、WEB-09（去重复解码 / bbox 循环 / 数值 Set）、WEB-08 的实例重建分帧。
- **批次 4（口径统一/打磨）**：WEB-04、WEB-05、WEB-10、WEB-12、WEB-13、WEB-14、WEB-15、WEB-17、WEB-18、WEB-19、WEB-20、WEB-21。

---

## 9. 核对方法与局限

**做法**：先用 `wc -l` 统计 38 个文件共 8039 行，再逐文件 `read`（带行号）通读全部 in-scope 代码；对每条结论用 `grep -n` 复核关键行号（例如 `grep -n "store.lastError = \|terrainCache\[\|chatGap\|pendingActions\[key\] = " stores/agents.ts`、`grep -n "b64ToBytes(res.types)\|Math.min(...x)\|multi.add" stores/terrain.ts`）；对"应当存在但不存在"的结论用全仓 `grep` 反证（`v-html` 零命中、`addEventListener` 仅一处 `removeEventListener`、`console.` 仅一处）；对跨层判断（SameSite、`listen-to-agents` 幂等）读了服务端对应实现，避免把"看起来像"写成结论。

**局限（如实说明）**：
1. **未运行应用**：所有性能结论（卡顿、1 Hz 重渲染、内存增长）都是静态分析 + 复杂度推理，**没有实测数字**；文中给出的是"修复前后的相对预期"和可执行的验证步骤。要拿到硬指标需在真机跑 Chrome Performance / Memory 快照。
2. **服务端契约未审计**：`types.ts` 是"手抄"的后端契约（文件头 `:1-2` 自己说明了），本任务未逐一比对 `board_server.js`/`mindserver.js`/`terrain3d.js` 的实际返回。凡是"服务端可能少字段"的表述都基于"前端没有校验"这一事实，而非"服务端确实会少字段"的实测。
3. **`dist/` 未构建、未审计**：按任务约束不重建、不检查产物；因此"构建产物里是否残留旧代码"未覆盖。
4. **`styles/tokens.css` 只做了通读**，未做对比度计算等量化可访问性评估（WEB-19 仅覆盖结构与语义层面）。

**交付物状态**：仅新增本文件 `docs/audit-r11/web.md`；源码零改动。
