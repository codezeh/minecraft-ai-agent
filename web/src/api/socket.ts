import { io, type Socket } from 'socket.io-client'
// ★ R7 第 2 项：ack 语义收口到 `./ack-core.mjs`（纯 JS、零依赖，Node 单测直接 import，见
//   web/scripts/ack-offline-unit.mjs）。这里只是薄封装，导出的名字/错误类型/超时口径都不许变。
//   ack-core.mjs 没有 .d.ts（本仓红线：不新增依赖；tsconfig 也没开 allowJs），所以这一行要忽略类型：
// @ts-ignore -- 纯 JS 模块，无类型声明；返回/错误形状在本文件的 RequestError 处统一约束
import { createAckRequest as createAckRequestCore, makeRequestId as makeRequestIdCore } from './ack-core.mjs'

/**
 * ★ SEC-07：生成幂等键（`crypto.randomUUID()`，老环境回退成时间戳+随机）。
 * 约定见 `ack-core.mjs` 的 SEC-07 段与 `docs/audit-r11/fix-web-rest.md`：
 * **控制面（有副作用）事件带 requestId，只读事件不带**；重试必须复用同一个 id。
 */
export function makeRequestId(): string {
  return String(makeRequestIdCore())
}

// 整页只允许一条连接：mindserver 按 socket 计数，重复 listen-to-agents 会重复起计时器。
// dev 走 vite proxy，prod 与页面同源，两种模式都不需要写死端口。
export const socket: Socket = io({
  path: '/socket.io',
  autoConnect: false,
  reconnection: true,
  reconnectionDelay: 500,
  reconnectionDelayMax: 3000,
})

export function connect() {
  if (!socket.connected) socket.connect()
}

export function disconnect() {
  if (socket.connected) socket.disconnect()
}

/** 现在能不能真的把事件发出去（没有连接时 socket.io 会把事件**存起来**，见下）。 */
export function isOnline(): boolean {
  return socket.connected === true
}

// ★ #66：token 失效时停止重连风暴，给用户明确出口（详见 docs/audit-r6/fixes2/web.md）。
export function pauseReconnect() {
  try { socket.io.opts.reconnection = false } catch { /* 老版本没有该字段 */ }
  try {
    if (socket.connected) socket.disconnect()
    else socket.io.engine?.close()
  } catch { /* 已断开 */ }
}

/** 恢复自动重连（用户点了"重试连接"，或带新 token 重新打开页面）。 */
export function resumeReconnect() {
  try { socket.io.opts.reconnection = true } catch { /* ignore */ }
  connect()
}

/** 界面上"重试连接"按钮的入口。 */
export function reconnectNow() {
  resumeReconnect()
}

/**
 * 请求失败的分类。界面据此决定"能不能重试"，不要一律说"失败了"。
 *
 * - `OFFLINE`        没连上，**事件根本没发出去** ⇒ 可以放心重试；
 * - `UNKNOWN_RESULT` 事件已经发出去了，只是没等到回执 ⇒ **结果未知**，
 *                    不能当成失败自动重试（可能已经执行了）。
 */
export type RequestErrorCode = 'OFFLINE' | 'UNKNOWN_RESULT'

export class RequestError extends Error {
  code: RequestErrorCode
  event: string
  constructor(code: RequestErrorCode, event: string, message: string) {
    super(message)
    this.name = 'RequestError'
    this.code = code
    this.event = event
  }
}

/** ack-core 的拒绝 → 界面认识的 `RequestError`（保持原来的 `instanceof RequestError` 语义）。 */
function toRequestError(e: any, event: string): RequestError {
  if (e instanceof RequestError) return e
  const code: RequestErrorCode = e?.code === 'OFFLINE' ? 'OFFLINE' : 'UNKNOWN_RESULT'
  const message = typeof e?.message === 'string' && e.message ? e.message : `请求失败（${code}）：${event}`
  return new RequestError(code, event, message)
}

/**
 * 所有 ack 请求的唯一通道（R7 第 2 项）：**断线判据 / 超时 / 定时器清理 / 只落一次** 全在
 * `ack-core` 里，这里只负责"把真实 socket 与文案接上去"，不做第二套实现。
 */
