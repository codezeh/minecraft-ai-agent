import { reactive, computed, watch } from 'vue'
import { socket, request, connect, emitControl, emitControlWithId, makeRequestId, isOnline, pauseReconnect } from '../api/socket'
import { humanizeControl } from '../api/humanize'
import type { AgentInfo, FullState, TerrainResponse } from '../api/types'
import { clock, acquireClock } from './clock'
import {
  STALE_AFTER_MS, ingestStatePacket, stateAgeMsOf, stateStaleOf, freshnessUnknown,
} from './state-freshness'

/**
 * ★ P2-10：`STALE_AFTER_MS` 的真身在 `./state-freshness`（判定逻辑与常量必须挨着，
 * 否则改了阈值而判定没跟着改就是最难查的那种不一致）。这里 re-export 是因为
 * App.vue / StatusCard.vue 一直从本模块取，没必要为了搬家去动它们的 import。
 */
export { STALE_AFTER_MS }

export interface ChatLine {
  seq: number
  t: number
  kind: 'me' | 'her' | 'system'
  agent: string
  text: string
  /** ★ #57：服务端无 ack ⇒ 只能区分"已发出"与"已知失败"，不能假装"已送达"。 */
  state?: 'pending' | 'sent' | 'failed'
  reason?: string
}

export interface OutputLine {
  seq: number
  t: number
  agent: string
  text: string
}

const MAX_CHAT = 200
// #64：输出日志与对话是两份独立缓冲（不再互挤容量），输出留得更久便于排障。
// ★ PERF-12：对话从 500 降到 200 —— 没有虚拟滚动，DOM 行数就是真实开销；
//   200 条已经覆盖"最近聊了什么"，更早的仍在 sessionStorage 里（见 persistHistory）。
const MAX_OUTPUT = 1000

export const store = reactive({
  connected: false,
  everConnected: false,
  /** #58：断开后 agents 只是"上一次看到的"，界面不许再把它当在线。 */
  agentsStale: false,
  agents: [] as AgentInfo[],
  states: {} as Record<string, FullState>,
  /**
   * ★ P2-10：每只 bot 最后一次**成功采样**的时刻（来自后端 `sampledAt`）。
   * 为什么需要它：服务端采样超时时会沿用上一帧并照样每秒推一遍，
   * 只看"包什么时候到"会把 100 秒前的旧状态显示成"刚刚更新"。
   */
  statesSampledAt: {} as Record<string, number>,
  /** ★ P2-10：后端标记"这一包是缓存回放"（`sampleStale`）。 */
  statesSampleStale: {} as Record<string, boolean>,
  /** ★ P2-10：服务端是否上报 sampling 时间；null=还没判断出来，false=旧后端（无法判定）。 */
  freshnessSupported: null as boolean | null,
  /** #63：最后一帧状态的到达时刻（0 = 从未收到）。 */
  statesAt: 0,
  /** #63：每秒刷新一次，供"数据已过期 Ns"使用。 */
  now: Date.now(),
  current: '',
  chat: [] as ChatLine[],
  output: [] as OutputLine[],
  /** #64：断线期间可能有消息丢失（界面据此插一条分隔提示）。 */
  chatGap: false,
  /** #62：是否收到过 state-update（= 服务端确实把我们放进了订阅集合）。 */
  subscribed: false,
  /** #62：订阅可能失败时的说明（限流/无回执）。 */
  subscribeError: '',
  /** #57：已发出但未确认的控制动作，key = `${agent}:${event}`。 */
  pendingActions: {} as Record<string, { event: string; at: number }>,
  /**
   * ★ SEC-07：最近一次控制事件用的幂等键（key 同上）。
   * 用途：`UNKNOWN_RESULT`（超时，结果未知）之后用户点"重试"时**复用同一个 id**，
   * 服务端才会回放上次 ack 而不是再执行一次副作用。确认成功/失败后即可清掉。
   */
  controlRequestIds: {} as Record<string, string>,
  /** #57：最近一次控制失败帧（按 agent 记，供卡片就地显示）。 */
  actionError: {} as Record<string, string>,
  /** #66：握手 token 失效（不再无脑重连）。 */
  authFailed: false,
  terrainCache: {} as Record<string, TerrainResponse>,
  terrainLoading: false,
  /**
   * ★ WEB-03（中）：**只有 `setError()` 能写错误**。
   *
   * 缺陷原貌：`lastError` 是普通字段，`refreshTerrain()` 里两处直接 `store.lastError = …`
   *   （`agents.ts:657/675` 旧行号）——绕过了 `setError()`，于是 `lastErrorAt` **不同步**：
   *   · 时间戳还是上一次的值 ⇒ 新错误可能**立刻**被 `state-update` 的"15 秒自动清理"擦掉（"秒消失"）；
   *   · 或者从没写过时间戳 ⇒ 这条错误**永不消失**（一直挂在横幅上）。
   *
   * 修法：内部字段改成 `_lastError` / `_lastErrorAt`，对外用**只读 getter** 暴露。
   *   再有任何 `store.lastError = …` 的写法都会被 TypeScript 直接拒绝（readonly property），
   *   不是靠注释约定，而是**编译期**就过不去。
   */
  _lastError: '',
  _lastErrorAt: 0,
  get lastError(): string { return this._lastError },
  get lastErrorAt(): number { return this._lastErrorAt },
})

