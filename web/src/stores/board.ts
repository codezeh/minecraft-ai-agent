import { reactive, computed } from 'vue'
import { socket, request, emitControl } from '../api/socket'
import { humanizeControl } from '../api/humanize'
// ★ t5：第一夜的**判据**全在纯逻辑叶子里（零依赖、有离线单测 web/scripts/first-night-core-unit.mjs）。
//   这里只做"取数 + 状态搬运"，判据不在这里再写一遍（否则界面与单测必然漂）。
import {
  summarizeNight,
  findNightParent,
  pickNightJob,
  FIRST_NIGHT_COMMAND as firstNightCommand,
  type StopAck,
} from '../api/first-night-core'
import type {
  BoardJobView,
  BoardListRequest,
  BoardListResponse,
  BoardScope,
  BoardSetStateRequest,
  BoardSetStateResponse,
} from '../api/types'

/**
 * #68：任务板最小入口（后端 board:* 早就有，前端一直零入口）。
 * 只做三件事：列单、取消、重试。不做建单/编辑/共享数据 —— 那些留给完整产品。
 *
 * ★ t5：文件末尾追加了「和 AI 队友一起过第一夜」那一段（`job:*` 作业状态 + 板上子单进度）。
 *   它同样**不建单**：一键开局发的是**已有的** `!do("first_night", "")` 命令，
 *   由后端的 `strat_first_night` 策略自己拆单 —— 前端不加任何新契约。
 *
 * 契约（board_server.js）：`board:list {scope:'all',openOnly,limit}` → `{ok,jobs}`；
 * `board:set-state {id,state}` → `{ok,job}`；面板连接（role=panel）允许改任意单。
 */
/** 任务板条目：以生成契约为唯一来源；外部继续从本模块导入 `Job`。 */
export type Job = BoardJobView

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
    const scope: BoardScope = 'all'
    const req: BoardListRequest = {
      scope,
      openOnly: board.openOnly,
      limit: 200,
    }
    const r = await request<BoardListResponse>('board:list', req)
    if (seq !== boardSeq) return // RACE-GUARD board：旧回执到达 ⇒ 丢弃（不覆盖新列表）
    if (!r.ok) {
      board.error = r.reason || r.code || '读取任务板失败'
      return
    }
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

