#!/usr/bin/env node
/**
 * R8 P2-9 离线回归 —— "切换机器人时迟到的身份回执覆盖当前机器人的身份/绑定码"。
 *
 * 缺陷原貌（web/src/components/IdentityPanel.vue）：
 *   身份状态（`identity-status`）与绑定码（`identity-issue-code`）的回执都是
 *   「await 回来 → 无条件写可见状态」，既不校验"这是哪个 bot 的请求"，也不校验"是不是最新那次"。
 *   于是 A 的请求还没回来时切到 B：B 先回、A 后回 ⇒ 当前 bot 是 B，列表/绑定码却显示 owner-A；
 *   同一 bot 连点两下"生成绑定码"也会让先发后到的旧码覆盖新码。
 *
 * 修复口径：`web/src/stores/identity-receipt.ts` 的 `createReceiptGuard`
 *   —— 发请求时领一张凭据（bot 名 + **全局**递增序号），写回前**同时**校验两者；
 *   切换 bot 时 `invalidate()` 作废所有在途请求。`applyIfFresh` 把"判定 + 写"绑在一起，
 *   调用点没有机会漏判。
 *
 * ★ 这份断言怎么"变红"：同一套断言跑两个变体 ——
 *   ① real：必须全绿；
 *   ② mutant-bot-only（守卫只比 bot 名、不比序号 = 修复前"只按人归属"的那套做法）：
 *      "同一 bot 的旧请求不许覆盖新码" / "A→B→A 后第一轮 A 的迟到回执仍要丢弃" 必须红，
 *      而"迟到的 A 回执不会写进 B 的视图"必须仍绿（只靠 bot 名就能挡住，证明断言逐条有效）。
 *
 * 用法：node web/scripts/identity-receipt-unit.mjs
 */
import { loadVariant, createReporter, WEB_ROOT } from './lib/source-variant.mjs'
import fs from 'node:fs'
import path from 'node:path'

const ENTRY = 'src/stores/identity-receipt.ts'
const MUT_BOT_ONLY = 'mutant-bot-only'

/** 一个"可见状态"对象：所有写操作都记下来，便于断言"什么都没被写"。 */
function makeVisible() {
  return {
    owner: '',
    code: '',
    err: '',
    writes: 0,
    setOwner(v) { this.owner = v; this.writes += 1 },
    setCode(v) { this.code = v; this.writes += 1 },
    setErr(v) { this.err = v; this.writes += 1 },
  }
}

function run(makeGuard, tag, check) {
  // ── A. 乱序回执：A 在飞 → 切到 B → B 先回、A 后回 ──
  {
    const visible = makeVisible()
    let bot = 'A'
    const guard = makeGuard(() => bot)
    const ticketA = guard.issue('A')          // A 的请求发出
    bot = 'B'                                 // 用户切到 B
    guard.invalidate()                        // 切换时必须作废在途请求
    const ticketB = guard.issue('B')          // B 的请求发出

    // B 先回 ⇒ 允许写
    const wroteB = makeGuardApply(guard, ticketB, 'owner-B', (v) => visible.setOwner(v))
    check(tag, 'B 的回执先到 ⇒ 写入 B 的身份', wroteB && visible.owner === 'owner-B',
      `→ wrote=${wroteB} owner=${visible.owner}`)
    const writesAfterB = visible.writes

    // A 后到 ⇒ 一个字段都不许写
    const wroteA = makeGuardApply(guard, ticketA, 'owner-A', (v) => visible.setOwner(v))
    check(tag, 'A 的迟到回执到达 ⇒ 不写任何可见状态',
      wroteA === false && visible.owner === 'owner-B' && visible.writes === writesAfterB,
      `→ wrote=${wroteA} owner=${visible.owner} writes=${visible.writes}→${writesAfterB}`)

    // A 的迟到异常同样不许上屏
    const wroteErr = makeGuardApply(guard, ticketA, 'A 请求失败', (v) => visible.setErr(v))
    check(tag, 'A 的迟到异常 ⇒ 不写错误条',
      wroteErr === false && visible.err === '', `→ wrote=${wroteErr} err="${visible.err}"`)
  }

  // ── B. 正常时序：当前 bot 的最新一次请求照常写入 ──
  {
    const visible = makeVisible()
    const bot = 'A'
    const guard = makeGuard(() => bot)
    const t = guard.issue('A')
    const ok = makeGuardApply(guard, t, 'code-1', (v) => visible.setCode(v))
    check(tag, '正常单请求 ⇒ 回执照常写入', ok && visible.code === 'code-1', `→ code=${visible.code}`)
  }

  // ── C. 同一 bot 连点两次：旧请求后到，不许覆盖新码（这里比的是**序号**） ──
  {
    const visible = makeVisible()
    const bot = 'A'
    const guard = makeGuard(() => bot)
    const first = guard.issue('A')
    const second = guard.issue('A')
    check(tag, '同一 bot 连点两次 ⇒ 两次请求的序号不同', first.seq !== second.seq,
      `→ ${first.seq} / ${second.seq}`)
    // 第二次（新）先回
    makeGuardApply(guard, second, 'code-NEW', (v) => visible.setCode(v))
    check(tag, '新码先到 ⇒ 写 code-NEW', visible.code === 'code-NEW', `→ ${visible.code}`)
    // 第一次（旧）后回
    const wroteOld = makeGuardApply(guard, first, 'code-OLD', (v) => visible.setCode(v))
    check(tag, '同一 bot 的**旧**回执后到 ⇒ 不许覆盖新码（只比 bot 名会漏掉这一条）',
      wroteOld === false && visible.code === 'code-NEW', `→ wrote=${wroteOld} code=${visible.code}`)
  }

  // ── D. A→B→A：第一轮 A 的迟到回执，回来时"当前 bot 又变回 A"了 ──
  {
    const visible = makeVisible()
    let bot = 'A'
    const guard = makeGuard(() => bot)
    const round1A = guard.issue('A')          // 第一轮 A
    bot = 'B'; guard.invalidate()
    const round2B = guard.issue('B')          // 第二轮 B
    bot = 'A'; guard.invalidate()             // 用户切回 A（视图已重置）
    const round3A = guard.issue('A')          // 第三轮 A
    // 第三轮回执到达
    makeGuardApply(guard, round3A, 'owner-A-fresh', (v) => visible.setOwner(v))
    const writes = visible.writes
    // 第一轮 A 的迟到回执到达：bot 名同样是 A，但序号已过期
    const wroteStale = makeGuardApply(guard, round1A, 'owner-A-stale', (v) => visible.setOwner(v))
    check(tag, 'A→B→A 后第一轮 A 的迟到回执⇒ 丢弃（bot 名相同也要被序号挡住）',
      wroteStale === false && visible.owner === 'owner-A-fresh' && visible.writes === writes,
      `→ wrote=${wroteStale} owner=${visible.owner}`)
    // 第二轮的 B 回执同样不许写进 A 的视图
    const wroteB = makeGuardApply(guard, round2B, 'owner-B', (v) => visible.setOwner(v))
    check(tag, '已切回 A ⇒ B 的迟到回执不许写', wroteB === false && visible.owner === 'owner-A-fresh',
      `→ owner=${visible.owner}`)
  }

  // ── E. loading 口径：被作废的请求不许关掉新请求的 loading ──
  {
    let bot = 'A'
    const guard = makeGuard(() => bot)
    const stale = guard.issue('A')
    bot = 'B'; guard.invalidate()
    const fresh = guard.issue('B')
    check(tag, '作废后旧请求不再算"最新"（不能去清别人的 loading）', guard.isFresh(stale) === false)
    check(tag, '新请求仍算"最新"', guard.isFresh(fresh) === true)
  }

  // ── F. 空凭据（例如调用方忘了领）一律拒绝 ──
  {
    const guard = makeGuard(() => 'A')
    guard.issue('A')
    check(tag, '没有凭据的回执一律不写', guard.isFresh(null) === false && guard.isFresh(undefined) === false)
  }
}

