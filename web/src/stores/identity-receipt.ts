/**
 * 「迟到的身份回执」守卫（R8 P2-9）。
 *
 * ★ 缺陷原貌：`IdentityPanel.vue` 的身份状态回执（`identity-status`）与绑定码回执
 *   （`identity-issue-code`）都是「发请求 → await → 无条件写回可见状态」。
 *   A 的请求还没回来时切到 B：B 先回、A 后回 ⇒ 当前 bot 是 B，列表/绑定码却显示 owner-A。
 *   （同一个坑在 #61 的解绑路径上修过 —— 那里只校验了 bot 名，没有序号；
 *     同一 bot 连点两下"生成绑定码"时，先发后到的旧码仍会覆盖新码。）
 *
 * ★ 为什么"bot 名 + 序号"两样都要查：
 *   · 只查 bot 名：A→B→A 快速来回切时，第一轮的 A 回执会被当成第三轮 A 的回执接受
 *     （视图已经被 reset 过，回执里的数据却是旧的）。
 *   · 只查序号：其它 bot 的请求也会把序号推高，普通切换后当前 bot 的回执会被误杀。
 *   序号是**全局单调递增**的（不是每个 bot 各自一份），"最新一次请求"因此只有一条，
 *   这正是我们要的语义：任何时刻只有最后发出的那次请求有资格写屏幕。
 *
 * ★ 为什么抽出纯模块：这段判定决定了"哪些迟到数据能进可见状态"，
 *   是可以在 Node 里用假回执精确复现乱序的（见 web/scripts/identity-receipt-unit.mjs）。
 *   留在 .vue 里就只能靠人肉点页面撞时序。
 */

/** 一次请求的凭据：为哪个 bot 发的、是第几号请求。 */
export interface Receipt {
  bot: string
  seq: number
}

export interface ReceiptGuard {
  /** 发请求前调用：领一张凭据（序号自增）。 */
  issue(bot: string): Receipt
  /** 回执是否可以写回可见状态：bot 是当前 bot **且** 序号是最新一次。 */
  isFresh(receipt: Receipt | null | undefined): boolean
  /** 切换 bot 时调用：作废所有在途请求（它们的回执一律丢弃）。 */
  invalidate(): void
  /** 当前有效的序号（0 = 已被作废/还没发过）。测试与诊断用。 */
  latestSeq(): number
}

/**
 * 创建一个守卫。
 *
 * @param currentBot 每次判定时**当场读取**当前 bot（不要把名字缓存进来：
 *                   调用方切换 bot 后，缓存值会让判定永远通过）。
 */
export function createReceiptGuard(currentBot: () => string): ReceiptGuard {
  let seq = 0
  let latest = 0
  return {
    issue(bot: string): Receipt {
      latest = ++seq
      return { bot, seq: latest }
    },
    isFresh(receipt: Receipt | null | undefined): boolean {
      if (!receipt) return false
      // invalidate() 之后 latest === 0，任何在途回执都不再匹配（含"同 bot 还没切走"的情况）
      if (latest === 0) return false
      // R8-P2-9-GUARD-BEGIN
      return receipt.seq === latest && receipt.bot === currentBot()
      // R8-P2-9-GUARD-END
    },
    invalidate(): void {
      latest = 0
    },
    latestSeq(): number {
      return latest
    },
  }
}

/**
 * 只有回执仍然有效时才写入可见状态。
 *
 * 把"判定 + 写"合并成一个函数，是为了让调用点**没有机会**漏判：
 * 回执写屏幕必须经过这里，写函数（write）只有在 isFresh 为真时才会被调用。
 *
 * @returns 是否真的写入了（false = 这次回执被丢弃，调用方不许再动任何可见状态）
 */
export function applyIfFresh<T>(
  guard: ReceiptGuard,
  receipt: Receipt | null | undefined,
  value: T,
  write: (value: T) => void,
): boolean {
  if (!guard.isFresh(receipt)) return false
  write(value)
  return true
}