let seq = 0

/** #63：统一写错误（带时间戳），临时错误可被成功响应清掉。**这是唯一允许写 lastError 的入口**（WEB-03）。 */
export function setError(msg: string) {
  store._lastError = msg
  store._lastErrorAt = Date.now()
}

export function dismissError() {
  store._lastError = ''
  store._lastErrorAt = 0
}

/**
 * #63 + P2-10：距最后一帧**真实采样**多久（毫秒；从没收到过 = Infinity）。
 *
 * 原来这里只看 `store.now - store.statesAt`（收包时刻）：服务端卡住后每秒回放同一份缓存，
 * 包照样到、年龄照样是 0 ⇒ 卡死的 bot 永远显示"刚刚更新"。
 * 现在改由 `stateAgeMsOf` 判定：有 `sampledAt` 用它，没有（旧后端）退回收包时刻，
 * 并通过 `freshnessSupported === false` 在界面明说"新鲜度不可判定"（不假装新鲜）。
 */
export const stateAgeMs = computed(() =>
  stateAgeMsOf(
    store,
    currentAgent.value?.name ?? '',
    store.now,
  ),
)

/** 超过这个年龄的状态一律视为过期，界面不再显示为"健康/在线"。 */

export const dataStale = computed(() =>
  !store.connected
  || store.agentsStale
  || stateStaleOf(store, currentAgent.value?.name ?? '', store.now),
)

/** ★ P2-10：连的是旧后端（不上报采样时间）——界面要说明"无法判定是否卡住"。 */
export const dataFreshnessUnknown = computed(() => freshnessUnknown(store))

// #64：把最近的消息落到 sessionStorage —— 刷新页面不再清空，断线也有上下文。
const PERSIST_KEY = 'mindcraft-panel:history-v1'
let persistTimer: ReturnType<typeof setTimeout> | null = null

function persistHistory() {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      sessionStorage.setItem(PERSIST_KEY, JSON.stringify({
        chat: store.chat.slice(-200),
        output: store.output.slice(-200),
        gap: store.chatGap,
      }))
    } catch { /* 隐私模式/配额满：不持久化，不影响主流程 */ }
  }, 400)
}

// #62：listen-to-agents 无 ack，且被限流时服务端直接 return。只能"看有没有状态帧"反推：
// 连上后迟迟没有 state-update ⇒ 视为可能未订阅，退避重试并把状态显式化。
let subTimer: ReturnType<typeof setTimeout> | null = null
let subAttempt = 0

/**
 * ★ WEB-12（低）：重连时的订阅**必须走 ack 层**。
 *
 * 缺陷原貌：`socket.on('connect')` 里是裸的 `socket.emit('listen-to-agents')`。
 *   服务端对这条事件有**限流**（10 次/60 秒），超限时只 `return` 不给任何提示，
 *   而 ack 层（`request()`）会把 `{ok:false, code:'RATE_LIMITED', retryAfterMs}` 带回来 ——
 *   裸 emit 把这层信息**直接丢了**，用户只看到"一直没有状态更新"。
 *
 * 修法：抽一个 `subscribe()`，`connect` 与 `armSubscribeWatch` **共用同一份**实现
 *   （原来两处各写了一遍，语义已经开始漂移）。它统一处理限流提示与退避重试。
 */
function subscribe(): void {
  void request<{ ok?: boolean; code?: string; retryAfterMs?: number }>('listen-to-agents')
    .then((r) => {
      if (r && r.ok === false && r.code === 'RATE_LIMITED') {
        const wait = Number(r.retryAfterMs ?? 0)
        store.subscribeError = `订阅被限流${wait > 0 ? `，约 ${Math.ceil(wait / 1000)} 秒后自动重试` : ''}。`
        armSubscribeWatch(wait > 0 ? wait : 5000 * Math.max(1, subAttempt))
        return
      }
      if (r && r.ok === false) {
        // 其它拒绝原因也要说出来（原来裸 emit 时代这里是空白）
        store.subscribeError = `订阅请求被服务端拒绝（${r.code || '未知原因'}）`
      }
    })
    .catch((e: any) => {
      // 断线/超时：armSubscribeWatch 会兜底重试，这里只记下来别让界面以为"已经订阅了"
      store.subscribeError = `订阅没有回执（${e?.code || '未知'}）：正在退避重试…`
      armSubscribeWatch(5000 * Math.max(1, subAttempt))
    })
}

