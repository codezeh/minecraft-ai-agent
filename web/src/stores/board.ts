import { reactive, computed } from 'vue'
import { socket, request } from '../api/socket'

/**
 * #68：任务板最小入口（后端 board:* 早就有，前端一直零入口）。
 * 只做三件事：列单、取消、重试。不做建单/编辑/共享数据 —— 那些留给完整产品。
 *
 * 契约（board_server.js）：`board:list {scope:'all',openOnly,limit}` → `{ok,jobs}`；
 * `board:set-state {id,state}` → `{ok,job}`；面板连接（role=panel）允许改任意单。
 */
export interface Job {
  id: string
  kind?: string
  title?: string | null
  skill?: string
  args?: any
  priority?: number
  assignee?: string | null
  state: string
  attempts?: number
  lease?: { owner: string | null; until: number | null }
  progress?: any
  result?: any
  interrupted?: any
  createdAt?: number
  updatedAt?: number
}

const TERMINAL = new Set(['done', 'failed', 'cancelled'])
/** 允许"重试"（回到 ready）的源状态 —— 与 board_store 的 TRANSITIONS 对齐。 */
const RETRYABLE = new Set(['blocked', 'paused', 'claimed', 'running'])

export const board = reactive({
  jobs: [] as Job[],
  loading: false,
  busy: {} as Record<string, boolean>,
  error: '',
  notice: '',
  /** 只看未终结的单（默认，避免历史把窗口挤满）。 */
  openOnly: true,
  filterText: '',
  /** 只有任务板页面打开时才跟着 board:changed 自动刷新 */
  watching: false,
})

export const openJobs = computed(() => board.jobs.filter(j => !TERMINAL.has(j.state)))

export const visibleJobs = computed(() => {
  const q = board.filterText.trim().toLowerCase()
  const list = board.jobs.slice().sort(byPriorityThenAge)
  if (!q) return list
  return list.filter(j => `${j.id} ${j.skill ?? ''} ${j.title ?? ''} ${j.state}`.toLowerCase().includes(q))
})

function byPriorityThenAge(a: Job, b: Job) {
  const p = (b.priority ?? 0) - (a.priority ?? 0)
  if (p) return p
  return (a.createdAt ?? 0) - (b.createdAt ?? 0)
}

export function canRetry(j: Job): boolean {
  return RETRYABLE.has(j.state)
}

export function canCancel(j: Job): boolean {
  return !TERMINAL.has(j.state)
}

/**
 * ★ WEB-05（中）：`refreshBoard` 要**请求代号**，`board:changed` 要**防抖**。
 *
 * 缺陷原貌（与 `world.ts` 七处 RACE-GUARD 口径不一致）：
 *   · `socket.on('board:changed')` 里直接 `void refreshBoard()` —— 调度器高频改单时
 *     每条变更都发一次 `board:list`（服务端与面板都在做无谓的活）；
 *   · `refreshBoard` 没有代号：两次请求乱序返回时，**旧的那份会把新的盖掉**
 *     （界面上看到的是"取消的单又回来了"）；
 *   · `board.loading` 忙时直接 `return` ⇒ 那条 changed 被**丢掉**，列表一直停在旧状态。
 *
 * 修法：① 500ms 尾随防抖（`scheduleRefresh`）；② `boardSeq` 代号，只有最新一代能写回；
 *   ③ 忙时不丢事件，改标 `dirty`，本轮请求结束后自动补一次。
 */
let boardSeq = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null
/** 忙的时候有没有改单事件被压下来（结束后补一次，别丢）。 */
let dirtyWhileLoading = false

const DEBOUNCE_MS = 500

/** 防抖刷新（`board:changed` 与视图里的手动刷新都走这里）。 */
export function scheduleRefresh(delayMs = DEBOUNCE_MS): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void refreshBoard()
  }, Math.max(0, delayMs))
}

export async function refreshBoard(): Promise<void> {
  // ★ 忙时标 dirty：结束之后补一次（不再像原来那样把 changed 直接丢掉）
  if (board.loading) { dirtyWhileLoading = true; return }
  const seq = ++boardSeq
  board.loading = true
  board.error = ''
  try {
    const r = await request<{ ok: boolean; jobs?: Job[]; reason?: string }>('board:list', {
      scope: 'all',
      openOnly: board.openOnly,
      limit: 200,
    })
    if (seq !== boardSeq) return // RACE-GUARD board：旧回执到达 ⇒ 丢弃（不覆盖新列表）
    if (!r?.ok) { board.error = r?.reason || '读取任务板失败'; return }
    board.jobs = Array.isArray(r.jobs) ? r.jobs : []
  } catch (e: any) {
    if (seq !== boardSeq) return
    board.error = '读取任务板失败：' + (e?.message || String(e))
  } finally {
    if (seq === boardSeq) board.loading = false
    // 忙期间压下来的变更：补一次（排在同一次宏任务之后，避免自旋）
    if (dirtyWhileLoading && seq === boardSeq) {
      dirtyWhileLoading = false
      scheduleRefresh(0)
    }
  }
}

/** 取消（终态）；服务端是权威判定，失败就把原因显示出来。 */
export async function cancelJob(j: Job): Promise<boolean> {
  return setState(jobKey(j), 'cancelled', '已取消')
}

/** 重试：把 blocked/paused/被抢占的单放回 ready，让调度器重新领。 */
export async function retryJob(j: Job): Promise<boolean> {
  return setState(jobKey(j), 'ready', '已放回待领（ready）')
}

function jobKey(j: Job): string { return String(j.id) }

async function setState(id: string, state: string, okText: string): Promise<boolean> {
  if (board.busy[id]) return false
  board.busy[id] = true
  board.error = ''
  board.notice = ''
  try {
    const r = await request<{ ok: boolean; job?: Job; reason?: string; code?: string }>(
      'board:set-state', { id, state },
    )
    if (!r?.ok) { board.error = describe(r); return false }
    board.notice = `${id} ${okText}`
    await refreshBoard()
    return true
  } catch (e: any) {
    board.error = '操作失败：' + (e?.message || String(e))
    return false
  } finally {
    board.busy[id] = false
  }
}

function describe(r: { reason?: string; code?: string }): string {
  const tail = r?.reason ? `：${r.reason}` : ''
  if (r?.code === 'LEASE_LOST') return '这张单正被别的 bot 持有（租约未过期）' + tail
  if (r?.code === 'NO_PERMISSION') return '没有权限改这张单' + tail
  return '操作被拒绝' + tail
}

let inited = false
export function initBoard() {
  if (inited) return
  inited = true
  // 板变化时自动刷新（只刷新"正在看板"的页面由 view 自己控制，这里只登记监听）
  // ★ WEB-05：**防抖** + 忙时补一次（原来是无防抖直调，且 loading 期间直接丢弃事件）
  socket.on('board:changed', () => {
    if (!board.watching) return
    scheduleRefresh()
  })
}