/** 用 applyIfFresh 写一次（applyIfFresh 是模块导出，两个变体都在）。 */
let applyIfFreshRef = null
function makeGuardApply(guard, ticket, value, write) {
  return applyIfFreshRef(guard, ticket, value, write)
}

// ══════════════════════════════════════════════════════════════
// 视图层源码契约：确认两条链路真的都用了守卫（纯模块再对，页面不走也没用）
// ══════════════════════════════════════════════════════════════
function runSourceContract(check) {
  const tag = 'source'
  const raw = fs.readFileSync(path.join(WEB_ROOT, 'src/components/IdentityPanel.vue'), 'utf8')
  const code = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  check(tag, '身份状态回执走 applyIfFresh（不写回时连字段都不碰）', /applyIfFresh\(identityGuard/.test(code))
  check(tag, '绑定码回执也走 applyIfFresh（同一路径同一条口径）', /applyIfFresh\(codeGuard/.test(code))
  check(tag, '发请求前用 issue() 领凭据', /identityGuard\.issue\(/.test(code) && /codeGuard\.issue\(/.test(code))
  check(tag, '切换 bot 时 invalidate 作废在途请求',
    /watch\(agentName[\s\S]{0,400}identityGuard\.invalidate\(\)/.test(code)
    && /watch\(agentName[\s\S]{0,400}codeGuard\.invalidate\(\)/.test(code))
  check(tag, '身份请求用领凭据时的 bot（不是重新读 agentName，避免切换瞬间发错人）',
    /const bot = agentName\.value/.test(code) && /identityStatus\(bot\)/.test(code))
  check(tag, '绑定码请求同样用领凭据时的 bot', /issueIdentityCode\(bot\)/.test(code))
}

// ══════════════════════════════════════════════════════════════
const rep = createReporter()
rep.setStrict(['real', 'source'])

// 真实源码
const real = await loadVariant({ entry: ENTRY, tag: 'real' })
applyIfFreshRef = real.applyIfFresh
run((cb) => real.createReceiptGuard(cb), 'real', rep.check)
runSourceContract(rep.check)
rep.requireAll('real')
rep.requireAll('source')

// 变异体：守卫只比 bot 名（= 只按"人"归属，不校验请求序号）
applyIfFreshRef = real.applyIfFresh
const mut = await loadVariant({
  entry: ENTRY,
  tag: MUT_BOT_ONLY,
  transform: (src) => {
    const from = 'return receipt.seq === latest && receipt.bot === currentBot()'
    if (!src.includes(from)) throw new Error('变异体改写失败：没找到守卫判定行')
    return src.replace(from, 'return receipt.bot === currentBot()')
  },
})
run((cb) => mut.createReceiptGuard(cb), MUT_BOT_ONLY, rep.check)
rep.requireRed(MUT_BOT_ONLY, [
  '同一 bot 的**旧**回执后到 ⇒ 不许覆盖新码（只比 bot 名会漏掉这一条）',
  'A→B→A 后第一轮 A 的迟到回执⇒ 丢弃（bot 名相同也要被序号挡住）',
])
rep.requireGreen(MUT_BOT_ONLY, [
  'A 的迟到回执到达 ⇒ 不写任何可见状态',
  'B 的回执先到 ⇒ 写入 B 的身份',
])

rep.done('P2-9 身份回执乱序单测')