function armSubscribeWatch(delayMs = 12000) {
  if (subTimer) clearTimeout(subTimer)
  subTimer = setTimeout(() => {
    subTimer = null
    if (!store.connected || store.subscribed) return
    subAttempt += 1
    if (subAttempt > 3) {
      store.subscribeError = '仍然收不到状态更新：可能被服务端限流（10 次/60 秒）或 relay 未注册。请稍后点「重试订阅」。'
      return
    }
    // ★ S-3 收尾：listen-to-agents 现在有 ack，别再靠"有没有状态帧"猜。
    store.subscribeError = `未收到状态更新，正在重新订阅（第 ${subAttempt} 次）…`
    subscribe()
  }, delayMs)
}

function stopSubscribeWatch() {
  if (subTimer) { clearTimeout(subTimer); subTimer = null }
}

/** 手动重试订阅（#62 的出口，DebugView / 横幅用）。 */
export function retrySubscribe() {
  if (!store.connected) return
  stopSubscribeWatch()
  subAttempt = 0
  store.subscribed = false
  store.subscribeError = ''
  void request<{ ok?: boolean; code?: string; retryAfterMs?: number }>('listen-to-agents')
    .then((r) => {
      if (r && r.ok === false && r.code === 'RATE_LIMITED') {
        const wait = Number(r.retryAfterMs ?? 0)
        store.subscribeError = `订阅被限流${wait > 0 ? `，约 ${Math.ceil(wait / 1000)} 秒后自动重试` : ''}。`
      }
    })
    .catch(() => { /* 下面 armSubscribeWatch 会兜底重试 */ })
  armSubscribeWatch()
}

function restoreHistory() {
  try {
    const raw = sessionStorage.getItem(PERSIST_KEY)
    if (!raw) return
    const d = JSON.parse(raw)
    if (Array.isArray(d?.chat)) store.chat = d.chat
    if (Array.isArray(d?.output)) store.output = d.output
    store.chatGap = d?.gap === true
    seq = Math.max(0, ...store.chat.map((c: ChatLine) => Number(c.seq) || 0),
      ...store.output.map((o: OutputLine) => Number(o.seq) || 0))
  } catch { /* 坏数据当成没有 */ }
}

/**
 * ★★★ WEB-002（2026-11-06 深度检查）：**状态入口必须先验协议**。
 *
 * 缺陷原貌：`state-update` 直接把收到的对象塞进 `store.states`。
 *   而服务端在"**首次** get-full-state 超时、又没有旧状态可发"时会发
 *   `{error: ...}` 这种**不是 FullState** 的载荷（报告 B 级证据确认了这条路径）。
 *   于是 `currentState` 拿到一个只有 `error` 字段的对象 ⇒
 *   `StatusCard` 的 `gameplay.health`、`InventoryGrid` 的 `inventory.counts` 取到 undefined
 *   ⇒ **TypeError，状态卡与背包整个渲染失败**（报告实测 healthPct/items 都抛）。
 *
 * 修法：在**边界**做一次形状校验 —— 形状不对的条目不进 `states`，
 *   把原因单独记到 `lastError`（界面能显示"状态还没拿到"），
 *   组件侧再各自做可选链兜底。这样"协议缺口"变成一句可读的提示，而不是一段崩栈。
 */
function isFullState(v: any): v is FullState {
  return !!v
    && typeof v === 'object'
    && v.gameplay && typeof v.gameplay === 'object'
    && typeof v.gameplay.health === 'number'
    && v.gameplay.position && typeof v.gameplay.position === 'object'
    && v.inventory && typeof v.inventory === 'object'
    && v.inventory.counts && typeof v.inventory.counts === 'object'
    && v.inventory.equipment && typeof v.inventory.equipment === 'object'
    && typeof v.inventory.stacksUsed === 'number'
    && v.action && typeof v.action === 'object'
    && v.nearby && typeof v.nearby === 'object'
    && Array.isArray(v.nearby.humanPlayers)
}

function sanitizeStates(raw: any): Record<string, FullState> {
  const out: Record<string, FullState> = {}
  if (!raw || typeof raw !== 'object') return out
  const bad: string[] = []
  for (const [name, st] of Object.entries(raw)) {
    if (isFullState(st)) out[name] = st
    else bad.push(name)
  }
  // 服务端"没有旧状态"时会把错误放在顶层（不是某个 agent 的 state 里）
  const topLevelError = (raw as any).error
  if (topLevelError) {
    setError('状态尚未就绪：' + String(topLevelError))
  } else if (bad.length) {
    setError(`状态数据不完整（${bad.join(', ')}），已忽略；通常出现在首次 full_state 超时之后`)
  }
  return out
}

export const currentAgent = computed(() => {
  const list = store.agents
  if (!list.length) return null
  return list.find(a => a.name === store.current) || list[0]
})

export const currentState = computed<FullState | null>(() => {
  const a = currentAgent.value
  if (!a) return null
  return store.states[a.name] || null
})