function runAck<T>(
  event: string,
  args: any[],
  timeoutMs: number,
  messages: { offline: string; unknown: string },
): Promise<T> {
  const pending = createAckRequestCore({
    // 函数形式：每次调用都读**当前**连接状态（不能把瞬时值缓存成常量）
    isConnected: () => socket.connected === true,
    emit: (ev: string, ...rest: any[]) => (socket as any).emit(ev, ...rest),
    event,
    args,
    timeoutMs,
    messages,
  }) as Promise<T>
  return pending.catch((e: any) => { throw toRequestError(e, event) })
}

/**
 * 带超时的 ack 调用（默认 15s）。
 *
 * ★ WEB-001：断线时不许把事件塞进 sendBuffer（重连会把旧命令真发出去）。
 * 所以：没连接立即以 `OFFLINE` 拒绝且**不 emit**；已发出但超时则以 `UNKNOWN_RESULT` 拒绝。
 * 实现已收口到 `ack-core.mjs`（R7 第 2 项），行为与文案保持不变。
 */
export function request<T = any>(event: string, ...args: any[]): Promise<T> {
  return runAck<T>(event, args, 15000, {
    offline: '未连接到 mindserver，请求未发送：' + event,
    unknown: '请求已发出但没有回执，结果未知：' + event,
  })
}

/**
 * 只读请求（**无副作用**，t3 存档只读视图专用）。和 `request` 同一套 ack 形状，但超时可调：
 * 只读面板宁可早点说"服务端没有这个入口"，也不该让人盯着 12 秒转圈（超过 15s 会以为是网络卡）。
 * 断线仍然立即 `OFFLINE` 且**不 emit**（WEB-001 同口径）；发出后没回执 ⇒ `UNKNOWN_RESULT`。
 */
export function requestRead<T = any>(event: string, payload: any = {}, timeoutMs = 6000): Promise<T> {
  const wait = Math.max(1000, Number(timeoutMs) || 6000)
  return runAck<T>(event, [payload], wait, {
    offline: '未连接到 mindserver，请求未发送：' + event,
    unknown: '只读请求没有回执，结果未知：' + event,
  })
}

/**
 * 超时可调的 ack 调用 —— 给"慢但必须有回执"的**有副作用**事件用（如 `create-agent`：后端要起子进程）。
 *
 * ★ R7 第 2 项：`create-agent` 原来在 SetupView 里裸 `socket.emit`，断线时事件会进 sendBuffer，
 * 重连后被真发出去 ⇒ **迟到的 spawn**。现在它和别的事件走同一条通道：断线立即 `OFFLINE` 且不 emit。
 *
 * @param event     事件名
 * @param args      事件参数**数组**（原样展开传给 `socket.emit`，回调由本层追加）
 * @param timeoutMs 等回执的毫秒数
 */
export function requestWithTimeout<T = any>(event: string, args: any[] = [], timeoutMs = 15000): Promise<T> {
  const wait = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0 ? Number(timeoutMs) : 15000
  return runAck<T>(event, Array.isArray(args) ? args : [args], wait, {
    offline: '未连接到 mindserver，请求未发送：' + event,
    unknown: '请求已发出但没有回执，结果未知：' + event,
  })
}

/**
 * 控制面的失败码：服务端统一回这五个（RATE_LIMITED / PANEL_ONLY / UNKNOWN_AGENT /
 * NOT_RUNNING / NOT_IN_GAME），另外 start-agent 用 ALREADY_RUNNING；传输层是 OFFLINE /
 * UNKNOWN_RESULT；BAD_REQUEST 是服务端对畸形载荷的补充码。
 */
export type ControlErrorCode =
  | RequestErrorCode
  | 'RATE_LIMITED'
  | 'PANEL_ONLY'
  | 'UNKNOWN_AGENT'
  | 'NOT_RUNNING'
  | 'NOT_IN_GAME'
  | 'ALREADY_RUNNING'
  | 'BAD_REQUEST'

export type ControlResult =
  | { ok: true; [key: string]: any }
  | { ok: false; code: ControlErrorCode; message: string; retryAfterMs?: number; requestId?: string }

/** 服务端 ack 只有 `{ok:true}`（可带字段）和 `{ok:false, code, message}` 两种形状。 */
const CONTROL_ACK_TIMEOUT_MS = 8000

function normalizeControlResult(res: any): ControlResult {
  if (res === true) return { ok: true }
  if (res && typeof res === 'object' && typeof res.ok === 'boolean') {
    if (res.ok) return { ...res, ok: true }
    return {
      ok: false,
      code: (res.code as ControlErrorCode) || 'UNKNOWN_RESULT',
      message: typeof res.message === 'string' && res.message ? res.message : '服务端拒绝了这条操作',
      retryAfterMs: typeof res.retryAfterMs === 'number' ? res.retryAfterMs : undefined,
    }
  }
  return { ok: false, code: 'UNKNOWN_RESULT', message: '已发出但回执无法识别，结果未知' }
}

