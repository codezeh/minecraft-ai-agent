/**
 * `web/src/api/types.ts` —— **薄扩展层**（P0-web），不是契约。
 *
 * 契约只有一份：`mindcraft/src/api/*.js` 里的 zod schema（运行时**真**在校验）。
 * 类型是它的投影，由 `mindcraft/tools/gen_api_types.mjs` 生成到 `./types.gen.ts`（勿手改）。
 * 因此本文件只剩两类东西：
 *   ① 把**生成类型转出去** —— 下游继续 `from '../api/types'`，不必知道生成物叫什么；
 *   ② 生成器**表达不了**的少量扩展 —— 每一处都写清了「为什么不是生成的」。
 *
 * ★ 纪律（WEB-01 的病根）：不许在这里补一个"跟服务端长得一样"的 interface。
 *   手抄类型永远不报错 —— 服务端多给/少给一个字段，只有到运行时才炸，那正是这条链要根治的东西。
 *   门禁：`cd mindcraft && node tools/gen_api_types.mjs --check`（漂移 ⇒ exit 1）。
 */

// ① 生成类型：单一真源，整份转出。
//    用 `export type *` 而不是逐个列名字：以后 schema 加一条 → 重新生成即可，
//    不该再回来维护这个文件（手写清单就是下一份"手抄同步"债）。
export type * from './types.gen'

// ─────────────────────────────────────────────────────────────────────────────
// ② 扩展 A：契约缺口 —— 服务端**有**这个形状，但还没登记进 `SCHEMAS`，生成器看不到。
//    这一段是**待补契约的债**（不是前端自己编的字段）；登记之后整段删除。
//    契约缺口登记见 `docs/arch/p0-contract.md` §6.3。
// ─────────────────────────────────────────────────────────────────────────────

/** `agents-status` 的条目。**为什么不是生成的**：该事件尚未登记进 `src/api/index.js` 的 `EVENT_SCHEMAS`（§6.3-2）。 */
export interface AgentInfo {
  name: string
  in_game: boolean
  viewerPort?: number
  socket_connected: boolean
}

/* 存档只读视图（t3）。来源：`board_server.js`（team:list / team:chest-list / inventory:snapshot /
 * inventory:ledger）、`board_store.js`（teamRowToObj）、`board_inventory.js`（reservation/ledger 行）、
 * `mindserver.js`（federation-status）。
 * **为什么这一组都不是生成的**：`board.js` 的 schema 还没进 `SCHEMAS`（§6.3-4）。★ 这些事件只有字段投影，
 * 没有 token/hash（服务端已白名单拷贝，见 wiring-control.md §8）。 */

/** 队伍成员（`listTeams` 的 members[]；avatar_id 是 bot 名）。为什么不是生成的：同上（board 域未登记）。 */
export interface TeamMemberRow { avatar_id: string; role: string; joined_at: number }

/** 一支队伍（`teamRowToObj` + members + chests 计数）。为什么不是生成的：board 域未登记。 */
export interface TeamRow {
  id: string
  world_id: string
  name: string
  created_by: string
  created_at: number
  members: TeamMemberRow[]
  /** 共享仓**登记数量**（坐标要另走 team:chest-list）。 */
  chests: number
}

/** 共享仓坐标（team:chest-list 的 chests[]）。为什么不是生成的：board 域未登记。 */
export interface TeamChestRow { x: number; y: number; z: number; added_by: string | null; added_at: number }

/** 库存快照的物品行（known - reserved = available，服务端算好的）。为什么不是生成的：board 域未登记。 */
export interface StockItemRow { item: string; known: number; reserved: number; available: number }

/** 容器缓存行（dirty=true 表示"取用结果不确定，别拿它当账"）。为什么不是生成的：board 域未登记。 */
export interface StockContainerRow {
  x: number
  y: number
  z: number
  items: Record<string, number>
  updated_at: number
  dirty: boolean
}