function pushChat(line: Omit<ChatLine, 'seq' | 't'>): number {
  const row: ChatLine = { ...line, seq: ++seq, t: Date.now() }
  store.chat.push(row)
  if (store.chat.length > MAX_CHAT) store.chat.splice(0, store.chat.length - MAX_CHAT)
  persistHistory()
  return row.seq
}

function pushOutput(line: Omit<OutputLine, 'seq' | 't'>): number {
  const row: OutputLine = { ...line, seq: ++seq, t: Date.now() }
  store.output.push(row)
  if (store.output.length > MAX_OUTPUT) store.output.splice(0, store.output.length - MAX_OUTPUT)
  persistHistory()
  return row.seq
}

/** #57：把某条"我发的"消息从 pending 落成 sent / failed。 */
function settleChat(chatSeq: number, state: 'sent' | 'failed', reason = '') {
  const row = store.chat.find(c => c.seq === chatSeq)
  if (!row) return
  row.state = state
  if (reason) row.reason = reason
  persistHistory()
}

let inited = false
export function initStore() {
  if (inited) return
  inited = true

  // #64：刷新页面后把最近的消息接回来（不依赖服务端重放）
  restoreHistory()
  /**
   * #63：1 Hz 心跳，驱动"数据已过期 Ns"（只是本地时钟，不碰服务端）
   * ★ PERF-12：**不再自建 interval** —— 用共享的 `./clock`（全站只有一个 1 Hz 定时器），
   *   每跳把值同步进 `store.now`，这样既保留了 store.now 的既有语义（多处读它），
   *   又不会和 world.ts / IdentityPanel 各跑一份、同一秒触发三次渲染。
   */
  acquireClock()
  watch(() => clock.now, (v) => { store.now = v })

  socket.on('connect', () => {
    store.connected = true
    store.everConnected = true
    store.agentsStale = false
    store.authFailed = false
    store.subscribed = false
    store.subscribeError = ''
    dismissError()
    // ★ WEB-11：连上了就说明新的会话开始 —— 上一次断线留的"可能有消息丢失"提示到此为止。
    //   原来只在 disconnect 里置 true，**从不复位** ⇒ 提示永久常驻（用户以为一直在丢消息）。
    //   真正的丢失窗口由 disconnect 那一刻的横幅承担；重连后本条如实清掉。
    store.chatGap = false
    // ★ WEB-12：每次（重）连接都要重新订阅；走 ack 层（限流/拒绝都能显示出来）。
    //   服务端侧不会重复计数同一条 socket。
    subscribe()
    armSubscribeWatch()
  })

  socket.on('disconnect', () => {
    store.connected = false
    // #58：列表只是"上次看到的" —— 不清空，但必须失效，否则面板继续显示"在线"。
    store.agentsStale = true
    store.states = {}
    store.statesAt = 0
    // ★ P2-10：采样时间也要一起失效 —— 断线后如果留着旧的 sampledAt，
    //   重连第一帧到达前界面会短暂用"上次采样时间"算年龄，可能显示成已过期；
    //   更糟的是与新一轮连接的状态混在一起。清空后 = 从未收到，语义准确。
    store.statesSampledAt = {}
    store.statesSampleStale = {}
    store.freshnessSupported = null
    store.subscribed = false
    store.chatGap = true
    store.pendingActions = {}
    // ★ WEB-04：断线后旧地形不再可信（重连第一帧可能已经是另一个世界）—— 作废在飞请求并清缓存
    invalidateTerrainCache()
    // #57：还在"发送中"的消息不可能再被确认了，落成失败（不要永远转圈）
    for (const c of store.chat) {
      if (c.state === 'pending') { c.state = 'failed'; c.reason = '发送后连接断开' }
    }
    stopSubscribeWatch()
    setError('与 mindserver 断开，正在重连…')
  })

  socket.on('connect_error', (e: any) => {
    store.connected = false
    store.agentsStale = true
    const code = e?.data?.code
    if (code === 'AUTH_REQUIRED' || code === 'AUTH_BAD_TOKEN') {
      store.authFailed = true
      setError('握手 token 已失效：mindserver 重启会换 token。请用新值重新打开 '
        + `http://${location.hostname}:8091/?token=<mindcraft/.mindserver-token 里的值>`)
      pauseReconnect()   // 不再 0.5s 一次地刷重连
      return
    }
    setError('连不上 mindserver(8091)：' + (e?.message || 'unknown'))
  })

  // #57：服务端四类失败帧（原来前端一个都没监听 ⇒ 控制命令"点了没反应也不知道"）。
  const onFail = (evt: string) => (p: any) => {
    const name = String(p?.agent || store.current || '')
    const reason = String(p?.reason || '服务端拒绝，未给出原因')
    store.actionError[name] = `${evt} 失败：${reason}`
    delete store.pendingActions[`${name}:${evt}`]
    if (name === store.current || !name) setError(`${name || 'agent'} ${evt} 失败：${reason}`)
    pushChat({ kind: 'system', agent: name || 'system', text: `${evt} 失败：${reason}` })
  }
  socket.on('start-agent-failed', onFail('start-agent'))
  socket.on('destroy-agent-failed', onFail('destroy-agent'))
  socket.on('agent-channel-rejected', onFail('agent-channel-rejected'))
  socket.on('agent-channel-taken-over', (p: any) => {
    const name = String(p?.agent || store.current || '')
    store.actionError[name] = '「' + name + '」的 agent 通道已被另一次连接接管'
    setError('「' + name + '」的 agent 通道已被接管（可能是另一个面板/进程）')
  })

  socket.on('agents-status', (agents: AgentInfo[]) => {
    store.agents = Array.isArray(agents) ? agents : []
    store.agentsStale = false
    // 列表回来了 = 这条连接是活的；此前"已发起未确认"的控制动作可以收尾。
    store.pendingActions = {}
    store.actionError = {}
    if (!store.agents.some(a => a.name === store.current)) {
      store.current = store.agents[0]?.name || ''
    }
  })

  socket.on('state-update', (states: Record<string, FullState>) => {
    // 1 Hz 全量推送；这里按 agent 覆盖，字段级 diff 交给 Vue 的响应式。
    store.states = sanitizeStates(states)
    // ★ P2-10：**不要**只写 `statesAt = Date.now()` 就算"新鲜"。
    //   把每只 bot 的 sampledAt/sampleStale 收下来，年龄按真实采样时间算；
    //   老后端没有这两个字段时会退回收包时刻，并把 freshnessSupported 置 false。
    ingestStatePacket(store, store.states, Date.now())
    store.now = Date.now()
    // #62：能收到状态帧 ⇒ 订阅确实生效了，清掉"可能未订阅"的告警。
    if (!store.subscribed) {
      store.subscribed = true
      store.subscribeError = ''
      stopSubscribeWatch()
    }
    // #63：状态帧持续到达 = 链路确实活着 ⇒ 15 秒前的临时错误自动消失（不再挂一整天）
    if (store.lastError && store.lastErrorAt && Date.now() - store.lastErrorAt > 15000) {
      dismissError()
    }
  })

  // 她的输出（agent.js 的 sendOutputToServer）与系统消息都走这条
  socket.on('bot-output', (agentName: string, message: string) => {
    if (!message) return
    pushOutput({ agent: agentName, text: String(message) })
    // 系统消息进对话流；bot 的输出也进（日志行由 ChatStream 的开关折叠）
    pushChat({ kind: agentName === 'system' ? 'system' : 'her', agent: agentName, text: String(message) })
  })

  // bot 之间的对话
  socket.on('chat-message', (from: string, json: any) => {
    const text = json?.message
    if (text) pushChat({ kind: 'system', agent: from, text: `${from}: ${text}` })
  })

  connect()
}

