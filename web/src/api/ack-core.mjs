/**
 * 统一 ack 层（纯 JS、零依赖）—— 每个"发事件 + 等回执"的请求都必须经过这里。
 *
 * ★ 为什么单独一根纯 JS 文件（R7 第 2 项）：
 *   `socket.ts` 是 TS + `socket.io-client`，Node 单测要么先 esbuild 打包、要么假造整个 socket。
 *   这里把**语义**抽成零依赖的纯函数，Node 直接 `import` 就能断言"断线时到底有没有 emit"，
 *   而界面侧只做一层薄封装（`request` / `requestRead` / `requestWithTimeout`）。
 *
 * ★ 语义（与 WEB-001 一致，不得改动）：
 *   1. `isConnected()` 为假 ⇒ **立即**以 `OFFLINE` 拒绝，且**一次都不 emit**。
 *      原因：socket.io 在未连接时会把事件塞进 `sendBuffer`，重连后 `emitBuffered` 真发出去
 *      ⇒ create-agent 这类会 spawn 子进程的事件"迟到执行"（报告实测：超时报错后事件仍被发出）。
 *   2. 已发出但没有回执 ⇒ 超时后以 `UNKNOWN_RESULT` 拒绝。"结果未知"≠"失败"，
 *      调用方不许当确定失败去自动重试（可能已经执行了）。
 *   3. `resolve` / `reject` **只发生一次**；无论成功、超时、emit 抛错，定时器都会被清掉
 *      （不留悬挂定时器 —— 否则 Node 里进程退不掉，浏览器里也会攒一堆待触发的回调）。
 *
 * 这里只做"发与等"，不做文案与界面分类；文案可以由调用方用 `messages` 覆盖，
 * 好让 `socket.ts` 保持它原本给用户看的那几句中文（行为与文案都不许变）。
 */

/** 默认等待回执的时间（毫秒）。与 `socket.ts` 里 `request()` 的历史值一致。 */
export const ACK_TIMEOUT_MS = 15000

/**
 * ack 失败的错误对象。字段固定为 `code` / `event` / `message`，界面据此决定能不能重试：
 * - `OFFLINE`        事件根本没发出去 ⇒ 可以放心重试；
 * - `UNKNOWN_RESULT` 事件已发出但没等到回执 ⇒ 结果未知，不能当确定失败自动重试。
 */
export class AckError extends Error {
  /**
   * @param {'OFFLINE'|'UNKNOWN_RESULT'} code
   * @param {string} event
   * @param {string} message
   */
  constructor(code, event, message) {
    super(message)
    this.name = 'AckError'
    this.code = code
    this.event = event
  }
}

/**
 * ★ SEC-07（中）：**幂等键（requestId）** —— 破坏性 socket 事件的"超时后重试"不再重复执行。
 *
 * 缺陷原貌：控制面事件（start/stop/restart/destroy-agent、create-agent、send-message…）没有幂等键。
 *   8 秒没等到 ack 时界面只能报"结果未知"；用户看到"结果未知"自然会**再点一次** ——
 *   服务端如果第一次其实已经执行了，这一下就是**第二次执行**（重复 spawn / 重复销毁）。
 *   这是"传输层不确定"直接升级成"业务层重复副作用"。
 *
 * 约定（**与 t10 control-plane 的服务端实现必须一字不差**，台账里也写死了）：
 *   · 客户端为每个**有副作用**的请求生成 `requestId`（`crypto.randomUUID()`，回退见 `makeRequestId`）；
 *   · 它作为**倒数第二个**参数发出：`emit(event, ...args, { requestId }, ackCallback)`；
 *     —— ack 回调永远在最后一位，服务端既有签名 `(…args, cb)` 只需在参数表末尾多认一个 meta 对象；
 *   · 服务端以 `Map<requestId, ack>` 缓存结果（TTL 5 分钟、容量上限），**重复即回放上次 ack**，
 *     不再重新执行副作用；
 *   · 客户端重试时**必须复用同一个 requestId**（`emitControlWithId`），这才叫幂等。
 *   · 只读事件（`request` / `requestRead`）**不带** requestId —— 它们没有副作用，
 *     而多塞一个参数会改变既有只读处理器的签名。
 */

