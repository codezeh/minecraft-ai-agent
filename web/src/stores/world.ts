/**
 * t3：存档只读视图的数据层 —— 队伍 / 库存 / 事件 / 联邦。**只有读，没有写。**
 *
 * 契约来源全部是服务端**已有**实现（不猜字段）：
 *   · 队伍   → `team:list`、`team:chest-list`（board_server.js）
 *   · 库存   → `inventory:snapshot`、`inventory:ledger`（board_server.js）
 *   · 联邦   → `federation-status`（mindserver.js，t1 接线，凭证已脱敏）
 *   · 事件   → `events:since` —— ★ **服务端还没有这个事件**（见 docs/audit-r6/fixes4/wiring-web.md §5）。
 *              面板按约定形状实现，接上即点亮；在那之前如实显示"未接线"，不伪造时间线。
 *
 * 状态语义（空态必须诚实，别把"没接"说成"没有数据"）：
 *   `ok`        拿到回执（数据可能为空 —— 空 = 真的没有）
 *   `error`     服务端明确拒绝（带 code/reason，例如 NO_BOARD / NO_PERMISSION）
 *   `not-wired` 发出去但**没回执** ⇒ 这个事件在服务端大概率没接（不是"没有数据"）
 */
import { reactive, computed } from 'vue'
import { requestRead } from '../api/socket'
import type {
  TeamRow, TeamChestRow, StockItemRow, StockContainerRow, ReservationRow, LedgerRow,
  FederationStatusResult, VisitGrantRow, KnownPeerRow, AllowedPeerRow, GlobalEventRow,
} from '../api/types'

export type Phase = 'idle' | 'loading' | 'ok' | 'error' | 'not-wired'

export interface ReadOut<T> {
  phase: Phase
  message: string
  /** 服务端给的原始 reason（`ok:false` 时），视图据此区分"没接"与"参数被拒"。 */
  reason: string
  data: T | null
}

/** 只读请求超时：比控制面（15s/8s）短 —— 没有回执就是没有回执，让人早点知道。 */
const READ_TIMEOUT_MS = 6000

/** 服务端的拒绝码 → 人话（翻不动就把 reason 原样带出来，不许把原因吃掉）。 */
const FAIL_MAP: Record<string, string> = {
  NO_BOARD: '服务端没有解析出存档维度（world_id 为空）：这些表按存档存，没存档就没有可看的数据',
  NO_TARGET: '目标不存在（存档里没有这条记录）',
  NO_PERMISSION: '服务端拒绝：身份/归属校验没过',
  INTERNAL: '服务端内部错误',
  TOO_MUCH: '请求量过大（服务端限流或参数超限）',
}

function describeFail(r: any): string {
  const code = String(r?.code ?? '').trim()
  const reason = String(r?.reason ?? r?.message ?? '').trim()
  const head = FAIL_MAP[code] || (code ? `服务端拒绝（${code}）` : '服务端拒绝了这次读取')
  if (reason && reason !== code) return `${head}：${reason}`
  if (!code && !reason) return '服务端拒绝了这次读取（没给原因）'
  return head
}

/** 一次只读请求 → 三态之一。**不抛**（视图只关心"该显示什么"）。 */
async function readOnce<T>(event: string, payload: any = {}, timeoutMs = READ_TIMEOUT_MS): Promise<ReadOut<T>> {
  try {
    const r: any = await requestRead<any>(event, payload, timeoutMs)
    if (r && r.ok === false) {
      return { phase: 'error', message: describeFail(r), reason: String(r.reason ?? ''), data: null }
    }
    if (!r || r.ok !== true) {
      return { phase: 'error', message: '回执无法识别（既不是 ok:true 也不是 ok:false）', reason: '', data: null }
    }
    return { phase: 'ok', message: '', reason: '', data: r as T }
  } catch (e: any) {
    const code = String(e?.code ?? '')
    if (code === 'OFFLINE') {
      return { phase: 'error', message: '未连接到 mindserver：这条读取没有发出去', reason: 'OFFLINE', data: null }
    }
    if (code === 'UNKNOWN_RESULT') {
      return {
        phase: 'not-wired',
        message: `服务端没有回应 ${event}（大概率没接这个只读入口；不是"没有数据"）`,
        reason: 'NO_ACK',
        data: null,
      }
    }
    return { phase: 'error', message: String(e?.message ?? e), reason: '', data: null }
  }
}

