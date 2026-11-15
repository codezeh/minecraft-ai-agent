import { reactive } from 'vue'

/**
 * ★ PERF-12（低）：**全站只要一个 1 Hz 本地时钟**。
 *
 * 缺陷原貌：三处各自 `setInterval(…, 1000)` 各写各的响应式字段 ——
 *   `agents.ts:300`（`store.now`，驱动"数据已过期 Ns"）、
 *   `world.ts:470`（`clock.now`，驱动预占到期倒计时）、
 *   `IdentityPanel.vue:287`（`now`，驱动绑定码剩余秒数）。
 *   于是**同一个 1 秒里发生 3 次互不相关的响应式变更** ⇒ 三批独立的组件重渲染。
 *   更糟的是三份时钟各有一点相位差，倒计时与"多久前"会互相错开半秒。
 *
 * 修法：合并成这一个模块级时钟：
 *   · **单一 interval**（第一个 `ensureClock()` 调用时启动，之后复用）；
 *   · 所有需要"每秒走一格"的地方都读 `clock.now`（同一个值、同一刻变更 ⇒ Vue 合并成一次 flush）；
 *   · `stopClock()` 只在**确实没人需要**时用（测试/卸载场景），面板本身留着一个 1 Hz 定时器
 *     是正当开销 —— 但**只能有一个**。
 *
 * 为什么不用 `requestAnimationFrame`：这些是"秒级显示"，1 Hz 足够；
 * 用 rAF 会变成 60 Hz 的重渲染（正是 PERF-06/WEB-08 犯过的错）。
 */
export const clock = reactive({ now: Date.now() })

let timer: ReturnType<typeof setInterval> | null = null
/** 有多少处"订阅者"要求时钟走（当前只在 init 时 +1，保留计数是为了将来能按需关掉）。 */
let subscribers = 0

/** 启动（幂等）：已经走过就直接返回，**绝不**再起第二个 interval。 */
export function ensureClock(): void {
  if (timer) return
  clock.now = Date.now()
  timer = setInterval(() => { clock.now = Date.now() }, 1000)
}

/** 停表（只给测试/彻底卸载用；正常使用应当让这个 1 Hz 定时器一直存在）。 */
export function stopClock(): void {
  if (timer) { clearInterval(timer); timer = null }
  subscribers = 0
}

/** 登记一个订阅者（幂等启动）——目前只有面板初始化调用一次。 */
export function acquireClock(): void {
  subscribers += 1
  ensureClock()
}

/** 注销一个订阅者；最后一个走掉时才真的停表。 */
export function releaseClock(): void {
  subscribers = Math.max(0, subscribers - 1)
  if (subscribers === 0) stopClock()
}

/** 当前是否在走（诊断/断言用）。 */
export function clockRunning(): boolean {
  return timer !== null
}