async function setState(
  id: string,
  state: BoardSetStateRequest['state'],
  okText: string,
): Promise<boolean> {
  if (board.busy[id]) return false
  board.busy[id] = true
  board.error = ''
  board.notice = ''
  try {
    const req: BoardSetStateRequest = { id, state }
    const r = await request<BoardSetStateResponse>('board:set-state', req)
    if (!r.ok) { board.error = describe(r); return false }
    board.notice = `${r.job.id} ${okText}`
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

/* ═══════════════════════════════════════════════════════════════════════════
 * t5：「和 AI 队友一起过第一夜」+ 面板作业状态（`job:*`）
 *
 * 为什么这一段放在 board.ts 而不是新开一个 store：
 *   它读的是**同一批**单（任务板）+ 同一只 bot 的作业状态，跟 `board:*` 用同一套
 *   `request` / 竞态守卫 / 防抖口径。新开一个 store 会造出"两份列表、两套刷新"，
 *   正是本仓反复踩过的"库一套、socket 一套"。
 *
 * 两层数据（缺一不可，见 `api/first-night-core.ts` 的说明）：
 *   ① `job:*`（t4）—— 接单 / 在跑 / 结果 + 停止 / 重试。**外壳**。
 *   ② `board:list`   —— 父单 + 六步子单的真实状态、进度、失败原因。**内容**。
 *      `!do("first_night","")` 只负责开单，动作是调度器跑的，所以进度只能从子单来。
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 面板作业（`job:list` / `job:changed` 的形状，白名单字段见 `panel_job_server.js`）。 */
export interface PanelJob {
  id: string
  agent?: string | null
  command?: string | null
  message?: string | null
  state: string
  attempt?: number
  retryOf?: string | null
  previousFailure?: any
  progress?: { done?: number | null; total?: number | null; label?: string | null } | null
  reason?: string | null
  detail?: string | null
  /** t9：取值范围见 `api/first-night-core.ts` 的 `SETTLED_BY`（**没有 reply**）。 */
  settledBy?: string | null
  /** ★ t9：真的进入过动作（不是"消息发出去了"）。succeeded ⇒ 它必为 true。 */
  executed?: boolean
  executedAt?: number | null
  executedLabel?: string | null
  createdAt?: number
  updatedAt?: number
  startedAt?: number | null
  endedAt?: number | null
}

/** 第一夜卡片的状态：作业外壳 + 板上步骤（**只读**投影，不改任何后端契约）。 */
export const night = reactive({
  /** 这张卡盯着哪只 bot（切换 agent 时换）。 */
  agent: '',
  /** 该 bot 的作业（新在前；`job:changed` 推送会 upsert 进来）。 */
  panelJobs: [] as PanelJob[],
  /**
   * 板上与第一夜相关的单（父单 + 子单 + 之前见过的子单）。
   * ★ **只增不删**（同一次开局内）：`board:list` 是 `priority DESC, createdAt ASC` + LIMIT，
   *   历史单多的时候"刚做完的子单"可能被挤出窗口；如果每次整表替换，进度就会**倒退**。
   *   父单换了（新开一夜）才清空 —— 这样进度只可能往前走。
   */
  boardJobs: [] as Job[],
  /** 当前盯着的父单 id（换了就重置 boardJobs）。 */
  parentId: '',
  loading: false,
  /** 有请求在飞（按钮防连点）。 */
  busy: false,
  error: '',
  notice: '',
  /** 只有卡片在页面上时才跟着 `job:changed` 自动刷新。 */
  watching: false,
  /**
   * ★ t11：最近一次 `job:stop` 的**回执事实**（t9 的 `interrupted / actionWasRunning /
   * stillExecuting`）。绑定 jobId —— 换了作业就不再套用到新的那条上。
   * `stillExecuting:true` 时界面说「停止中（还在收尾）」，**不许**说"已停止"。
   */
  stopAck: null as (StopAck & { jobId: string }) | null,
})

/** 一键开局的按钮串（`!do` 的参数只认双引号；见 `commands/actions.js` 的 t53 注释）。 */
export const FIRST_NIGHT_COMMAND = firstNightCommand

/** 合成视图：组件只渲染它（所有判据在 `api/first-night-core.ts`，有离线单测）。 */
export const nightView = computed(() => {
  // 停止回执只对**它自己那条作业**有效（重试会开新作业，旧回执不能套到新的上）
  const ack = night.stopAck
  const target = pickNightJob(night.panelJobs)
  const applies = !!ack && !!target?.id && ack.jobId === target.id
  return summarizeNight({
    panelJobs: night.panelJobs,
    boardJobs: night.boardJobs,
    stopAck: applies ? ack : null,
  })
})

let nightSeq = 0
let nightTimer: ReturnType<typeof setTimeout> | null = null
let nightDirty = false
let nightContext = 0

export function selectNightAgent(agentName: string): void {
  const name = String(agentName ?? '').trim()
  if (name === night.agent) return
  nightContext++
  nightSeq++
  if (nightTimer) clearTimeout(nightTimer)
  if (stopRecheckTimer) clearTimeout(stopRecheckTimer)
  nightTimer = null
  stopRecheckTimer = null
  nightDirty = false
  Object.assign(night, {
    agent: name, parentId: '', boardJobs: [], panelJobs: [],
    loading: false, busy: false, notice: '', error: '', stopAck: null,
  })
}

function isNightContext(name: string, context: number): boolean {
  return night.agent === name && nightContext === context
}

/**
 * 防抖刷新（调度器跑单时 `board:changed` 很密）。
 *
 * `boardOnly` 的用途：子单变化只需要重读任务板。`job:list` 在服务端是**限流**的
 * （60 次/60 秒，`panel_job_server.js` 的 RATE.list），跟着每一拍都去拉一次会被打回
 * RATE_LIMITED —— 那时面板反而看不到作业状态。
 */
export function scheduleNightRefresh(delayMs = 600, boardOnly = false): void {
  if (nightTimer) clearTimeout(nightTimer)
  nightTimer = setTimeout(() => {
    nightTimer = null
    void (boardOnly ? refreshNightBoard() : refreshNight())
  }, Math.max(0, delayMs))
}

/** 只重读任务板（子单进度/原因）；不发 `job:list`（省限流配额）。 */
export async function refreshNightBoard(agentName?: string): Promise<void> {
  const name = String(agentName ?? night.agent ?? '').trim()
  if (!name) return
  if (name !== night.agent) selectNightAgent(name)
  if (night.loading) { nightDirty = true; return }
  const seq = ++nightSeq
  night.loading = true
  try {
    const [openRes, allRes] = await Promise.all([
      request<BoardListResponse>('board:list', { scope: 'mine', mine: name, openOnly: true, limit: 500 }),
      request<BoardListResponse>('board:list', { scope: 'mine', mine: name, openOnly: false, limit: 500 }),
    ])
    if (seq !== nightSeq || name !== night.agent) return
    const rows: Job[] = []
    if (openRes?.ok && Array.isArray(openRes.jobs)) rows.push(...openRes.jobs)
    if (allRes?.ok && Array.isArray(allRes.jobs)) rows.push(...allRes.jobs)
    if (!openRes?.ok && !allRes?.ok) {
      night.error = `任务板读不到：${openRes?.reason || allRes?.reason || '服务端没回原因'}`
      return
    }
    await supplementNightRows(rows)
    if (seq !== nightSeq || name !== night.agent) return
    ingestNightRows(rows)
  } catch (e: any) {
    if (seq !== nightSeq || name !== night.agent) return
    night.error = '读取第一夜步骤失败：' + (e?.message || String(e))
  } finally {
    if (seq === nightSeq) night.loading = false
    if (nightDirty && seq === nightSeq) { nightDirty = false; scheduleNightRefresh(0) }
  }
}

/**
 * 拉一次"作业 + 板上单"。
 *
 * 两个 list 都发（不是二选一）：
 *   · `job:list` 的回答是作业外壳；
 *   · `board:list` 用 `openOnly:true` 保证**没终结的子单不会被历史挤掉**（SQL 里过滤），
 *     再用 `openOnly:false` 尽量把已完成的子单也拿到（拿不到就靠"只增不删"的记忆保住进度）。
 * 任一个失败都**不吞**：把原因挂到 `night.error`，界面上说清"作业状态读不到"。
 */
export async function refreshNight(agentName?: string): Promise<void> {
  const name = String(agentName ?? night.agent ?? '').trim()
  if (!name) return
  if (name !== night.agent) selectNightAgent(name)
  if (night.loading) { nightDirty = true; return }
  const seq = ++nightSeq
  night.loading = true
  night.error = ''
  try {
    const [jobsRes, openRes, allRes] = await Promise.all([
      request<{ ok: boolean; jobs?: PanelJob[]; code?: string; message?: string }>(
        'job:list', name, { limit: 50 },
      ),
      request<BoardListResponse>(
        'board:list', { scope: 'mine', mine: name, openOnly: true, limit: 500 },
      ),
      request<BoardListResponse>(
        'board:list', { scope: 'mine', mine: name, openOnly: false, limit: 500 },
      ),
    ])
    if (seq !== nightSeq || name !== night.agent) return // RACE-GUARD night
    const problems: string[] = []
    if (jobsRes?.ok) {
      night.panelJobs = Array.isArray(jobsRes.jobs)
        ? jobsRes.jobs.filter(job => !job.agent || String(job.agent) === name) : []
    } else {
      problems.push(`作业状态读不到：${jobsRes?.message || jobsRes?.code || '服务端没回原因'}`)
    }
    const rows: Job[] = []
    if (openRes?.ok && Array.isArray(openRes.jobs)) rows.push(...openRes.jobs)
    if (allRes?.ok && Array.isArray(allRes.jobs)) rows.push(...allRes.jobs)
    if (!openRes?.ok && !allRes?.ok) {
      problems.push(`任务板读不到：${openRes?.reason || allRes?.reason || '服务端没回原因'}`)
    }
    await supplementNightRows(rows)
    if (seq !== nightSeq || name !== night.agent) return
    ingestNightRows(rows)
    night.error = problems.join(' · ')
  } catch (e: any) {
    if (seq !== nightSeq || name !== night.agent) return
    night.error = '读取第一夜状态失败：' + (e?.message || String(e))
  } finally {
    if (seq === nightSeq) night.loading = false
    if (nightDirty && seq === nightSeq) {
      nightDirty = false
      scheduleNightRefresh(0)
    }
  }
}

/** 把一次 `board:list` 的结果并进 `night.boardJobs`（**父单换了才清空**，否则只增不删）。 */
async function supplementNightRows(rows: Job[]): Promise<void> {
  if (!night.parentId) return
  const present = new Set(rows.map(row => row.id))
  const known = new Map(night.boardJobs.map(row => [row.id, row]))
  const ids = [...new Set([night.parentId, ...night.boardJobs.map(row => row.id)])]
    .filter(id => !TERMINAL.has(known.get(id)?.state ?? ''))
    .filter(id => !present.has(id)).slice(0, 64)
  const replies = await Promise.allSettled(ids.map(id => request<{ ok: boolean; job?: Job | null }>('board:get', { id })))
  for (const reply of replies) {
    if (reply.status === 'fulfilled' && reply.value?.ok && reply.value.job) rows.push(reply.value.job)
  }
}

function ingestNightRows(rows: Job[]): void {
  if (!rows.length) return
  /** 只认这只 bot 的单（板上还有别的 bot 的、以及共享单）。 */
  const mine = (j: Job) => String(j.assignee ?? '') === night.agent
  let parent = findNightParent(rows.filter(mine) as any) as Job | null
  const current = night.boardJobs.find(row => row.id === night.parentId)
  if (current && (!parent || Number(parent.createdAt ?? 0) < Number(current.createdAt ?? 0))) parent = current
  const keepIds = new Set<string>()
  if (parent?.id) {
    if (night.parentId && night.parentId !== parent.id) {
      // 换了新一夜：旧父单的子单不再属于"这一次"，清掉（否则进度会把两夜混起来）
      night.boardJobs = []
    }
    night.parentId = parent.id
    for (const j of rows) {
      if ((j.id === parent.id || String(j.parentId ?? '') === parent.id)
        && (!j.assignee || mine(j))) keepIds.add(j.id)
    }
  } else if (night.parentId) {
    // 板上一张第一夜父单都没读到时，不要顺手把已有视图清空（可能是窗口被历史挤掉了）
    for (const j of night.boardJobs) keepIds.add(j.id)
  } else {
    // 还没有父单：只把这只 bot 自己的单收进来，**不要**把别人整张板灌进内存
    for (const j of rows) if (mine(j)) keepIds.add(j.id)
  }
  const byId = new Map<string, Job>()
  for (const j of night.boardJobs) byId.set(j.id, j)
  for (const j of rows) {
    if (!keepIds.has(j.id)) continue
    byId.set(j.id, { ...(byId.get(j.id) ?? {}), ...j })
  }
  night.boardJobs = Array.from(byId.values())
}

/** 面板作业推送：upsert 一条（`job:changed` 只有白名单字段，形状与 `job:list` 一致）。 */
function upsertPanelJob(view: PanelJob): void {
  if (!view?.id) return
  if (night.agent && view.agent && String(view.agent) !== night.agent) return
  const i = night.panelJobs.findIndex((j) => j.id === view.id)
  if (i >= 0) night.panelJobs.splice(i, 1, { ...night.panelJobs[i], ...view })
  else night.panelJobs = [view, ...night.panelJobs]
}

/**
 * 一键开局：**只发一条已有命令**（`!do("first_night", "")`），不新建后端入口。
 *
 * 服务端对"有副作用的快捷指令"会在 ack 里带回 `jobId`（t4），这里把它当成"已接单"的
 * 第一帧显示出来，随后 `job:changed` 推送会把执行/结果补齐 —— 玩家不用等轮询。
 */
export async function startFirstNight(agentName: string): Promise<boolean> {
  const name = String(agentName || '').trim()
  if (!name) { night.error = '没有选中的 bot'; return false }
  selectNightAgent(name)
  if (night.busy) return false
  const context = nightContext
  night.busy = true
  night.error = ''
  night.notice = ''
  night.agent = name
  // 新的一单：旧的停止回执不能套到它头上（否则"停止中"会跟着新作业显示）
  night.stopAck = null
  try {
    const r = await emitControl('send-message', name, { from: '面板', message: FIRST_NIGHT_COMMAND })
    if (!isNightContext(name, context)) return false
    if (!r.ok) {
      night.error = humanizeControl(r.code, (r as any).message)
      return false
    }
    const jobId = typeof (r as any).jobId === 'string' ? (r as any).jobId : ''
    if (jobId) {
      upsertPanelJob({
        id: jobId,
        agent: name,
        command: '!do',
        message: FIRST_NIGHT_COMMAND,
        state: String((r as any).state || 'accepted'),
        createdAt: Date.now(),
      })
      night.notice = '已接单：她开始按顺序准备第一夜了'
    } else {
      // 老服务端（没有 t4 的作业 ack）：仍然发了指令，但要说清"没有作业状态可跟"
      night.notice = '指令已发出（这个 mindserver 没有作业状态，只能看任务板）'
    }
    night.watching = true
    scheduleNightRefresh(300)
    return true
  } catch (e: any) {
    if (!isNightContext(name, context)) return false
    night.error = '发送失败：' + (e?.message || String(e))
    return false
  } finally {
    if (isNightContext(name, context)) night.busy = false
  }
}

/**
 * `job:stop` 的回执形状（t9）。除 `{ok,state,job}` 外多了三个**事实字段**：
 *   · `interrupted`        —— 中断信号发出去了没有；
 *   · `actionWasRunning`   —— 按下去那一刻，这条作业的动作是不是在跑；
 *   · `stillExecuting`     —— 回执这一刻她的动作层**还在执行**（→ 界面不许说"已停止"）。
 *
 * 失败时的 `reason` 也是 t9 定的：`unknown_job`（没有这条） / `job_terminal`（已结束且没有在跑的动作）。
 */
interface StopAckPayload {
  ok: boolean
  state?: string
  interrupted?: boolean
  actionWasRunning?: boolean
  stillExecuting?: boolean
  job?: PanelJob
  reason?: string
  code?: string
  message?: string
}

let stopRecheckTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 停止：**先落"已取消"，再打断她**（服务端 `_stopJob` 的顺序），前端只如实转述回执。
 *
 * ★ t11：`stillExecuting:true` 的语义是"停止请求已发出，但她还在收尾"。
 *   `actions.stop()` 有 10 秒僵尸窗口，而 ack 只等 3 秒 —— 所以**必须**先这么显示，
 *   然后再自动复核一次（`recheckStop`），免得界面永远停在"收尾中"。
 */
export async function stopNightJob(): Promise<boolean> {
  const job = nightView.value.job
  const name = night.agent
  if (!job?.id || !name) return false
  if (night.busy) return false
  const context = nightContext
  const jobId = job.id
  night.busy = true
  night.error = ''
  night.notice = ''
  try {
    const r = await request<StopAckPayload>('job:stop', name, jobId)
    if (!isNightContext(name, context)) return false
    if (!r?.ok) {
      // `job_terminal`：其实已经结束、也没有在跑的动作 —— 这不是"失败"，是"没什么可停的"
      if (r?.reason === 'job_terminal') {
        night.stopAck = null
        if (r.job) upsertPanelJob(r.job)
        night.notice = r.message || '这条作业已经结束了，没有在跑的动作'
        scheduleNightRefresh(200)
        return true
      }
      night.error = `停止没成功：${r?.message || humanizeControl(r?.code)}`
      return false
    }
    applyStopAck(jobId, r)
    if (r.job) upsertPanelJob(r.job)
    else upsertPanelJob({ ...job, id: jobId, state: 'cancelled' })
    night.notice = r.stillExecuting === true
      ? '停止请求已发出，但她还在收尾 —— 稍后会自动再确认一次（也可以点「再确认」）'
      : '已停止：这一单不会再继续（要接着做请点「重试」）'
    scheduleNightRefresh(200)
    if (r.stillExecuting === true) scheduleStopRecheck(jobId, 4000)
    return true
  } catch (e: any) {
    if (!isNightContext(name, context)) return false
    night.error = '停止失败：' + (e?.message || String(e))
    return false
  } finally {
    if (isNightContext(name, context)) night.busy = false
  }
}

/** 把回执里的事实记下来（只记这三个字段 + 归属作业 id）。 */
function applyStopAck(jobId: string, r: StopAckPayload): void {
  night.stopAck = {
    jobId,
    interrupted: r.interrupted === true,
    actionWasRunning: r.actionWasRunning === true,
    stillExecuting: r.stillExecuting === true,
  }
}

/** 自动复核（有界、只一次）：还在收尾就再问一次`_stopJob`（它在"没有动作"时会回 job_terminal）。 */
function scheduleStopRecheck(jobId: string, delayMs: number): void {
  if (stopRecheckTimer) clearTimeout(stopRecheckTimer)
  const name = night.agent
  const context = nightContext
  stopRecheckTimer = setTimeout(() => {
    stopRecheckTimer = null
    if (isNightContext(name, context)) void recheckStop(jobId)
  }, Math.max(0, delayMs))
}

/**
 * 再确认一次"她到底停稳了没有"（用户在"停止中/还在收尾"时点的那一下，或自动复核）。
 *
 * 为什么复用 `job:stop` 而不是新事件：后端没有"只读地问我还在不在执行"的入口，而
 * `_stopJob` 在**没有在跑的动作**时会回 `job_terminal` + 一句人话 —— 正好够用来确认。
 */
export async function recheckStop(jobIdArg?: string): Promise<boolean> {
  const jobId = String(jobIdArg ?? night.stopAck?.jobId ?? nightView.value.job?.id ?? '')
  const name = night.agent
  if (!jobId || !name || night.busy) return false
  const context = nightContext
  night.busy = true
  try {
    const r = await request<StopAckPayload>('job:stop', name, jobId)
    if (!isNightContext(name, context)) return false
    if (r?.ok) {
      applyStopAck(jobId, r)
      if (r.job) upsertPanelJob(r.job)
      night.notice = r.stillExecuting === true
        ? '她还在收尾，再等一下（这个窗口最长约 10 秒）'
        : '已停止：她腾出手了'
      if (r.stillExecuting === true) scheduleStopRecheck(jobId, 4000)
    } else if (r?.reason === 'job_terminal') {
      // 已经结束且没有在跑的动作 ⇒ 这次是真的停稳了
      night.stopAck = { jobId, interrupted: night.stopAck?.interrupted === true, actionWasRunning: night.stopAck?.actionWasRunning === true, stillExecuting: false }
      if (r.job) upsertPanelJob(r.job)
      night.notice = '已停稳：她现在没有在跑的动作'
    } else {
      night.error = `再确认失败：${r?.message || humanizeControl(r?.code)}`
      return false
    }
    scheduleNightRefresh(200)
    return true
  } catch (e: any) {
    if (!isNightContext(name, context)) return false
    night.error = '再确认失败：' + (e?.message || String(e))
    return false
  } finally {
    if (isNightContext(name, context)) night.busy = false
  }
}

/**
 * 重试：`job:retry` 开一张**新作业**（`attempt+1`，保留上次失败原因），不是把终态改回 running。
 * 新作业会立刻回 `{jobId}`，界面上"第 N 次"和"上次为什么失败"都还在。
 */
export async function retryNightJob(): Promise<boolean> {
  const job = nightView.value.job
  const name = night.agent
  if (!job?.id || !name) return false
  if (night.busy) return false
  const context = nightContext
  night.busy = true
  night.error = ''
  night.notice = ''
  try {
    const r = await request<{ ok: boolean; jobId?: string; state?: string; job?: PanelJob; code?: string; message?: string }>(
      'job:retry', name, job.id,
    )
    if (!isNightContext(name, context)) return false
    if (!r?.ok) {
      night.error = `重试没成功：${r?.message || humanizeControl(r?.code)}`
      return false
    }
    // 重试 = **新作业**：旧作业的停止回执与它无关
    night.stopAck = null
    if (r.job) upsertPanelJob(r.job)
    else if (r.jobId) {
      upsertPanelJob({
        id: String(r.jobId), agent: name, command: '!do', message: FIRST_NIGHT_COMMAND,
        state: String(r.state || 'accepted'), createdAt: Date.now(), attempt: (job.attempt ?? 1) + 1,
      })
    }
    night.notice = '已重试：这是新的一次（上一次的原因还留在下面）'
    scheduleNightRefresh(300)
    return true
  } catch (e: any) {
    if (!isNightContext(name, context)) return false
    night.error = '重试失败：' + (e?.message || String(e))
    return false
  } finally {
    if (isNightContext(name, context)) night.busy = false
  }
}

/** 单张**子单**放回 ready（"缺工具补上了，这一步再做一次"；走已有 `board:set-state`）。 */
export async function retryNightStep(j: Job): Promise<boolean> {
  const name = night.agent
  const context = nightContext
  if (!name || (j.assignee && String(j.assignee) !== name)) return false
  const ok = await retryJob(j)
  if (ok && isNightContext(name, context)) scheduleNightRefresh(200)
  return ok
}

let nightInited = false
/**
 * 登记监听（幂等）。
 *
 * ★ 帧形状：服务端 `panel_job_server.js` 广播的是 **`job:changed(agentName, frame)`**（两个参数，
 *   与 `bot-output` / `agent-event` 同口径），不是我一开始想当然的"一个对象"。
 *   所以这里两个参数都收：`agentName` 用来过滤"别的 bot 的作业"，`frame` 才是白名单字段的作业快照。
 */
export function initNight(): void {
  if (nightInited) return
  nightInited = true
  socket.on('job:changed', (agentName: string, frame?: PanelJob) => {
    if (!night.watching) return
    const view = (frame && typeof frame === 'object' ? frame : null) as PanelJob | null
    if (!view || !view.id) return
    if (night.agent && agentName && String(agentName) !== night.agent) return
    upsertPanelJob(view)
    scheduleNightRefresh()
  })
  /**
   * ★ 子单的状态变化走的是 `board:changed`（调度器改单），**不是** `job:changed`
   *   （那是"一条面板指令"的作业）。少了这一条，进度只会停在打开页面那一刻。
   */
  socket.on('board:changed', () => {
    if (!night.watching) return
    scheduleNightRefresh(600, true)   // 只重读板：`job:list` 有限流，别跟着每一拍打
  })
}