export function selectAgent(name: string) {
  store.current = name
}

/** 发消息给她。旧面板同一条通路：send-message → agent.respondFunc */
export async function say(text: string): Promise<boolean> {
  const a = currentAgent.value
  const msg = text.trim()
  if (!a || !msg) return false
  if (store.connected && a.in_game && !store.agentsStale) {
    // 在线且确认在游戏里：往下走
  } else {
    setError('未连接或 agent 不在游戏里：这条消息没有发出去')
    return false
  }
  // WEB-001：断线时不发（否则事件躺在 sendBuffer 里，重连后突然执行一条"迟到指令"）。
  // ★ 2026-11-17（用户决策 ②）：`from` 不再用假玩家名 'ADMIN'。
  //   服务端已强制改成 PANEL_SOURCE（中文「面板」，不可能是 MC 玩家名），
  //   这里传同一个值，避免两边不一致、也避免日志里出现一个假玩家。
  const r = await emitControl('send-message', a.name, { from: '面板', message: msg })
  if (!r.ok) {
    setError(humanizeControl(r.code, r.message))
    return false
  }
  // 现在服务端有 ack：拿到 ok 就是"已交给 agent 通道"，不用再靠 2.5 秒后猜。
  pushChat({ kind: 'me', agent: a.name, text: msg, state: 'sent' })
  return true
}

