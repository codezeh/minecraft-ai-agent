#!/usr/bin/env node
/**
 * R8 P2-10 离线回归 —— "卡住的机器人状态持续显示为刚更新"。
 *
 * 缺陷原貌：
 *   · 后端（mindcraft/src/mindcraft/mindserver.js 的 1 Hz 轮询）在单只 bot 采样超时后
 *     **沿用上一次的 `last_state`**（这是对的：总比让面板渲染 {error} 好）；
 *   · 前端（web/src/stores/agents.ts）每收到一包 `state-update` 就把 `statesAt = Date.now()`
 *     ⇒ 同一份缓存状态被回放 100 秒，`stateAgeMs` 仍是 0、`dataStale` 仍是 false
 *     ⇒ 用户分不清"实时"还是"失联前的旧快照"。
 *
 * 修复口径：
 *   · 后端每只 bot 的状态对象附带 `sampledAt`（最后一次**成功采样**的毫秒时间戳）
 *     与 `sampleStale`（这一包是不是缓存回放）；
 *   · 前端（web/src/stores/state-freshness.ts）按 `sampledAt` 算数据年龄：
 *     同一份缓存回放 N 次时 `sampledAt` 不变而 `now` 前进 ⇒ 年龄随真实时间增长。
 *   · 旧后端（没有这两个字段）：退回收包时刻（兼容），但把 `freshnessSupported` 置 false，
 *     界面明说"无法判定是否卡住"—— 不假装新鲜。
 *
 * ★ 这份断言怎么"变红"（两个变异体）：
 *   ② mutant-age：`stateAgeMsOf` 不看 sampledAt（退回"收包时刻"= 修复前的口径）⇒
 *      "回放 N 次后年龄随真实时间增长" 与 "回放后 dataStale 变 true" 必须红；
 *   ③ mutant-noflag：不看 `sampleStale`（只靠 5 秒阈值）⇒
 *      "缓存回放包即使年龄很小也要立刻判 stale" 必须红，
 *      而 "实时包仍然新鲜" 必须仍绿（逐条有效）。
 *
 * 用法：node web/scripts/state-freshness-unit.mjs
 */
import { loadVariant, createReporter, WEB_ROOT, REPO_ROOT } from './lib/source-variant.mjs'
import fs from 'node:fs'
import path from 'node:path'

const ENTRY = 'src/stores/state-freshness.ts'

/** 构造一个空的"新鲜度载体"（= agents.ts 里 store 的相关字段）。 */
function makeCarrier() {
  return {
    statesSampledAt: {},
    statesSampleStale: {},
    statesAt: 0,
    freshnessSupported: null,
  }
}

/** 后端的一包状态：带 sampledAt / sampleStale。 */
function packet(bot, sampledAt, sampleStale = false, extra = {}) {
  return { [bot]: { gameplay: { health: 20 }, sampledAt, sampleStale, ...extra } }
}

