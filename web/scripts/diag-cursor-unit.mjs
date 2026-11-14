#!/usr/bin/env node
/**
 * R8 P2-11 离线回归 —— "诊断页切换机器人后丢失历史视图 / 重启补拉判断永不生效"。
 *
 * 缺陷原貌（web/src/stores/diag.ts）：
 *   ① `resetForAgent()` 只清空 `diag.events`，**不清游标** `cursors`。
 *      于是 A（已收到 seq=2）→ B → 回到 A 时：视图被清空、游标还是 2，
 *      补拉请求带 `since=2`，服务端（只返回 seq>since）回空 ⇒ A 的历史再也回不来。
 *   ② 重启识别写成 `incoming.some(e => e.seq < since)` ——
 *      服务端只返回 `seq > since` 的事件，这个条件**永远为假**，是死分支。
 *      同名进程重启后 seq 从 1 重新数，而游标还停在旧进程的大值 ⇒ 新进程事件一条都拉不到。
 *
 * 修复口径：
 *   · 清空视图时**同步重置游标**（`resetForAgent` 里 `cursors.set(name, 0)`），
 *     切回 A 时以 `since=0` 重拉整段环形缓冲；
 *   · 重启识别改用服务端**真实存在**的信号 `stats.seq`（trace_bus 的 lastSeq）：
 *     "游标 > 服务端已产生的最大 seq" 只可能是换了进程 ⇒ 游标作废并**立刻以 since=0 重拉一次**
 *     （补拉是真会发的，不再有死分支）。
 *
 * ★ 这份断言怎么"变红"（两个变异体）：
 *   ② mutant-no-cursor-reset（删掉游标重置）：A→B→A 的两条断言必须红；
 *   ③ mutant-old-restart（把重启判定删掉 = 回到那个死分支）：重启补拉的两条断言必须红，
 *      而 A→B→A 的断言必须仍绿（逐条有效）。
 *
 * ★ 怎么做到"跑真实代码"：用 esbuild 把 `src/stores/diag.ts` 打包成 ESM，
 *   把 `../api/socket` 换成可控回执的假 socket、把 `./agents` 换成可控当前 bot 的假 store。
 *   断言的是真实模块导出的函数，不是复制品。
 *
 * 用法：node web/scripts/diag-cursor-unit.mjs
 */
import { loadVariant, createReporter } from './lib/source-variant.mjs'

const ENTRY = 'src/stores/diag.ts'

/**
 * 假 socket：`emit(event, ...args, cb)` 把这次请求记到 globalThis，
 * 由测试决定何时、用什么内容回执（因此可以精确复现乱序与重启）。
 */
const SOCKET_STUB = `
const T = (globalThis.__DIAG_TEST__ ||= { calls: [] })
export const socket = {
  connected: true,
  handlers: {},
  on(evt, fn) { (this.handlers[evt] ||= []).push(fn) },
  off() {},
  emit(event, ...args) {
    const cb = args.pop()
    T.calls.push({ event, args, cb })
  },
  __fire(evt, ...a) { for (const fn of (this.handlers[evt] || [])) fn(...a) },
}
`

/** 假 agents store：`__setBot` 改变当前 bot（diag 的 watch 会跟着重拉）。 */
const AGENTS_STUB = `
import { reactive, computed } from 'vue'
const T = (globalThis.__DIAG_TEST__ ||= { calls: [] })
T.store = reactive({ current: '', everConnected: true })
export const store = T.store
export const currentAgent = computed(() => (T.store.current ? { name: T.store.current } : null))
`

const STUBS = {
  '^\\.\\./api/socket$': SOCKET_STUB,
  '^\\./agents$': AGENTS_STUB,
}