export async function agentAction(
  evt: 'start-agent' | 'stop-agent' | 'restart-agent' | 'destroy-agent',
): Promise<boolean> {
  const a = currentAgent.value
  if (!a) return false
  // WEB-001：启停/重启这类控制命令绝不能进了缓冲区等重连 ——
  // 报告实测过"界面报超时失败，重连后 server-stop 真的执行了"。
  const key = `${a.name}:${evt}`
  if (store.pendingActions[key]) return false   // #65：连点不再重复下发
  /**
   * ★ WEB-02（高）：锁必须**在 `await` 之前**置位。
   *
   * 缺陷原貌（r6 #65 的**语义丢失**，不是没做）：
   *   `if (pendingActions[key]) return false` → `await emitControl(...)` → **成功后才** `pendingActions[key] = …`
   *   ⇒ ack 回来之前的整个窗口（控制面超时 8s）里 `pendingActions[key]` 恒 `undefined`，
   *   判断恒假 ⇒ 连点每一发都真的下发。启停/销毁重复下发，语义上等于"按了几下就执行几次"。
   *
   * 修法：置位提到 await **之前**（这才是"在飞"的定义），并在 `finally` 里按结果释放：
   *   · 失败/离线/超时 ⇒ **立即**释放（不照抄 3s 超时：失败了就应该能马上重试）；
   *   · 成功 ⇒ 保留原来 3 秒的短时按钮锁（ack 已回，纯粹防抖，不是"在飞"）。
   */
  store.pendingActions[key] = { event: evt, at: Date.now() }
  let ok = false
  try {
    // ★ SEC-07：先记下这次的幂等键（失败时留给"重试"复用）
    const rid = makeRequestId()
    store.controlRequestIds[key] = rid
    const r = await emitControlWithId(evt, rid, a.name)
    if (!r.ok) {
      setError(humanizeControl(r.code, r.message))
      return false
    }
    delete store.actionError[a.name]
    delete store.controlRequestIds[key]   // 已确定成功：幂等键不再需要
    ok = true
    // ★ WEB-04：agent 被销毁后，它的地形缓存没有任何意义（同名重建也是新世界）
    if (evt === 'destroy-agent') invalidateTerrainCache(a.name)
    return true
  } finally {
    if (ok) {
      // ack 已经回答了"服务端执行了没"；这里的 pending 只是短时按钮锁，防止连点。
      setTimeout(() => { delete store.pendingActions[key] }, 3000)
    } else {
      delete store.pendingActions[key]   // 失败/离线/异常 ⇒ 立即可重试
    }
  }
}

/**
 * ★ SEC-07：**幂等重试**上一次结果未知的控制事件。
 *
 * 为什么需要单独的入口：`UNKNOWN_RESULT` 意味着"已经发出去了，只是没等到回执"。
 * 用户再点一次时如果生成新 requestId，服务端会当成一次**新的操作**再执行一遍
 * （重复 spawn / 重复停止）。这里复用上一次的 id，服务端按 `Map<requestId, ack>` 回放，
 * 副作用只会有一次。
 */
export async function retryAgentAction(
  evt: 'start-agent' | 'stop-agent' | 'restart-agent' | 'destroy-agent',
): Promise<boolean> {
  const a = currentAgent.value
  if (!a) return false
  const key = `${a.name}:${evt}`
  const rid = store.controlRequestIds[key]
  if (!rid) return agentAction(evt)   // 没有可复用的 id ⇒ 当作一次全新的操作
  if (store.pendingActions[key]) return false
  store.pendingActions[key] = { event: evt, at: Date.now() }
  try {
    const r = await emitControlWithId(evt, rid, a.name)
    if (!r.ok) { setError(humanizeControl(r.code, r.message)); return false }
    delete store.actionError[a.name]
    delete store.controlRequestIds[key]
    if (evt === 'destroy-agent') invalidateTerrainCache(a.name)
    return true
  } finally {
    delete store.pendingActions[key]
  }
}

/** #57：查询某 agent 某个动作是否在飞行中（界面用来加锁/显示"已发起…"）。 */
export function isActionPending(agent: string, evt: string): boolean {
  return !!store.pendingActions[`${agent}:${evt}`]
}

/**
 * 身份绑定 —— 面板侧入口（R4 t24）。
 *
 * ★ 这条链路原来**是断的**：mindserver 注册了 `identity-issue-code`，但 web/src 里
 *   对 identity/绑定/claim 的引用是 **0** —— 玩家永远拿不到码，`!claim` 永远失败，
 *   owner 永远不可达（叠加 t20 的 deny 默认 = 彻底锁死）。所以下面三个函数就是那座桥。
 *
 * 语义（与 mindserver 一致）：
 *   · 码 5 分钟内有效、**只能用一次**、**绑当前面板会话**（断开即作废未核销的码）；
 *   · 码只会出现在**签发的这一次回执**里（identity-status 不回码，免得被随手拉走）。
 */
export interface IssuedIdentityCode {
  ok: boolean
  agent?: string
  code?: string
  expiresAt?: number
  ttlMs?: number
  reason?: string
}

export interface IdentityBindingRow {
  uuid: string | null
  name: string | null
  level: string
  boundAt: number
  expiresAt: number
  expired: boolean
  /** t20：离线服按名字派生 uuid ⇒ 同名者可冒用（这叫弱绑定） */
  weak: boolean
}

/**
 * 当前"身份模式"（t27）—— 面板据此告诉用户他现在处在哪种状态：
 * 离线（uuid 由名字派生，owner 限时）还是正版验证（uuid 可信，owner 持久）。
 */
export interface IdentityMode {
  /** true=正版验证；false=离线；null=读不到 server.properties（按离线处理） */
  onlineMode: boolean | null
  source: string
  /** persistent | session | deny */
  effective: string
  uuidTrusted: boolean
  sessionMinutes: number
  reason: string
}