function run(mod, tag, check) {
  const { ingestStatePacket, stateAgeMsOf, stateStaleOf, freshnessUnknown, STALE_AFTER_MS } = mod

  // ── A. 核心：同一份缓存状态回放 N 次，年龄必须随真实时间增长 ──
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    // 后端最后一次成功采样是 t0；此后一直采样超时，每秒回放同一帧（sampledAt 恒为 t0）
    ingestStatePacket(c, packet('bot1', t0, false), t0)
    check(tag, '第一包：年龄为 0（刚采到）', stateAgeMsOf(c, 'bot1', t0) === 0)
    let now = t0
    for (let i = 0; i < 100; i++) {
      now += 1000
      ingestStatePacket(c, packet('bot1', t0, true), now)   // 回放 100 次
    }
    check(tag, '回放同一缓存 100 秒后 ⇒ 年龄随时间增长到 100s（不再是 0）',
      stateAgeMsOf(c, 'bot1', now) === 100_000, `→ ${stateAgeMsOf(c, 'bot1', now)}ms`)
    check(tag, '回放同一缓存 100 秒后 ⇒ 判定为过期（dataStale 的依据）',
      stateStaleOf(c, 'bot1', now) === true)
    check(tag, '回放时 statesAt 仍在前进（收包确实发生了，不是丢包）',
      c.statesAt === now, `→ ${c.statesAt}`)
  }

  // ── A2. 只带 sampledAt、不带 sampleStale 的缓存回放（后端只实现了时间戳的半成品） ──
  //     这一条把"过期判定"完全压在**年龄**上：年龄算法一退回去，它立刻红。
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    ingestStatePacket(c, packet('bot1', t0, false), t0)
    let now = t0
    for (let i = 0; i < 30; i++) {
      now += 1000
      ingestStatePacket(c, packet('bot1', t0, false), now)   // 没有 stale 标记
    }
    check(tag, '只有 sampledAt 的缓存回放 30 秒后 ⇒ 仅凭年龄就判过期',
      stateStaleOf(c, 'bot1', now) === true && stateAgeMsOf(c, 'bot1', now) === 30_000,
      `→ age=${stateAgeMsOf(c, 'bot1', now)}ms`)
  }

  // ── B. 正常实时包：每包都带新的采样时间 ⇒ 始终新鲜 ──
  {
    const c = makeCarrier()
    let now = 1_700_000_000_000
    let staleEver = false
    for (let i = 0; i < 20; i++) {
      now += 1000
      ingestStatePacket(c, packet('bot1', now, false), now)
      if (stateStaleOf(c, 'bot1', now)) staleEver = true
      if (stateAgeMsOf(c, 'bot1', now) !== 0) staleEver = true
    }
    check(tag, '实时包（每秒新采样）⇒ 永远新鲜', staleEver === false)
  }

  // ── C. 后端明确标了缓存回放 ⇒ 即使年龄很小也立刻判过期 ──
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    ingestStatePacket(c, packet('bot1', t0, true), t0)
    check(tag, 'sampleStale=true 且年龄为 0 ⇒ 也判过期（不信"刚收到就是新的"）',
      stateStaleOf(c, 'bot1', t0) === true)
    check(tag, '同一帧若标成非回放 ⇒ 年龄 0 时不算过期（对照）',
      stateStaleOf((() => { const d = makeCarrier(); ingestStatePacket(d, packet('b', t0, false), t0); return d })(), 'b', t0) === false)
  }

  // ── D. 旧后端（无 sampledAt）：兼容但不假装新鲜 ──
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    ingestStatePacket(c, { bot1: { gameplay: { health: 20 } } }, t0)
    check(tag, '旧后端 ⇒ freshnessSupported=false（界面据此说"无法判定"）',
      c.freshnessSupported === false && freshnessUnknown(c) === true)
    check(tag, '旧后端 ⇒ 年龄退回"收包时刻"（兼容现状，不会全屏过期）',
      stateAgeMsOf(c, 'bot1', t0) === 0)
    // 收包时刻一直在前进 ⇒ 旧后端上确实"测不出卡住"（这正是必须明说的局限）
    ingestStatePacket(c, { bot1: { gameplay: { health: 20 } } }, t0 + 60_000)
    check(tag, '旧后端 ⇒ 仍显示年龄 0（我们如实承认测不出来，而不是假装它新鲜）',
      stateAgeMsOf(c, 'bot1', t0 + 60_000) === 0 && freshnessUnknown(c) === true)
  }

  // ── E. 混合：新老字段并存时，不带字段的那只不许借用别人的采样时间 ──
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    ingestStatePacket(c, {
      newBot: { gameplay: {}, sampledAt: t0, sampleStale: false },
      oldBot: { gameplay: {} },   // 这只没有字段（例如刚好还没成功采样过）
    }, t0)
    check(tag, '带字段的 bot 用真实采样时间', c.statesSampledAt.newBot === t0)
    check(tag, '不带字段的 bot 不会被记上别人的采样时间',
      !Object.prototype.hasOwnProperty.call(c.statesSampledAt, 'oldBot'))
    check(tag, '这一轮已经证明服务端支持该字段 ⇒ freshnessSupported=true（粘性）',
      c.freshnessSupported === true)
    // 下一轮一只 bot 都没有字段（例如都掉线了）也不许把"支持"翻回 false
    ingestStatePacket(c, { oldBot: { gameplay: {} } }, t0 + 1000)
    check(tag, '"支持"标记是粘性的：某轮没字段不会翻回 false', c.freshnessSupported === true)
  }

  // ── F. 阈值边界（= 5 秒，来自同一个常量） ──
  {
    const c = makeCarrier()
    const t0 = 1_700_000_000_000
    ingestStatePacket(c, packet('bot1', t0, false), t0)
    check(tag, `恰好等于阈值(${STALE_AFTER_MS}ms) 不算过期`, stateStaleOf(c, 'bot1', t0 + STALE_AFTER_MS) === false)
    check(tag, '超过阈值 1ms 即过期', stateStaleOf(c, 'bot1', t0 + STALE_AFTER_MS + 1) === true)
  }

  // ── G. 空载荷/无 bot：不许把状态推成"新鲜"，也不许报支持 ──
  {
    const c = makeCarrier()
    ingestStatePacket(c, {}, 1234)
    check(tag, '空载荷 ⇒ statesAt 仍更新（链路活着），但没有 bot 可判',
      c.statesAt === 1234 && stateAgeMsOf(c, '', 1234) === Infinity)
  }
}