const T = () => (globalThis.__DIAG_TEST__ ||= { calls: [] })
const tick = () => new Promise((r) => setTimeout(r, 0))
const lastCall = () => T().calls[T().calls.length - 1]
const ev = (seq) => ({ seq, ts: 1_700_000_000_000 + seq, type: `t${seq}` })
/** 服务端口径：只返回 seq > since 的事件（与 trace_bus.since 一致）。 */
const serverReply = (all, since) => ({ ok: true, events: all.filter((e) => e.seq > since), stats: { seq: all[all.length - 1]?.seq ?? 0 } })
const seqs = (rows) => rows.map((e) => e.seq).join(',') || '(空)'

function reset() {
  T().calls.length = 0
  if (T().store) T().store.current = ''
}
function setBot(name) { T().store.current = name }

async function run(mod, tag, check) {
  reset()
  mod.initDiag()
  await tick()

  // ── A. A→B→A：切回来必须重新拿到 A 的历史 ──
  {
    T().calls.length = 0
    const A_ALL = [ev(1), ev(2), ev(3)]
    setBot('A'); await tick()
    const c1 = lastCall()
    check(tag, '切到 A ⇒ 以 since=0 全量拉一次', c1 && c1.event === 'get-events' && c1.args[0] === 'A' && c1.args[1] === 0,
      `→ ${c1?.args?.[0]}/${c1?.args?.[1]}`)
    c1.cb(serverReply(A_ALL, 0)); await tick()
    check(tag, 'A 的历史已装载（3 条）', mod.diag.events.length === 3, `→ ${seqs(mod.diag.events)}`)

    setBot('B'); await tick()
    const c2 = lastCall()
    check(tag, '切到 B ⇒ since 从 0 开始（不借 A 的游标）', c2.args[1] === 0, `→ ${c2.args[1]}`)
    c2.cb(serverReply([ev(1)], 0)); await tick()
    check(tag, 'B 的视图只有 B 的事件', seqs(mod.diag.events) === '1', `→ ${seqs(mod.diag.events)}`)

    setBot('A'); await tick()
    const c3 = lastCall()
    // ★ 核心断言：切回 A 时**不许**用 A 的旧游标（3）去问
    check(tag, 'A→B→A ⇒ 切回 A 时 since=0（不是 A 的旧游标 3）', c3.args[1] === 0, `→ since=${c3.args[1]}`)
    c3.cb(serverReply(A_ALL, c3.args[1])); await tick()
    check(tag, 'A→B→A ⇒ 重新拿到 A 的历史（3 条，不是空视图）',
      mod.diag.events.length === 3 && seqs(mod.diag.events) === '1,2,3', `→ ${seqs(mod.diag.events)}`)
  }

  // ── B. 进程重启：游标超出服务端 stats.seq ⇒ 必须真的补拉一次 ──
  {
    T().calls.length = 0
    // 建立 A 的游标 = 5（旧进程）
    setBot('B'); await tick()             // 先切走，逼出一次干净的装载
    lastCall().cb(serverReply([], 0)); await tick()
    setBot('A'); await tick()
    const load = lastCall()
    load.cb(serverReply([ev(1), ev(2), ev(3), ev(4), ev(5)], 0)); await tick()
    check(tag, '重启前：A 的游标已到 5', mod.diag.events.length === 5, `→ ${seqs(mod.diag.events)}`)

    // 同名进程重启：服务端 seq 从 1 重数，只剩 [1,2]
    T().calls.length = 0
    const NEW_PROC = [ev(1), ev(2)]
    const inflight = mod.pullEvents()
    await tick()
    const first = lastCall()
    check(tag, '重启后第一次补拉带的是旧游标 5', first.args[1] === 5, `→ since=${first.args[1]}`)
    first.cb(serverReply(NEW_PROC, first.args[1]))   // 服务端只返回 seq>5 ⇒ 空
    await tick()
    const second = lastCall()
    check(tag, '游标(5) > stats.seq(2) ⇒ 判定重启并**再发一次** since=0 的补拉（不是死分支）',
      second !== first && second.args[1] === 0, `→ 第二次 since=${second?.args?.[1]}`)
    second.cb(serverReply(NEW_PROC, 0))
    await inflight
    check(tag, '重启补拉后视图是新进程的事件（1,2），不混旧进程的 3,4,5',
      seqs(mod.diag.events) === '1,2', `→ ${seqs(mod.diag.events)}`)
  }

  // ── C. 迟到的补拉回执：切走之后回来，不许写进新视图 ──
  {
    T().calls.length = 0
    // 保证发生一次真实的 bot 切换（watch 只在名字变化时触发）
    setBot('C'); await tick()
    lastCall().cb(serverReply([], 0)); await tick()
    setBot('A'); await tick()
    const lateA = lastCall()          // 先不回
    setBot('B'); await tick()
    const curB = lastCall()
    curB.cb(serverReply([ev(7), ev(8)], 0)); await tick()
    check(tag, '切到 B 后视图是 B 的事件', seqs(mod.diag.events) === '7,8', `→ ${seqs(mod.diag.events)}`)
    lateA.cb(serverReply([ev(1), ev(2)], 0)); await tick()
    check(tag, 'A 的迟到回执不写进 B 的视图', seqs(mod.diag.events) === '7,8', `→ ${seqs(mod.diag.events)}`)
  }

  // ── D. clear-events 确认成功 ⇒ 视图与游标一起归零 ──
  {
    T().calls.length = 0
    setBot('A'); await tick()
    lastCall().cb(serverReply([ev(1), ev(2)], 0)); await tick()
    const clearing = mod.clearEvents()
    await tick()
    lastCall().cb({ ok: true })
    await clearing
    check(tag, 'clear-events 成功 ⇒ 视图清空', mod.diag.events.length === 0, `→ ${seqs(mod.diag.events)}`)
    T().calls.length = 0
    const refill = mod.pullEvents()
    await tick()
    const c = lastCall()
    check(tag, '清空后补拉以 since=0 重来（游标也归零了）', c.args[1] === 0, `→ since=${c.args[1]}`)
    c.cb(serverReply([ev(1), ev(2)], 0))
    await refill
    check(tag, '清空后历史可以重新装载', seqs(mod.diag.events) === '1,2', `→ ${seqs(mod.diag.events)}`)
  }
}