/** 人表（people，权威）里的一行 —— 阶段 2 收尾 / 决策 A。 */
export interface IdentityPersonRow {
  id: string
  name: string
  aliases: string[]
  /** active | revoked */
  state: string
  /** 名下当前有效的 avatar（= bot 名） */
  avatars: string[]
  /** 已退役的 avatar（保留可追溯） */
  retired_avatars: string[]
  invited_by: string | null
  invited_at: number
  revoked_by: string | null
  revoked_at: number
}

/** 未用的恢复码元数据（**不含码本身，也不含 sha256**）。 */
export interface IdentityRecoveryRow {
  id: string
  person_id: string
  created_at: number
  expires_at: number
  created_by: string | null
}

export interface IdentityStatus {
  ok: boolean
  agent?: string
  bindings?: IdentityBindingRow[]
  pendingCodes?: { expiresAt: number; sessionId: string | null }[]
  mode?: IdentityMode | null
  /** R6 #74：读身份策略失败的原因（mode 为 null 时才可能有值）。 */
  modeError?: string | null
  /** R6 #69：身份表损坏（已按空表 fail-closed 处理）；缺失时视为 false。 */
  corrupt?: boolean
  /** 损坏时原文件的留证路径（<path>.corrupt-<ts>）。 */
  backup?: string | null
  /** 码表（identity-codes.json）损坏；口径与 corrupt 一致。 */
  codesCorrupt?: boolean
  /** 码表损坏时的留证路径。 */
  codesBackup?: string | null
  /** ★ 决策 A：人表（people 权威）—— 面板人表用；旧服务端没有这些字段。 */
  people?: IdentityPersonRow[]
  peopleTotal?: number
  peopleCorrupt?: boolean
  peopleBackup?: string | null
  /** 谁手上还有未用的恢复码（不含码本身）。 */
  recoveries?: IdentityRecoveryRow[]
  /** 这只 bot 在 people 里归谁（null = 没挂 ⇒ 缓存里的权限不生效）。 */
  thisBotPerson?: { id: string; name: string; state: string } | null
  reason?: string
}

/** 面板点「生成绑定码」→ 拿一个一次性码。 */
export function issueIdentityCode(agentName = currentAgent.value?.name): Promise<IssuedIdentityCode> {
  if (!agentName) return Promise.reject(new Error('没有选中的 agent'))
  return request<IssuedIdentityCode>('identity-issue-code', agentName)
}

/**
 * ★ 2026-11-17：面板直接把**在线玩家**设为身份（不用让玩家进游戏输 !claim）。
 *
 * 服务端写入走的是和 `!claim` 完全相同的三步（ensurePerson → linkAvatar → bindFromCode），
 * 只是跳过了“核销码”——因为面板持有人已经过 token 鉴权。
 * 不会碰 `permissions.owner`（单值），所以多人多 agent 各自独立认人不受影响。
 */
export function bindIdentityPlayer(
  playerName: string,
  level: 'owner' | 'trusted' = 'owner',
  opts: { uuid?: string | null; agentName?: string } = {},
): Promise<{ ok: boolean; agent?: string; name?: string; level?: string; weak?: boolean; reason?: string }> {
  const agentName = opts.agentName ?? currentAgent.value?.name
  if (!agentName) return Promise.reject(new Error('没有选中的 agent'))
  if (!playerName) return Promise.reject(new Error('缺少玩家名'))
  return request('identity-bind-player', agentName, { name: playerName, level, uuid: opts.uuid ?? null })
}

/** 查当前绑定与未核销的码（不含码本身）。 */
export function identityStatus(agentName = currentAgent.value?.name): Promise<IdentityStatus> {
  if (!agentName) return Promise.reject(new Error('没有选中的 agent'))
  return request<IdentityStatus>('identity-status', agentName)
}

/** 解绑（立刻生效，不需要重启）。 */
export function unbindIdentity(
  who: { uuid?: string | null; name?: string | null },
  agentName = currentAgent.value?.name,
): Promise<{ ok: boolean; removed?: number; reason?: string }> {
  if (!agentName) return Promise.reject(new Error('没有选中的 agent'))
  // mindserver 的签名是 (agentName, who, callback) —— request() 会把 callback 追加在最后
  return request('identity-unbind', agentName, who)
}

/** ★ 面板「生成恢复码」：person 级一次性码（只存 sha256，面板只在此次回执里看到明文）。 */
export function issueRecoveryCode(personId: string): Promise<IssuedIdentityCode> {
  if (!personId) return Promise.reject(new Error('没有选中的「人」'))
  return request<IssuedIdentityCode>('identity-recovery-issue', personId)
}

/** 作废这个人手上未用的恢复码。 */
export function revokeRecoveryCode(personId: string): Promise<{ ok: boolean; removed?: number; reason?: string }> {
  if (!personId) return Promise.reject(new Error('没有选中的「人」'))
  return request('identity-recovery-revoke', personId)
}