// ── 行级 normalize（WEB-01：一条脏行不许炸整页）────────────────────────────
/**
 * ★ WEB-01（高）：只对**外层容器**做 `Array.isArray` 是不够的。
 *
 * 缺陷原貌：`teams/chests/items/containers/reservations/entries/events/grants` 每行都是
 *   服务端原样回执；只要有一行字段缺失或类型不对，模板里
 *   `e.kind.startsWith(...)`（EventsPanel:85）、`t.members.length`（TeamPanel:70-73）、
 *   `a.item.localeCompare(...)`（StockPanel:36）、`p.aliases.length`（IdentityPanel:388/392/393）
 *   就会抛 `TypeError` ⇒ Vue 卸载出错子树 ⇒ **整块面板/整页白屏**。
 *   比"报错"更糟的是：空列表还会被读成"没有数据"。
 *
 * 修法：每个 loader 在**写回视图之前**过一遍行级 normalize：
 *   · 缺字段给**显式默认值**（既不 undefined，也不静默丢行 —— 坏行留在列表里看得见）；
 *   · 数组字段一律兜底 `[]`，模板可以直接 `.length` / `v-for`；
 *   · 行主键缺失时用行号补一个稳定值，避免 `:key` 变 undefined 而串行渲染。
 *   注意：这里**不隐藏**字段不全的行，也不改服务端语义 —— 只是让它"能显示"。
 */
type RawRow = Record<string, any> | null

function rowOf(raw: unknown): RawRow {
  return raw && typeof raw === 'object' ? (raw as Record<string, any>) : null
}

/** 文本字段：字符串原样，数字/布尔转字符串，其它（缺字段/null/对象）给显式默认值。 */
export function normText(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return fallback
}

export function normTextOrNull(v: unknown): string | null {
  if (v == null) return null
  const s = normText(v, '')
  return s === '' ? null : s
}