/**
 * ★ SEC-07：**哪些控制事件带 requestId**（与服务端 t10 的 `Map<requestId, ack>` 严格对应）。
 *
 * 为什么不是"所有 emitControl 都带"：多带一个参数会改变服务端处理器的参数个数
 * （`(…args, callback)` 里 callback 的位次往后挪一位）。只在**服务端已经登记幂等**的事件上带，
 * 其余保持原样 —— 这样任何一侧漏改都只是"没有幂等"，而不是"回调收错参数"。
 *
 * 服务端（t10 control-plane）必须为这张表里的事件认第四个/第三个参数 `{ requestId }`：
 *   `emit(event, ...args, { requestId }, ackCallback)` —— **ack 回调永远最后一位**。
 */
const IDEMPOTENT_CONTROL_EVENTS = new Set([
  'start-agent',
  'stop-agent',
  'restart-agent',
  'destroy-agent',
])

/** 这个事件是否走幂等通道（导出让调用方/测试断言用）。 */
export function isIdempotentControlEvent(event: string): boolean {
  return IDEMPOTENT_CONTROL_EVENTS.has(event)
}

/**
 * 发一个**有副作用**的事件（启停/重启/销毁 agent、给游戏发指令…），等 ack 才 resolve。
 *
 * 断线立即 `OFFLINE`（不发，见 WEB-001）；发出去 8 秒没回执只能报 `UNKNOWN_RESULT` ——
 * 调用方必须把结果如实显示给用户，且不许把"结果未知"当成确定失败去自动重试。
 *
 * ★ SEC-07：**幂等事件**（见 `IDEMPOTENT_CONTROL_EVENTS`）每次调用带一个 `requestId`，
 * 失败结果里把它带回来；调用方要重试时用 `emitControlWithId(event, requestId, ...args)`
 * **复用同一个 id** —— 服务端按 id 回放上次 ack，副作用不会执行第二次。
 * 非幂等事件（如 `send-message`）保持原来的参数形状不变。
 */
export function emitControl(event: string, ...args: any[]): Promise<ControlResult> {
  if (!IDEMPOTENT_CONTROL_EVENTS.has(event)) {
    return emitControlRaw(event, '', ...args)
  }
  return emitControlRaw(event, makeRequestId(), ...args)
}

/** 带**指定** requestId 的控制事件（重试专用，强制走幂等通道）。 */
export function emitControlWithId(
  event: string,
  requestId: string,
  ...args: any[]
): Promise<ControlResult> {
  return emitControlRaw(event, String(requestId || makeRequestId()), ...args)
}

/**
 * 实际发送：`rid` 为空 ⇒ 保持历史参数形状（不带 meta）；
 * 非空 ⇒ `emit(event, ...args, { requestId: rid }, ackCallback)`。
 */
function emitControlRaw(event: string, rid: string, ...args: any[]): Promise<ControlResult> {
  if (!socket.connected) {
    return Promise.resolve({
      ok: false,
      code: 'OFFLINE',
      message: '未连接到 mindserver，这条操作没有发出去：' + event,
      ...(rid ? { requestId: rid } : {}),
    })
  }
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (r: ControlResult) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      // 失败也把 id 带回去：调用方要重试就复用它（成功的回执没有重试需求）
      resolve(r.ok || !rid ? r : { ...r, requestId: rid })
    }
    timer = setTimeout(() => {
      finish({ ok: false, code: 'UNKNOWN_RESULT', message: '已发出但没收到回执，结果未知' })
    }, CONTROL_ACK_TIMEOUT_MS)
    try {
      if (rid) {
        // ★ SEC-07 约定：`emit(event, ...args, { requestId }, ackCallback)` —— ack 永远最后一位
        ;(socket as any).emit(event, ...args, { requestId: rid }, (res: any) => finish(normalizeControlResult(res)))
      } else {
        ;(socket as any).emit(event, ...args, (res: any) => finish(normalizeControlResult(res)))
      }
    } catch (e: any) {
      finish({ ok: false, code: 'OFFLINE', message: '发送失败：' + (e?.message || String(e)) })
    }
  })
}