// ══════════════════════════════════════════════════════════════
// 集成契约：前端确实用新口径、后端确实发这两个字段
// ══════════════════════════════════════════════════════════════
function runSourceContract(check) {
  const tag = 'source'
  const strip = (s) => s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*\*.*$/gm, '')
  const agents = strip(fs.readFileSync(path.join(WEB_ROOT, 'src/stores/agents.ts'), 'utf8'))
  check(tag, 'agents.ts 收包时调用 ingestStatePacket（不再只写 statesAt）',
    /ingestStatePacket\s*\(\s*store\s*,/.test(agents))
  check(tag, 'agents.ts 的 stateAgeMs 由 stateAgeMsOf 计算（不是 now - statesAt）',
    /stateAgeMsOf\s*\(/.test(agents) && !/store\.now\s*-\s*store\.statesAt/.test(agents))
  check(tag, 'agents.ts 的 dataStale 使用 stateStaleOf', /stateStaleOf\s*\(/.test(agents))
  check(tag, 'agents.ts 暴露 dataFreshnessUnknown 供界面说明局限', /dataFreshnessUnknown/.test(agents))
  check(tag, 'agents.ts 断线时清空采样时间（避免旧值混进下一轮连接）',
    /store\.statesSampledAt\s*=\s*\{\}/.test(agents))

  const card = strip(fs.readFileSync(path.join(WEB_ROOT, 'src/components/StatusCard.vue'), 'utf8'))
  check(tag, 'StatusCard 在"无法判定新鲜度"时明说（不假装新鲜）',
    /dataFreshnessUnknown/.test(card) && /未上报状态采样时间/.test(card))

  // 后端：真的附带 sampledAt / sampleStale
  const server = fs.readFileSync(
    path.join(REPO_ROOT, 'mindcraft/src/mindcraft/mindserver.js'), 'utf8')
  check(tag, '后端成功采样时附带 sampledAt 与 sampleStale:false',
    /sampledAt:\s*now\s*,\s*sampleStale:\s*false/.test(server))
  check(tag, '后端缓存回放时如实标注 sampleStale:true 与旧采样时间',
    /sampleStale:\s*true/.test(server) && /agent\.last_state_at/.test(server))
  check(tag, '后端记录"最后一次成功采样"的时间戳', /agent\.last_state_at\s*=\s*now/.test(server))
}

// ══════════════════════════════════════════════════════════════
const rep = createReporter()
rep.setStrict(['real', 'source'])

const real = await loadVariant({ entry: ENTRY, tag: 'real' })
run(real, 'real', rep.check)
runSourceContract(rep.check)
rep.requireAll('real')
rep.requireAll('source')

// 变异体 ②：年龄不算 sampledAt（退回"收包时刻" = 修复前口径）
const mutAge = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-age',
  stripLabels: ['R8-P2-10-AGE'],
})
run(mutAge, 'mutant-age', rep.check)
rep.requireRed('mutant-age', [
  '回放同一缓存 100 秒后 ⇒ 年龄随时间增长到 100s（不再是 0）',
  '只有 sampledAt 的缓存回放 30 秒后 ⇒ 仅凭年龄就判过期',
])
rep.requireGreen('mutant-age', [
  '实时包（每秒新采样）⇒ 永远新鲜',
])

// 变异体 ③：不看 sampleStale 标记
const mutFlag = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-noflag',
  stripLabels: ['R8-P2-10-STALEFLAG'],
})
run(mutFlag, 'mutant-noflag', rep.check)
rep.requireRed('mutant-noflag', [
  'sampleStale=true 且年龄为 0 ⇒ 也判过期（不信"刚收到就是新的"）',
])
rep.requireGreen('mutant-noflag', [
  '实时包（每秒新采样）⇒ 永远新鲜',
])

rep.done('P2-10 状态新鲜度单测')