/** 预占券（status: held / consumed / released / void）。为什么不是生成的：board 域未登记。 */
export interface ReservationRow {
  id: string
  world_id: string
  item: string
  qty: number
  holder: string
  created_at: number
  expires_at: number
  status: string
  consumed_qty: number | null
  closed_at: number | null
}

/** 账本行（reason: take / release / reconcile；reconcile 的 delta 就是**对账差异**）。为什么不是生成的：board 域未登记。 */
export interface LedgerRow {
  id: string
  world_id: string
  item: string
  delta: number
  holder: string | null
  reason: string
  at: number
}

/** 联邦访问凭证（federation-status.grants[]）。为什么不是生成的：federation-status 未登记进 SCHEMAS。 */
export interface VisitGrantRow {
  grantId: string
  hostId?: string
  guestId?: string
  issuedAt?: number
  expiresAt?: number
  maxUses?: number
  usedCount?: number
  usedAt?: number | null
  revokedAt?: number | null
  note?: string | null
}

/** 已知对端（**没有公钥**，只有 id/地址/首末见面/名片序号）。为什么不是生成的：federation-status 未登记。 */
export interface KnownPeerRow {
  peerId: string
  lastAddr: string | null
  firstSeen: number
  lastSeen: number
  cardSeq: number
}

/** 白名单对端（只 peerId/addedAt/note）。为什么不是生成的：federation-status 未登记。 */
export interface AllowedPeerRow { peerId: string; addedAt: number; note: string | null }

/** `federation-status` 的回执。为什么不是生成的：该事件未登记进 SCHEMAS。 */
export interface FederationStatusResult {
  ok: boolean
  reason?: string
  grants?: VisitGrantRow[]
  knownPeers?: KnownPeerRow[]
  allowedPeers?: AllowedPeerRow[]
  /** **诚实的现状**：凭证接线完成前恒 false ⇒ 没有人会被判成访客。 */
  visitorWired?: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// ③ 扩展 B：**前端自己的字段** —— 生成器永远不会产出它（服务端不发）。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `_global` events 的只读行（`global_store.rowToEvent` 的形状 + 一个客户端派生字段）。
 *
 * **为什么不是生成的**：`events:since` 服务端还没有接（见 docs/audit-r6/fixes4/wiring-web.md §5），
 * 面板按约定形状先实现；接上那天整段换成生成类型 —— 除了下面那个 `payloadText`（客户端才有）。
 */
export interface GlobalEventRow {
  id: string
  worldId: string | null
  avatarId: string | null
  kind: string
  /** 为什么是 `unknown` 而不是 `any`：服务端只保证"是个值"，形状由各自 kind 决定；
   *  取用方必须先收窄（`payloadText()` 是唯一入口，它还会过 `redactPayload`）。 */
  payload: unknown
  at: number
  /**
   * ★ WEB-07：`payloadText(payload)` 的**客户端预计算**结果，**不是服务端字段**
   *   （所以在生成类型里永远不会有它 —— 这属于"扩展 B"而不是"缺口"）。
   *   原来模板每行每帧算两遍（`title` 与文本各一次），几千行时是纯浪费；
   *   现在在 `normalizeGlobalEventRow` 里算一次并挂在这里（仍先过 `redactPayload`）。
   */
  payloadText?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// ④ 扩展 C：UI 专用常量 —— 不是契约，生成器只 emit 类型，不会 emit 值。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 方块类型码 → 中文名/颜色（码值来自 `terrain3d.js:27` 的 `T` 表，名字/配色是**前端的**）。
 * 为什么不是生成的：这是渲染展示表，服务端不定义"该显示成什么颜色"；码值本身已在 `TerrainSuccess.types` 里。
 */
export const TYPE_META: Record<number, { name: string; color: string }> = {
  0: { name: '实心', color: '#5c8a4a' },
  1: { name: '水面', color: '#2f6dd0' },
  2: { name: '岩浆', color: '#e0483a' },
  3: { name: '建筑', color: '#c98b3e' },
  4: { name: '树叶', color: '#3fa34d' },
  5: { name: '可攀爬', color: '#d8b23c' },
  6: { name: '水下地面', color: '#2a8f8f' },
}