// ══════════════════════════════════════════════════════════════
const rep = createReporter()
rep.setStrict(['real'])

const real = await loadVariant({ entry: ENTRY, tag: 'real', stubs: STUBS })
await run(real, 'real', rep.check)
rep.requireAll('real')

// 变异体 ②：清空视图时不重置游标（回到缺陷 ①）
const mutCursor = await loadVariant({
  entry: ENTRY, tag: 'mutant-no-cursor-reset', stubs: STUBS, stripLabels: ['R8-P2-11-CURSOR'],
})
await run(mutCursor, 'mutant-no-cursor-reset', rep.check)
rep.requireRed('mutant-no-cursor-reset', [
  'A→B→A ⇒ 切回 A 时 since=0（不是 A 的旧游标 3）',
  'A→B→A ⇒ 重新拿到 A 的历史（3 条，不是空视图）',
])
rep.requireGreen('mutant-no-cursor-reset', [
  'A 的迟到回执不写进 B 的视图',
])

// 变异体 ③：删掉重启判定（= 回到那个永不触发的分支）
const mutRestart = await loadVariant({
  entry: ENTRY, tag: 'mutant-old-restart', stubs: STUBS, stripLabels: ['R8-P2-11-RESTART'],
})
await run(mutRestart, 'mutant-old-restart', rep.check)
rep.requireRed('mutant-old-restart', [
  '游标(5) > stats.seq(2) ⇒ 判定重启并**再发一次** since=0 的补拉（不是死分支）',
  '重启补拉后视图是新进程的事件（1,2），不混旧进程的 3,4,5',
])
rep.requireGreen('mutant-old-restart', [
  'A→B→A ⇒ 切回 A 时 since=0（不是 A 的旧游标 3）',
])

rep.done('P2-11 诊断游标/重启补拉单测')