/** 生成一个不透明幂等键（只要求"够随机、不重复"，服务端只当字符串键用）。 */
export function makeRequestId() {
  try {
    const c = /** @type {any} */ (globalThis).crypto
    if (c && typeof c.randomUUID === 'function') return String(c.randomUUID())
  } catch { /* 老环境/被策略禁用：走下面的回退 */ }
  const rnd = () => Math.random().toString(36).slice(2, 10)
  return `rid-${Date.now().toString(36)}-${rnd()}-${rnd()}`
}

/** 错误工厂（不想 `new` 的调用方用这个；等价于 `new AckError(...)`）。 */
export function ackError(code, event, message) {
  return new AckError(code, event, message)
}

/**
 * 发一个事件并等回执，返回 Promise。
 *
 * @template T
 * @param {object} opts
 * @param {boolean|(() => boolean)} opts.isConnected 现在能不能真的发出去（函数形式便于实时读 `socket.connected`）
 * @param {(event: string, ...args: any[]) => any} opts.emit 真正的发送函数（最后一个参数一定是 ack 回调）
 * @param {string} opts.event 事件名
 * @param {any[]} [opts.args] 事件参数（原样展开，回调由本函数追加）
 * @param {number} [opts.timeoutMs] 等回执的毫秒数
 * @param {{offline?: string, unknown?: string}} [opts.messages] 覆盖默认文案
 * @param {string} [opts.requestId] ★ SEC-07：幂等键。传了就以 `{requestId}` 作为**倒数第二个**参数发出
 * @returns {Promise<T>}
 */
export function createAckRequest({ isConnected, emit, event, args = [], timeoutMs, messages = {}, requestId = '' } = {}) {
  const connected = typeof isConnected === 'function' ? isConnected() === true : isConnected === true
  const offlineMessage = messages.offline || `未连接到 mindserver，请求未发送：${event}`
  const unknownMessage = messages.unknown || `请求已发出但没有回执，结果未知：${event}`

  // ★ 断线 ⇒ 拒发。**绝对不 emit**：一旦 emit，socket.io 会把它存进 sendBuffer 等重连。
  if (!connected) {
    return Promise.reject(new AckError('OFFLINE', event, offlineMessage))
  }
  if (typeof emit !== 'function') {
    return Promise.reject(new TypeError('createAckRequest: emit 必须是函数'))
  }

  const waitMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0 ? Number(timeoutMs) : ACK_TIMEOUT_MS

  return new Promise((resolve, reject) => {
    /** 只允许落地一次；落地的同时清定时器（成功/超时/emit 抛错三条路共用）。 */
    let settled = false
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null

    /**
     * @param {(value: any) => void} settle
     * @param {any} value
     */
    const finish = (settle, value) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      settle(value)
    }

    timer = setTimeout(() => {
      finish(reject, new AckError('UNKNOWN_RESULT', event, unknownMessage))
    }, waitMs)

    try {
      // ★ 回调只认第一次：超时之后迟到的回执不能把已拒绝的 promise 再 resolve 一次。
      // ★ SEC-07：带 requestId 时多传一个 meta 参数（**倒数第二**，ack 回调仍在最后）。
      //   服务端据此把 ack 记进 `Map<requestId, ack>`，重复请求直接回放，不再重新执行副作用。
      const wireArgs = requestId ? [...args, { requestId }] : args
      emit(event, ...wireArgs, (res) => { finish(resolve, res) })
    } catch {
      // emit 自己就抛了（socket 已销毁之类）⇒ 事件 100% 没发出去 ⇒ 按 OFFLINE 报，可安全重试。
      finish(reject, new AckError('OFFLINE', event, offlineMessage))
    }
  })
}
