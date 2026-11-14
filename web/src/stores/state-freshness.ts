/**
 * 「状态新鲜度」判定（R8 P2-10）。
 *
 * ★ 缺陷原貌：mindserver 的 1 Hz 轮询在单只 bot 采样超时后会**沿用上一次的
 *   `last_state`**（这是对的：总比让面板渲染 {error} 好），但前端 `agents.ts`
 *   每收到一包 `state-update` 就把 `statesAt` 重置成"现在"。
 *   于是**同一份缓存状态被回放 100 秒**，`stateAgeMs` 仍然是 0、`dataStale` 仍是 false ⇒
 *   用户完全分不清"这是实时状态"还是"失联前的旧快照"。
 *
 * ★ 修法（前后端各一半）：
 *   · 后端（mindserver.js）：每只 bot 的状态对象里附带 `sampledAt`（**最后一次成功采样**
 *     的毫秒时间戳）与 `sampleStale`（这一包是不是缓存回放）；
 *   · 前端：数据年龄按 `sampledAt` 算，而不是按"收包时刻"算。
 *
 * ★ 旧后端兼容（没有 `sampledAt` 时怎么办）：
 *   服务端可能还是旧版本。此时**无法**从包内容判断这帧是不是缓存回放，
 *   所以退回到原来的"收包时刻"口径（否则老后端上所有状态会永远显示过期，比缺陷更糟）。
 *   但**绝不能假装新鲜**：`freshnessSupported` 会被置为 false，界面据此明说
 *   "服务端未上报采样时间，无法判定是否卡住"（StatusCard 的提示行）。
 *   也就是说：能测就精确测（新后端），测不了就明说测不了（旧后端），两种都不撒谎。
 *
 * 为什么抽成纯模块：这段是"我到底该信这帧数据多新"的唯一判定点，
 * 可以在 Node 里重复回放同一份缓存状态、推进时钟来断言年龄随真实时间增长
 * （见 web/scripts/state-freshness-unit.mjs）。
 */

/** 状态超过这个年龄一律视为过期，界面不再显示为"健康/在线"。 */
export const STALE_AFTER_MS = 5000

/** 新鲜度判定需要的那几个字段（`store` 的一个子集，便于离线测试）。 */
export interface FreshnessCarrier {
  /** 每只 bot 最后一次**成功采样**时间（ms）。 */
  statesSampledAt: Record<string, number>
  /** 服务端标记"这一包是缓存回放"。 */
  statesSampleStale: Record<string, boolean>
  /** 最后一帧到达时刻（旧口径；旧后端只能用这个）。 */
  statesAt: number
  /** 服务端是否上报过采样时间：true=能精确判定，false=只能退回旧口径，null=还不知道。 */
  freshnessSupported: boolean | null
}

/** bot 的一帧状态里由后端附带的新鲜度字段（旧后端没有）。 */
interface SampledState {
  sampledAt?: unknown
  sampleStale?: unknown
}

function readSampledAt(st: unknown): number {
  if (!st || typeof st !== 'object') return 0
  const v = (st as SampledState).sampledAt
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0
  return v
}

/**
 * 收包时更新每只 bot 的采样时间。
 *
 * 为什么"粘性"支持标记（一旦见过真字段就保持 true）：某一轮里可能没有 bot 在游戏里、
 * 或者新版前端连的是混跑的两份 mindserver；只有"从没见过"才该说"服务端不支持"。
 */
export function ingestStatePacket(
  carrier: FreshnessCarrier,
  states: Record<string, unknown> | null | undefined,
  receivedAt: number,
): void {
  if (!states || typeof states !== 'object') { carrier.statesAt = receivedAt; return }
  let sawField = false
  for (const [name, st] of Object.entries(states)) {
    const at = readSampledAt(st)
    const staled = !!st && typeof st === 'object' && (st as SampledState).sampleStale === true
    if (at > 0) {
      carrier.statesSampledAt[name] = at
      carrier.statesSampleStale[name] = staled
      sawField = true
    } else {
      // 这一只没带字段（旧服务端/该 bot 还没成功采样过一帧）：不能沿用上一只的值
      delete carrier.statesSampledAt[name]
      carrier.statesSampleStale[name] = staled
    }
  }
  if (sawField) carrier.freshnessSupported = true
  else if (carrier.freshnessSupported === null) carrier.freshnessSupported = false
  carrier.statesAt = receivedAt
}

/**
 * 这只 bot 的状态多旧了（毫秒；不知道来源时返回 Infinity）。
 *
 * 新后端：`now - sampledAt`。**关键点**：同一份缓存状态被回放 N 次，
 * `sampledAt` 不变、`now` 前进 ⇒ 年龄随真实时间增长（缺陷正是这里恒为 0）。
 * 旧后端：退回 `now - statesAt`（收包时刻），并由 freshnessSupported=false 在界面说明局限。
 */
export function stateAgeMsOf(carrier: FreshnessCarrier, bot: string, now: number): number {
  if (!bot) return Infinity
  const sampled = carrier.statesSampledAt[bot]
  // R8-P2-10-AGE-BEGIN
  if (typeof sampled === 'number' && Number.isFinite(sampled) && sampled > 0) {
    return Math.max(0, now - sampled)
  }
  // R8-P2-10-AGE-END
  if (!carrier.statesAt) return Infinity
  return Math.max(0, now - carrier.statesAt)
}

/**
 * 这只 bot 的状态是否该判"过期"。
 *
 * 两种信号任一成立即为过期：
 *   1. 后端明确标了 `sampleStale`（这一包是缓存回放）—— 即时判定，不用等 5 秒；
 *   2. 数据年龄超过阈值。
 */
export function stateStaleOf(
  carrier: FreshnessCarrier,
  bot: string,
  now: number,
  staleAfterMs: number = STALE_AFTER_MS,
): boolean {
  if (!bot) return true
  // R8-P2-10-STALEFLAG-BEGIN
  if (carrier.statesSampleStale[bot] === true) return true
  // R8-P2-10-STALEFLAG-END
  return stateAgeMsOf(carrier, bot, now) > staleAfterMs
}

/** 该不该在界面上说"新鲜度无法判定"（= 连过旧后端，从没拿到过 sampledAt）。 */
export function freshnessUnknown(carrier: FreshnessCarrier): boolean {
  return carrier.freshnessSupported === false
}