/** 数字字段：只有有限数才算数，否则给默认值（`NaN` 进模板会让格式化函数全变 "NaN"）。 */
export function normNum(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function normNumOrNull(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** 布尔字段：容忍 1/0、"true"/"false"；都不是就按调用方给的默认值。 */
export function normFlag(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v
  if (v === 1 || v === '1' || v === 'true') return true
  if (v === 0 || v === '0' || v === 'false') return false
  return fallback
}

/** 数组字段一律兜底：非数组 ⇒ `[]`；数组里每行走 mapper（mapper 不会丢行）。 */
function normRows<T>(v: unknown, map: (row: RawRow, i: number) => T): T[] {
  if (!Array.isArray(v)) return []
  return v.map((raw, i) => map(rowOf(raw), i))
}

/** `Record<string, number>`（容器内容）：非对象 ⇒ `{}`，值不是数就剔掉。 */
function normCounts(v: unknown): Record<string, number> {
  const src = rowOf(v)
  if (!src) return {}
  const out: Record<string, number> = {}
  for (const [k, n] of Object.entries(src)) {
    const num = Number(n)
    if (Number.isFinite(num)) out[k] = num
  }
  return out
}

/** 行主键：缺 id 时用行号补，保证 `:key` 稳定且不重复到离谱。 */
function normId(v: unknown, i: number, prefix: string): string {
  const s = normText(v, '')
  return s || `${prefix}-${i + 1}`
}

export function normalizeTeamMemberRow(raw: RawRow, i = 0): TeamRow['members'][number] {
  return {
    avatar_id: normText(raw?.avatar_id, `（未命名成员#${i + 1}）`),
    role: normText(raw?.role, 'member'),
    joined_at: normNum(raw?.joined_at, 0),
  }
}

export function normalizeTeamRow(raw: RawRow, i = 0): TeamRow {
  return {
    id: normId(raw?.id, i, 'team'),
    world_id: normText(raw?.world_id, ''),
    name: normText(raw?.name, `（未命名队伍#${i + 1}）`),
    created_by: normText(raw?.created_by, ''),
    created_at: normNum(raw?.created_at, 0),
    members: normRows(raw?.members, normalizeTeamMemberRow),
    chests: normNum(raw?.chests, 0),
  }
}

export function normalizeTeamChestRow(raw: RawRow, i = 0): TeamChestRow {
  return {
    x: normNum(raw?.x, 0),
    y: normNum(raw?.y, 0),
    z: normNum(raw?.z, 0),
    added_by: normTextOrNull(raw?.added_by),
    added_at: normNum(raw?.added_at, 0),
  }
}

export function normalizeStockItemRow(raw: RawRow, i = 0): StockItemRow {
  const known = normNum(raw?.known, 0)
  const reserved = normNum(raw?.reserved, 0)
  return {
    // 物品名缺失也要能显示：模板里 `i.item.localeCompare(...)` 不允许 undefined
    item: normText(raw?.item, `（未知物品#${i + 1}）`),
    known,
    reserved,
    // available 缺失时按 known - reserved 算（与契约同一个式子），不是凭空 0
    available: normNum(raw?.available, known - reserved),
  }
}

export function normalizeStockContainerRow(raw: RawRow, i = 0): StockContainerRow {
  void i
  return {
    x: normNum(raw?.x, 0),
    y: normNum(raw?.y, 0),
    z: normNum(raw?.z, 0),
    items: normCounts(raw?.items),
    updated_at: normNum(raw?.updated_at, 0),
    dirty: normFlag(raw?.dirty, false),
  }
}

export function normalizeReservationRow(raw: RawRow, i = 0): ReservationRow {
  return {
    id: normId(raw?.id, i, 'res'),
    world_id: normText(raw?.world_id, ''),
    item: normText(raw?.item, `（未知物品#${i + 1}）`),
    qty: normNum(raw?.qty, 0),
    holder: normText(raw?.holder, ''),
    created_at: normNum(raw?.created_at, 0),
    expires_at: normNum(raw?.expires_at, 0),
    status: normText(raw?.status, 'unknown'),
    consumed_qty: normNumOrNull(raw?.consumed_qty),
    closed_at: normNumOrNull(raw?.closed_at),
  }
}

export function normalizeLedgerRow(raw: RawRow, i = 0): LedgerRow {
  return {
    id: normId(raw?.id, i, 'ledger'),
    world_id: normText(raw?.world_id, ''),
    item: normText(raw?.item, `（未知物品#${i + 1}）`),
    delta: normNum(raw?.delta, 0),
    holder: normTextOrNull(raw?.holder),
    reason: normText(raw?.reason, 'unknown'),
    at: normNum(raw?.at, 0),
  }
}

export function normalizeGlobalEventRow(raw: RawRow, i = 0): GlobalEventRow {
  const payload = raw?.payload ?? null
  return {
    id: normId(raw?.id, i, 'event'),
    worldId: normTextOrNull(raw?.worldId),
    avatarId: normTextOrNull(raw?.avatarId),
    // 模板里对 kind 做 startsWith：缺失也必须还是字符串
    kind: normText(raw?.kind, 'unknown'),
    payload,
    // ★ WEB-07：`payloadText` **在这里算一次**（不再由模板每帧每行算两遍：title + 文本）。
    //   注意它先过 `redactPayload`（第二道闸），所以预计算不会把凭据留在缓存里。
    payloadText: payloadText(payload),
    at: normNum(raw?.at, 0),
  }
}

export function normalizeEventKindStat(raw: RawRow, i = 0) {
  return {
    kind: normText(raw?.kind, `unknown-${i + 1}`),
    count: normNum(raw?.count, 0),
    firstAt: normNum(raw?.firstAt, 0),
    lastAt: normNum(raw?.lastAt, 0),
  }
}

export function normalizeVisitGrantRow(raw: RawRow, i = 0): VisitGrantRow {
  return {
    grantId: normId(raw?.grantId, i, 'grant'),
    hostId: normTextOrNull(raw?.hostId) ?? undefined,
    guestId: normTextOrNull(raw?.guestId) ?? undefined,
    issuedAt: normNumOrNull(raw?.issuedAt) ?? undefined,
    expiresAt: normNumOrNull(raw?.expiresAt) ?? undefined,
    maxUses: normNumOrNull(raw?.maxUses) ?? undefined,
    usedCount: normNumOrNull(raw?.usedCount) ?? undefined,
    usedAt: normNumOrNull(raw?.usedAt),
    revokedAt: normNumOrNull(raw?.revokedAt),
    note: normTextOrNull(raw?.note),
  }
}

export function normalizeKnownPeerRow(raw: RawRow, i = 0): KnownPeerRow {
  return {
    peerId: normId(raw?.peerId, i, 'peer'),
    lastAddr: normTextOrNull(raw?.lastAddr),
    firstSeen: normNum(raw?.firstSeen, 0),
    lastSeen: normNum(raw?.lastSeen, 0),
    cardSeq: normNum(raw?.cardSeq, 0),
  }
}

export function normalizeAllowedPeerRow(raw: RawRow, i = 0): AllowedPeerRow {
  return {
    peerId: normId(raw?.peerId, i, 'allowed'),
    addedAt: normNum(raw?.addedAt, 0),
    note: normTextOrNull(raw?.note),
  }
}

/** `expired` 是**字符串 id 数组**（服务端真机形状）：非字符串的元素一律剔掉，别让它进模板。 */
export function normalizeExpiredIds(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.map((x) => normText(x, '')).filter((x) => x !== '')
}

/**
 * ★ WEB-01（IdentityPanel 那三处）：`IdentityPanel.vue:388/392/393` 直接读
 *   `p.aliases.length` / `p.avatars.join()` / `p.retired_avatars.join()`。
 *   旧服务端（或迁移中间态）没有这些数组字段时，一行 `people` 就够让整个身份面板白屏。
 *   这三个 normalize 与上面同一条口径：缺字段 ⇒ 显式默认值（数组 ⇒ `[]`）。
 *   类型来自 `stores/agents.ts` 的契约，这里只做形状收敛，不改语义。
 */
export function normalizeIdentityBindingRow(raw: RawRow, i = 0) {
  return {
    uuid: normTextOrNull(raw?.uuid),
    name: normTextOrNull(raw?.name),
    level: normText(raw?.level, 'unknown'),
    boundAt: normNum(raw?.boundAt, 0),
    expiresAt: normNum(raw?.expiresAt, 0),
    expired: normFlag(raw?.expired, false),
    weak: normFlag(raw?.weak, false),
  }
}

export function normalizeIdentityPersonRow(raw: RawRow, i = 0) {
  const strList = (v: unknown): string[] => {
    if (!Array.isArray(v)) return []
    return v.map((x) => normText(x, '')).filter((x) => x !== '')
  }
  return {
    id: normId(raw?.id, i, 'person'),
    name: normText(raw?.name, `（未命名的人#${i + 1}）`),
    aliases: strList(raw?.aliases),
    state: normText(raw?.state, 'unknown'),
    avatars: strList(raw?.avatars),
    retired_avatars: strList(raw?.retired_avatars),
    invited_by: normTextOrNull(raw?.invited_by),
    invited_at: normNum(raw?.invited_at, 0),
    revoked_by: normTextOrNull(raw?.revoked_by),
    revoked_at: normNum(raw?.revoked_at, 0),
  }
}

export function normalizeIdentityRecoveryRow(raw: RawRow, i = 0) {
  return {
    id: normId(raw?.id, i, 'recovery'),
    person_id: normText(raw?.person_id, ''),
    created_at: normNum(raw?.created_at, 0),
    expires_at: normNum(raw?.expires_at, 0),
    created_by: normTextOrNull(raw?.created_by),
  }
}

/** 待核销的码元数据（`{expiresAt, sessionId}`）：缺字段给 0/null，不丢行。 */
export function normalizePendingCodeRow(raw: RawRow) {
  return {
    expiresAt: normNum(raw?.expiresAt, 0),
    sessionId: normTextOrNull(raw?.sessionId),
  }
}

/** 这只 bot 归谁（`thisBotPerson`）：整体形状也不可信，逐字段收敛。 */
export function normalizeThisBotPerson(raw: unknown) {
  const src = rowOf(raw)
  if (!src) return null
  return {
    id: normText(src.id, ''),
    name: normText(src.name, '（未命名的人）'),
    state: normText(src.state, 'unknown'),
  }
}

/** 身份面板四组数组：**一律返回数组**，模板可以直接 `.length` / `v-for`。 */
export function normalizeIdentityBindings(v: unknown) { return normRows(v, normalizeIdentityBindingRow) }
export function normalizeIdentityPeople(v: unknown) { return normRows(v, normalizeIdentityPersonRow) }
export function normalizeIdentityRecoveries(v: unknown) { return normRows(v, normalizeIdentityRecoveryRow) }
export function normalizePendingCodes(v: unknown) { return normRows(v, normalizePendingCodeRow) }

// ── 队伍 ──────────────────────────────────────────────────────────────────

export const teamView = reactive({
  phase: 'idle' as Phase,
  message: '',
  worldId: '',
  teams: [] as TeamRow[],
  /** 当前 bot（面板顶部选中的 agent）所在的队伍；null = 不在任何队/还没读。 */
  botTeam: null as TeamRow | null,
  botName: '',
  /** 共享仓坐标：**只有本队**能看（服务端按成员判定），所以它是单独一态。 */
  chestPhase: 'idle' as Phase,
  chestMessage: '',
  chests: [] as TeamChestRow[],
})

/**
 * t7：四个 loader 各一个独立代号（与 P2-4 同一机制）。**风险等级低于 P2-4**：这里旧回执覆盖新回执时
 * 数据仍然是真实的（只是不最新），不会像事件筛选那样"显示与筛选条件不符"的结果 —— 但"队伍换了、
 * 仓库还是上一队的"必须挡掉，所以 `team:chest-list` 的子回执也单独编号。
 */
let teamsSeq = 0
let chestSeq = 0

export async function loadTeams(botName = ''): Promise<void> {
  const seq = ++teamsSeq // 新一代队伍请求：在飞的旧请求（含它的共享仓子请求）随之作废
  teamView.phase = 'loading'
  teamView.message = ''
  teamView.botName = botName
  teamView.botTeam = null
  teamView.chests = []
  teamView.chestPhase = 'idle'
  teamView.chestMessage = ''
  const out = await readOnce<{ teams?: TeamRow[]; worldId?: string }>('team:list', {})
  if (seq !== teamsSeq) return // RACE-GUARD teams：旧回执到达 ⇒ 丢弃
  teamView.phase = out.phase
  teamView.message = out.message
  if (out.phase !== 'ok') { teamView.teams = []; return }
  teamView.teams = normRows(out.data?.teams, normalizeTeamRow) // WEB-01：行级 normalize

  teamView.worldId = String(out.data?.worldId ?? '')
  const name = String(botName ?? '').trim()
  teamView.botTeam = name
    ? teamView.teams.find((t) => (t.members || []).some((m) => m.avatar_id === name)) || null
    : null
  // 坐标只对本队可见：不在队里就**不请求**（省一次必然被拒的往返），并如实说明。
  if (!teamView.botTeam) {
    teamView.chestPhase = 'ok'
    teamView.chestMessage = name ? `「${name}」不在任何队伍里：看不到共享仓坐标` : '面板还没选中 bot：看不到共享仓坐标'
    return
  }
  await loadTeamChests(teamView.botTeam.id, name, seq)
}

/** 共享仓坐标（服务端：只有队员能看；面板必须报 `bot`，服务端只认裁决后的身份）。 */
export async function loadTeamChests(teamId: string, botName: string, teamSeq = teamsSeq): Promise<void> {
  const seq = ++chestSeq // 共享仓自己也要编号：后到的"上一队的仓库"不许盖掉新队的
  teamView.chestPhase = 'loading'
  teamView.chestMessage = ''
  const out = await readOnce<{ chests?: TeamChestRow[] }>('team:chest-list', { bot: botName, teamId })
  if (seq !== chestSeq || teamSeq !== teamsSeq) return // RACE-GUARD chest：旧回执 / 上一代队伍的仓库 ⇒ 丢弃
  teamView.chestPhase = out.phase
  teamView.chestMessage = out.message
  teamView.chests = out.phase === 'ok' ? normRows(out.data?.chests, normalizeTeamChestRow) : []
}

// ── 库存（按存档，**不按队**）──────────────────────────────────────────────

export const stockView = reactive({
  phase: 'idle' as Phase,
  message: '',
  worldId: '',
  items: [] as StockItemRow[],
  containers: [] as StockContainerRow[],
  reservations: [] as ReservationRow[],
  /**
   * 快照时**顺手作废的过期券 id 列表**（`inventorySnapshot` 的 `expired`，底层是 `voidExpired()` 的返回值）。
   * ★ 是**数组**不是数字（真机实测：`{"ok":true,...,"reservations":[…],"expired":["uuid"]}`）——
   *   早先按"数量"写，`Number([])||0` 会把它静默压成 0，等于向用户谎报"没有券被作废"。
   */
  expired: [] as string[],
  /** 账本单独一态：快照成功而账本没接时，不能把整页说成坏的。 */
  ledgerPhase: 'idle' as Phase,
  ledgerMessage: '',
  ledger: [] as LedgerRow[],
  ledgerLimit: 100,
})

let stockSeq = 0

export async function loadStock(): Promise<void> {
  const seq = ++stockSeq // 代号见下方守卫：旧快照回执不许盖掉新的
  stockView.phase = 'loading'
  stockView.message = ''
  const out = await readOnce<{
    items?: StockItemRow[]; containers?: StockContainerRow[]; reservations?: ReservationRow[]
    expired?: string[]; worldId?: string
  }>('inventory:snapshot', {})
  if (seq !== stockSeq) return // RACE-GUARD stock：旧回执到达 ⇒ 丢弃
  stockView.phase = out.phase
  stockView.message = out.message
  if (out.phase !== 'ok') {
    stockView.items = []
    stockView.containers = []
    stockView.reservations = []
    stockView.expired = []
    stockView.worldId = ''
    return
  }
  stockView.items = normRows(out.data?.items, normalizeStockItemRow)                 // WEB-01
  stockView.containers = normRows(out.data?.containers, normalizeStockContainerRow)  // WEB-01
  stockView.reservations = normRows(out.data?.reservations, normalizeReservationRow) // WEB-01
  stockView.expired = normalizeExpiredIds(out.data?.expired)
  stockView.worldId = String(out.data?.worldId ?? '')
}

let ledgerSeq = 0

export async function loadLedger(limit = stockView.ledgerLimit): Promise<void> {
  const seq = ++ledgerSeq
  stockView.ledgerPhase = 'loading'
  stockView.ledgerMessage = ''
  const out = await readOnce<{ entries?: LedgerRow[] }>('inventory:ledger', { limit })
  if (seq !== ledgerSeq) return // RACE-GUARD ledger：旧账本回执 ⇒ 丢弃
  stockView.ledgerPhase = out.phase
  stockView.ledgerMessage = out.message
  stockView.ledger = out.phase === 'ok' ? normRows(out.data?.entries, normalizeLedgerRow) : [] // WEB-01
}

/** 预占中（status='held'）：服务端快照已经只回 held 行，这里再筛一次是防回执形状变化。 */
export const heldReservations = computed(() => stockView.reservations.filter((r) => r.status === 'held'))

/** 待对账：`dirty=1` 的容器 —— "上次取用结果不确定，缓存不能当账"。 */
export const dirtyContainers = computed(() => stockView.containers.filter((c) => c.dirty))

/** 对账差异 = 账本里 `reason='reconcile'` 的行（服务端对账只把**真实差额**写账）。 */
export const reconcileRows = computed(() => stockView.ledger.filter((r) => r.reason === 'reconcile'))

/** 可用量为负 = 预占超过缓存里的已知量（对账会报警的那一类）。 */
export const negativeItems = computed(() => stockView.items.filter((i) => i.available < 0))

// ── 事件（`_global` events 只读时间线）─────────────────────────────────────

/**
 * ★ 面板约定的只读入口（t7 由 wire-control 在 `mindserver.js` 接线）：
 *   `events:since {since:number|{at,id}, kind?, limit?}` → `{ok:true, events:[…], count}`
 *   对应 `global_store.sinceEvents()`（`at` 升序、同 `at` 按 `id` 升序，宁重不漏）。
 *   `since` 是**毫秒**（`at >= since`，含边界 ⇒ 会重复，面板按 id 去重）或 `{at,id}` 元组（严格 `>`）。
 *   服务端把 `limit` 夹到 500 上限 ⇒ 面板不假设一次取完，一页满就继续用游标往下拉。
 */
export const EVENTS_SINCE_EVENT = 'events:since'
/** `events:stats` → `{ok:true, kinds:[{kind,count,firstAt,lastAt}]}`（`statsByKind`）；没接就退回静态白名单。 */
export const EVENTS_STATS_EVENT = 'events:stats'

/**
 * 服务端对 `events:since` 的参数拒绝原因（t7 的字面量，见 wiring-web.md §5.1）。
 * 出现这几个 ⇒ 服务端**已经接了**这个事件，只是这次请求不合法 —— 与"压根没接"必须分开说。
 */
const EVENTS_PARAM_REASONS = new Set(['since-invalid', 'kind-invalid', 'limit-invalid', 'internal'])

/** kind 白名单的**只读副本**（来源 `global_store.js:EVENT_KINDS`）。服务端会拒绝白名单外的 kind。 */
export const EVENT_KINDS_READONLY: readonly string[] = [
  'identity.claim', 'identity.invite', 'identity.revoke', 'identity.recover', 'identity.relink',
  'avatar.retire',
  'team.create', 'team.join', 'team.leave', 'team.disband',
  'inventory.reserve', 'inventory.settle', 'inventory.reconcile', 'inventory.rollback',
  'world.migrate', 'world.reset',
  'federation.visit', 'federation.depart', 'federation.card',
  'federation.grant', 'federation.relations', 'federation.peer',
  'block.break', 'block.place', 'block-change',
  'chat.say', 'chat.receive',
  'player.join', 'player.quit',
]

/** 时间窗：面板只读"最近 N"，不给"全库从头扫"的入口（重库/几万行会把浏览器拖死）。 */
export const EVENT_WINDOWS: { label: string; ms: number }[] = [
  { label: '最近 15 分钟', ms: 15 * 60_000 },
  { label: '最近 1 小时', ms: 60 * 60_000 },
  { label: '最近 24 小时', ms: 24 * 60 * 60_000 },
  { label: '最近 7 天', ms: 7 * 24 * 60 * 60_000 },
  { label: '全部（从最早开始）', ms: 0 },
]

export const eventsView = reactive({
  phase: 'idle' as Phase,
  message: '',
  kind: '',
  windowMs: 24 * 60 * 60_000,
  limit: 200,
  events: [] as GlobalEventRow[],
  /** 已读到的最末一条（`{at,id}` 元组游标；服务端按它严格向后翻）。 */
  cursor: null as { at: number; id: string } | null,
  /** 还有没有更多：回执行数 == limit 就认为可能还有（服务端不给 total，这里如实标"可能"）。 */
  mayHaveMore: false,
  /** ★ WEB-07：视图里是否已经因为 `MAX_EVENTS_VIEW` 裁掉了更早的行（界面必须说出来）。 */
  truncated: false,
  loadingMore: false,
  moreMessage: '',
})

function sinceOfWindow(windowMs: number): number {
  const w = Number(windowMs) || 0
  return w > 0 ? Date.now() - w : 0
}

/**
 * 事件视图必须能说清**两种完全不同**的"空"（captain 2026-11-13 明确要求）：
 *   · 服务端没接这个事件 ⇒ "功能没做"；· 接了但没有记录 ⇒ "还没发生过事"。
 * 第三句是补的实话：服务端接了、但这次参数被拒（`since-invalid` 等）—— 那不是"没数据"。
 */
function eventsMessage(out: ReadOut<unknown>): string {
  if (out.phase === 'not-wired') {
    return '服务端未接 events:since，事件视图暂不可用（面板这边已就绪，服务端接上即出数）'
  }
  if (out.phase === 'error') {
    if (out.reason && !EVENTS_PARAM_REASONS.has(out.reason) && out.reason !== 'NO_ACK') return out.message
    return `服务端已接 events:since，但这次读取被拒：${out.message}`
  }
  return ''
}

/**
 * ★ P2-4：请求代号。只有**最新一代**的回执允许写回视图 —— 快速改筛选时旧请求哪怕最后到达也丢弃，
 *   否则会出现"选 inventory.reserve，列表却显示 team.create"。`events:stats` 用同一个机制。
 */
let eventsSeq = 0
let eventStatsSeq = 0

export async function loadEvents(reset = true): Promise<void> {
  const seq = ++eventsSeq // 每次请求取新代号：进行中的旧请求（含"继续往后读"）随之作废
  if (reset) {
    eventsView.phase = 'loading'
    eventsView.message = ''
    eventsView.events = []
    eventsView.cursor = null
    eventsView.mayHaveMore = false
    eventsView.moreMessage = ''
  }
  const since: any = reset ? sinceOfWindow(eventsView.windowMs) : (eventsView.cursor ?? sinceOfWindow(eventsView.windowMs))
  const payload: any = { since, limit: eventsView.limit }
  if (eventsView.kind) payload.kind = eventsView.kind
  const out = await readOnce<{ events?: GlobalEventRow[]; count?: number }>(EVENTS_SINCE_EVENT, payload)
  if (seq !== eventsSeq) return // RACE-GUARD events：旧回执到达 ⇒ 丢弃（不覆盖新筛选的结果）
  if (reset) {
    eventsView.phase = out.phase
    eventsView.message = eventsMessage(out)
  } else if (out.phase !== 'ok') {
    eventsView.moreMessage = eventsMessage(out) || out.message
    return
  }
  if (out.phase !== 'ok') return
  const rows = normRows(out.data?.events, normalizeGlobalEventRow) // WEB-01：kind/at/id 缺一不可
  eventsView.events = capEvents(reset ? rows : mergeEvents(eventsView.events, rows))
  const last = eventsView.events[eventsView.events.length - 1]
  eventsView.cursor = last ? { at: Number(last.at), id: String(last.id) } : eventsView.cursor
  // 窗口用 `at >= since`（宁重不漏）：回执满一页就只能说"可能还有"，不能断言"就这些"
  eventsView.mayHaveMore = rows.length >= eventsView.limit
  eventsView.moreMessage = ''
}

/**
 * ★ WEB-07（低）：事件列表**必须有上限**。
 *
 * 缺陷原貌：`eventsView.events = mergeEvents(...)` 只增不减 —— "继续往后读"点到底
 *   就能把几万条事件全铺进响应式数组，而模板是 `v-for` 全量渲染 + 每行再算一次 payload 文本：
 *   重库/长窗口下页面会直接卡死（不是慢，是不响应）。
 *
 * 口径：**留住最新的** `MAX_EVENTS_VIEW` 条（时间线是"最近的更有用"），
 *   并在截断时把游标语义保持正确 —— 游标取"保留后的最后一条"，翻页仍可继续往后读。
 *   截断是**可见的**（`truncated` 标记），界面上会说明"更早的已裁掉"，不假装列表完整。
 */
export const MAX_EVENTS_VIEW = 1000

function capEvents(rows: GlobalEventRow[]): GlobalEventRow[] {
  if (rows.length <= MAX_EVENTS_VIEW) {
    eventsView.truncated = false
    return rows
  }
  eventsView.truncated = true
  return rows.slice(rows.length - MAX_EVENTS_VIEW)
}

function mergeEvents(a: GlobalEventRow[], b: GlobalEventRow[]): GlobalEventRow[] {
  const seen = new Set(a.map((e) => String(e.id)))
  const out = a.slice()
  for (const e of b) if (!seen.has(String(e.id))) { seen.add(String(e.id)); out.push(e) }
  out.sort((x, y) => (Number(x.at) - Number(y.at)) || (String(x.id) < String(y.id) ? -1 : 1))
  return out
}

/** 下一批（时间上更晚的）：`since` 用元组游标，同毫秒也不漏。 */
export async function loadMoreEvents(): Promise<void> {
  if (eventsView.loadingMore || !eventsView.cursor) return
  eventsView.loadingMore = true
  try { await loadEvents(false) } finally { eventsView.loadingMore = false }
}

/**
 * kind 统计（`events:stats` → `statsByKind`）。**只用来填过滤下拉**：
 * 没接/取不到就退回静态白名单，并在界面上说清"这份清单是静态副本"。
 */
export const eventsStats = reactive({
  phase: 'idle' as Phase,
  message: '',
  kinds: [] as { kind: string; count: number; firstAt: number; lastAt: number }[],
})

export async function loadEventStats(): Promise<void> {
  const seq = ++eventStatsSeq // 同 P2-4：统计与列表各自编号，旧回执不得盖掉新的
  eventsStats.phase = 'loading'
  eventsStats.message = ''
  const out = await readOnce<{ kinds?: { kind: string; count: number; firstAt: number; lastAt: number }[] }>(
    EVENTS_STATS_EVENT, {},
  )
  if (seq !== eventStatsSeq) return // RACE-GUARD stats：旧的 events:stats 回执 ⇒ 丢弃
  eventsStats.phase = out.phase
  eventsStats.message = out.message
  eventsStats.kinds = out.phase === 'ok' ? normRows(out.data?.kinds, normalizeEventKindStat) : [] // WEB-01
}

/** 过滤下拉的 kind 清单：服务端统计优先，否则静态白名单副本。 */
export const kindOptions = computed<string[]>(() =>
  eventsStats.kinds.length ? eventsStats.kinds.map((k) => k.kind) : EVENT_KINDS_READONLY.slice(),
)

/** 这份 kind 清单是哪来的（界面上必须写，别让人以为是实时统计）。 */
export const kindSourceNote = computed(() =>
  eventsStats.kinds.length
    ? `来自服务端 events:stats（${eventsStats.kinds.length} 种）`
    : '静态副本（global_store.EVENT_KINDS）：events:stats 未接或没取到',
)

/**
 * 事件 → 可显示文本：**先剔掉 token/hash 这类字段**再序列化。
 * 服务端本来就只写"标识"，这里是第二道闸（防将来有人往 payload 里塞凭据后直接铺到屏幕上）。
 */
/**
 * ★ WEB-13（低）：**去掉结尾锚 `$`**。
 *
 * 缺陷原貌：`/(token|secret|…)$/i` 只匹配"键名以这些词**结尾**"的字段。
 *   于是 `tokenSha256`、`signatureB64`、`hashPrefix`、`privateKeyPem`、`sigValue` 这类
 *   **前缀式/中缀式**键名全部漏过 —— 而它们恰恰是真实世界里最常见的写法。
 *   这是"第二道闸"，漏了就等于没有。
 *
 * 现在的口径（与报告建议一致）：**包含即脱敏**。宁可多藏一个无害字段，
 *   也不要漏一个凭据；第一道闸（服务端只写标识）仍然在。
 */
const SECRET_KEY_RE = /(token|secret|passwd|password|hash|sha256|pubkey|publickey|privatekey|private|signature|sig|cookie|api[_-]?key|credential)/i

export function redactPayload(payload: any): any {
  if (payload == null) return payload
  if (Array.isArray(payload)) return payload.map(redactPayload)
  if (typeof payload !== 'object') return payload
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(payload)) {
    out[k] = SECRET_KEY_RE.test(k) ? '（已隐藏）' : redactPayload(v)
  }
  return out
}

export function payloadText(payload: any): string {
  try {
    const s = JSON.stringify(redactPayload(payload))
    if (!s) return ''
    return s.length > 300 ? s.slice(0, 300) + '…（已截断）' : s
  } catch {
    return '（payload 无法序列化）'
  }
}

// ── 联邦 ──────────────────────────────────────────────────────────────────

export const federationView = reactive({
  phase: 'idle' as Phase,
  message: '',
  grants: [] as VisitGrantRow[],
  knownPeers: [] as KnownPeerRow[],
  allowedPeers: [] as AllowedPeerRow[],
  /** null = 服务端没回这个字段（旧版本）；false = 接线未完成（**现在不会有人被判访客**）。 */
  visitorWired: null as boolean | null,
})

let federationSeq = 0

export async function loadFederation(): Promise<void> {
  const seq = ++federationSeq
  federationView.phase = 'loading'
  federationView.message = ''
  const out = await readOnce<FederationStatusResult>('federation-status', {})
  if (seq !== federationSeq) return // RACE-GUARD fed：旧联邦回执 ⇒ 丢弃
  federationView.phase = out.phase
  federationView.message = out.message
  if (out.phase !== 'ok') {
    federationView.grants = []
    federationView.knownPeers = []
    federationView.allowedPeers = []
    federationView.visitorWired = null
    return
  }
  const d = out.data!
  // WEB-01：联邦三张表同样逐行 normalize（凭证一行脏掉就会让整页 FederationPanel 消失）
  federationView.grants = normRows(d.grants, normalizeVisitGrantRow)
  federationView.knownPeers = normRows(d.knownPeers, normalizeKnownPeerRow)
  federationView.allowedPeers = normRows(d.allowedPeers, normalizeAllowedPeerRow)
  federationView.visitorWired = typeof d.visitorWired === 'boolean' ? d.visitorWired : null
}

/** 凭证状态（客户端算，只用于显示）：已作废 > 已用尽 > 已过期 > 待用。 */
export function grantState(g: VisitGrantRow, now = Date.now()): { label: string; tone: string } {
  if (g.revokedAt) return { label: '已作废', tone: 'bad' }
  const max = Number(g.maxUses ?? 1)
  const used = Number(g.usedCount ?? 0)
  if (Number.isFinite(max) && used >= max) return { label: '已用尽', tone: 'plain' }
  const exp = Number(g.expiresAt ?? 0)
  if (Number.isFinite(exp) && exp > 0 && exp <= now) return { label: '已过期', tone: 'plain' }
  return { label: '待用', tone: 'ok' }
}

// ── 时钟：预占到期的倒计时要自己走，不能等人按刷新 ────────────────────────

/**
 * ★ PERF-12：这里**不再自建 interval**。原来本文件、`agents.ts`、`IdentityPanel.vue`
 *   各有一个 1 Hz 定时器 ⇒ 同一秒里三次互不相关的响应式变更 = 三批重渲染。
 *   现在全站共用 `./clock` 的那一个（值相同、时刻相同 ⇒ Vue 合并成一次 flush）。
 *   保留 `clock` / `ensureClock` 的导出名，是为了不动已有 import（ZeroView/面板都在用）。
 */
export { clock, ensureClock } from './clock'