/** 改挂 avatar：把这只 bot 挂到某个人名下（旧记录退役）。 */
export function relinkAvatar(
  personId: string,
  agentName = currentAgent.value?.name,
): Promise<{ ok: boolean; person?: string; retired?: number; reason?: string }> {
  if (!agentName) return Promise.reject(new Error('没有选中的 agent'))
  if (!personId) return Promise.reject(new Error('没有选中的「人」'))
  return request('identity-avatar-relink', agentName, personId)
}

/**
 * ★ WEB-04（中）：地形请求要**代号**，迟到回执不许写缓存。
 *
 * 缺陷原貌（三处）：
 *   1. 没有请求代号 —— 超时 30s 之后真的回执到了，`store.terrainCache[a.name] = res`
 *      照样写进去，把更新的那份覆盖掉（"越刷越旧"）；
 *   2. 超时分支只是 `resolve({ok:false})`，**没有标记 settled**，迟到的 ack 仍会走到写缓存那一行；
 *   3. 缓存**从不失效** —— `disconnect` / `destroy-agent` / 换 bot 后旧地形还挂在
 *      `terrainCache` 里，重连第一帧就可能把上一个世界的图当现在的。
 *
 * 修法：每次请求取 `terrainSeq`；回执先比对代号，且只有"这一代且没 settled"才落缓存；
 *   断线/销毁 agent/切换时清掉对应缓存（`invalidateTerrainCache`）。
 */
let terrainSeq = 0

/** 作废在飞的地形请求，并清掉缓存（断线 / destroy-agent / 切 bot 时用）。 */
export function invalidateTerrainCache(agentName?: string): void {
  terrainSeq += 1 // 让还在路上的回执全部作废（它们回来时代号已经不同了）
  if (agentName) delete store.terrainCache[agentName]
  else store.terrainCache = {}
}

export async function refreshTerrain(opts: {
  mode?: 'around' | 'full'
  radius?: number
  lod?: number
} = {}): Promise<TerrainResponse | null> {
  const a = currentAgent.value
  if (!a) return null
  /**
   * ★ WEB-001 同类残留（R4 §7-⑦，2026-11-07 第四轮审计）：**这条路径原来绕过了离线闸**。
   *
   * 缺陷原貌：`say()` / `agentAction()` 都改走 `emitControl()`（没连接就拒发），
   *   但 `refreshTerrain()` 里还是裸的 `socket.emit('request-terrain', …)`。
   *   `autoConnect:false` + 断线期间 socket.io 会把 emit **缓存**在 `socket.sendBuffer`：
   *   界面显示"超时(30s)"失败，重连那一刻这个请求会被真发出去 ——
   *   于是用户重连后地形被一条"早就失败了的旧请求"覆盖（和 WEB-001 的启停迟到执行同源）。
   *
   * 口径与 `emitControl` 一致：没连接 ⇒ **不发**，把"没发出去"如实告诉界面。
   * 为什么这里单独判而不是直接调 `emitControl()`：这里需要 ack + 自定义超时，
   * 而 `emitControl` 是"发了就不管"的语义（且它不接受 ack 回调）。
   */
  if (!isOnline()) {
    // ★ WEB-03：走 setError（带时间戳），不许直写 lastError
    setError('未连接到 mindserver，地形请求没有发出')
    return { ok: false, reason: '未连接到 mindserver，地形请求没有发出' }
  }
  const seq = ++terrainSeq
  const owner = a.name
  store.terrainLoading = true
  let settled = false
  try {
    const res = await new Promise<TerrainResponse>((resolve) => {
      const timer = setTimeout(() => {
        // ★ WEB-04：超时即 settled —— 之后到达的 ack 一律丢弃（不再写缓存）
        settled = true
        resolve({ ok: false, reason: '超时(30s)' })
      }, 31000)
      socket.emit(
        'request-terrain',
        owner,
        { mode: opts.mode || 'around', radius: opts.radius ?? 48, lod: opts.lod ?? 2 },
        (r: TerrainResponse) => {
          if (settled) return // 迟到回执：这一代已经结束了
          settled = true
          clearTimeout(timer)
          resolve(r || { ok: false, reason: 'no response' })
        },
      )
    })
    // ★ WEB-04：代号不符（期间又发起了新请求 / 缓存被作废）⇒ 不写缓存、如实说明
    if (seq !== terrainSeq) {
      return { ok: false, reason: '地形响应已过期（期间有更新的请求），已丢弃' }
    }
    if (currentAgent.value?.name !== owner) {
      return { ok: false, reason: `地形响应属于 ${owner}，当前已切换，已丢弃` }
    }
    if (res.ok) store.terrainCache[owner] = res
    else setError('地形加载失败：' + (res.reason || 'unknown')) // ★ WEB-03
    return res
  } finally {
    store.terrainLoading = false
  }
}
