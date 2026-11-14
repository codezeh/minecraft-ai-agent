#!/usr/bin/env node
/**
 * R7 第 2 项离线单测 —— "断线时不含副作用的 ack 请求不许 emit" + ack-core 的定时器/只落一次语义。
 *
 * 缺陷原貌（`web/src/views/SetupView.vue` 的 create-agent）：
 *   裸 `socket.emit('create-agent', settings, cb)` 绕过 `request()` 的 OFFLINE 拒发。
 *   socket.io 在未连接时会把事件塞进 `sendBuffer`，**重连后 `emitBuffered` 真发出去** ⇒
 *   界面早已报"超时/失败"，服务端却迟到 spawn 一个子进程（报告实测的"迟到的 spawn"）。
 *
 * 修复口径（design 冻结在 docs/audit-r7/00-修复计划.md 第 2 项）：
 *   1. `src/api/ack-core.mjs#createAckRequest` 是所有 ack 请求的唯一实现；
 *   2. `isConnected` 为假 ⇒ 立即 `OFFLINE` 拒绝，**emit 一次都不许发生**；
 *   3. 已发出无回执 ⇒ 超时后 `UNKNOWN_RESULT`（"结果未知"≠"失败"）；
 *   4. 成功/超时/emit 抛错都清定时器，且只落一次。
 *
 * 怎么做到"跑真实代码"：直接 `import '../src/api/ack-core.mjs'`（零依赖纯 JS），
 * 用可控的假 `emit` 决定何时、以什么回执 resolve；不需要 esbuild、不需要 8080、不建网络连接。
 *
 * 用法：node web/scripts/ack-offline-unit.mjs（在仓库根或 web/ 下都行）
 * 输出：PASS/FAIL 逐条，全过退出码 0，任一失败退出码 1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import { createAckRequest, AckError, ackError, ACK_TIMEOUT_MS } from '../src/api/ack-core.mjs'

const CORE_URL = pathToFileURL(path.resolve(import.meta.dirname, '../src/api/ack-core.mjs')).href

let pass = 0
let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS ${name}${detail ? ' ' + detail : ''}`) }
  else { fail++; console.log(`FAIL ${name}${detail ? ' ' + detail : ''}`) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-offline-'))

// ════════════════════════════════════════════════════════════
// A. 断线：立即 OFFLINE，且**一次 emit 都没有**（∴ 事件进不了 sendBuffer）
// ════════════════════════════════════════════════════════════
{
  let emits = 0
  let err = null
  try {
    await createAckRequest({
      isConnected: () => false,                 // 函数形式（socket.ts 真实用法：读 socket.connected）
      emit: () => { emits += 1 },
      event: 'create-agent',
      args: [{ profile: { name: 'bot-offline' } }],
      timeoutMs: 5000,
    })
  } catch (e) { err = e }
  check('A 断线时 reject.code === OFFLINE', err?.code === 'OFFLINE', `→ ${err?.code}`)
  check('A 断线时 emit 调用次数为 0（事件没进 sendBuffer）', emits === 0, `→ emits=${emits}`)
  check('A 断线时错误是 AckError 实例', err instanceof AckError)
  check('A 断线时错误带 event 字段', err?.event === 'create-agent', `→ ${err?.event}`)
  check('A 断线时文案说明"未发送"（可安全重试）',
    typeof err?.message === 'string' && err.message.includes('未发送'), `→ ${err?.message}`)

  // 布尔形式也必须被接受（供非 TS 调用方/测试直接用）
  let emits2 = 0
  let err2 = null
  try {
    await createAckRequest({ isConnected: false, emit: () => { emits2 += 1 }, event: 'x', args: [], timeoutMs: 50 })
  } catch (e) { err2 = e }
  check('A isConnected 传布尔 false 同样是 OFFLINE 且不 emit',
    err2?.code === 'OFFLINE' && emits2 === 0, `→ ${err2?.code}, emits=${emits2}`)
}

// ════════════════════════════════════════════════════════════
// B. 正常回执：resolve 拿到的就是回执值；args 原样展开，回调在最后
// ════════════════════════════════════════════════════════════
{
  const seen = []
  const payload = { profile: { name: 'bot-ok' }, allow_insecure_coding: false }
  const p = createAckRequest({
    isConnected: () => true,
    emit: (ev, ...a) => {
      seen.push({ ev, a })
      const cb = a[a.length - 1]
      setTimeout(() => cb({ success: true, name: 'bot-ok' }), 5)
    },
    event: 'create-agent',
    args: [payload],
    timeoutMs: 5000,
  })
  const res = await p
  check('B 正常回执原样 resolve', res?.success === true && res?.name === 'bot-ok', `→ ${JSON.stringify(res)}`)
  check('B emit 收到事件名与展开后的 args',
    seen.length === 1 && seen[0].ev === 'create-agent' && seen[0].a[0] === payload,
    `→ emits=${seen.length}, ev=${seen[0]?.ev}`)
  check('B emit 的最后一个参数是 ack 回调',
    seen.length === 1 && typeof seen[0].a[seen[0].a.length - 1] === 'function')
  check('B 默认超时常量仍是 15s（request() 的历史口径）', ACK_TIMEOUT_MS === 15000, `→ ${ACK_TIMEOUT_MS}`)
}

// ════════════════════════════════════════════════════════════
// C. 不回执：等到 timeoutMs 后 UNKNOWN_RESULT，且此时 emit 已发生 1 次
// ════════════════════════════════════════════════════════════
{
  let emits = 0
  let err = null
  const t0 = Date.now()
  try {
    await createAckRequest({
      isConnected: () => true,
      emit: () => { emits += 1 },              // 服务端"收到了但永远不回"
      event: 'create-agent',
      args: [{}],
      timeoutMs: 120,
    })
  } catch (e) { err = e }
  const waited = Date.now() - t0
  check('C 不回执 ⇒ reject.code === UNKNOWN_RESULT', err?.code === 'UNKNOWN_RESULT', `→ ${err?.code}`)
  check('C 真的等到了 timeoutMs（>=110ms）', waited >= 110, `→ ${waited}ms`)
  check('C 不回执时 emit 已发生 1 次（确实发出去了）', emits === 1, `→ emits=${emits}`)
  check('C 文案表达"结果未知"（不许当成确定失败）',
    typeof err?.message === 'string' && err.message.includes('结果未知'), `→ ${err?.message}`)
}

// ════════════════════════════════════════════════════════════
// D. 定时器不残留 —— 包一层 setTimeout/clearTimeout 精确记账
//    （先证明探测器"看得见"ack-core 的定时器，再证明成功/超时后都归零）
// ════════════════════════════════════════════════════════════
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
/** @type {Set<any>} 仍然活着（未被 clear、也还没触发）的定时器 */
const live = new Set()
globalThis.setTimeout = (fn, ms, ...rest) => {
  const id = realSetTimeout(() => { live.delete(id); fn(...rest) }, ms)
  live.add(id)
  return id
}
globalThis.clearTimeout = (id) => { live.delete(id); return realClearTimeout(id) }

try {
  // D1：成功路径 —— 回执在超时前到达，若不清定时器，live 会一直留下 1 个
  let cb = null
  const pOk = createAckRequest({
    isConnected: () => true,
    emit: (_ev, ...a) => { cb = a[a.length - 1] },
    event: 'create-agent',
    args: [{}],
    timeoutMs: 5000,
  })
  check('D 等待回执期间 ack-core 恰好挂了 1 个定时器（探测器灵敏）', live.size === 1, `→ live=${live.size}`)
  cb({ success: true })
  const rOk = await pOk
  check('D 回执到达后 resolve 正确', rOk?.success === true)
  check('D 成功后定时器已被清掉（不留悬挂定时器）', live.size === 0, `→ live=${live.size}`)

  // D2：超时路径 —— 定时器触发后同样不许残留
  let errT = null
  try {
    await createAckRequest({ isConnected: () => true, emit: () => {}, event: 'create-agent', timeoutMs: 60 })
  } catch (e) { errT = e }
  check('D 超时路径也把定时器清干净', live.size === 0 && errT?.code === 'UNKNOWN_RESULT', `→ live=${live.size}`)

  // ══════════════════════════════════════════════════════════
  // E. 只落一次：迟到的回执 / 重复回执都不许二次落地
  // ══════════════════════════════════════════════════════════
  let lateCb = null
  let errLate = null
  const pLate = createAckRequest({
    isConnected: () => true,
    emit: (_ev, ...a) => { lateCb = a[a.length - 1] },
    event: 'create-agent',
    args: [{}],
    timeoutMs: 60,
  })
  try { await pLate } catch (e) { errLate = e }
  let threw = false
  try { lateCb({ success: true }) } catch { threw = true }   // 超时后迟到的回执：必须被静默忽略
  check('E 超时后迟到的回执被忽略（不二次 settle、不抛错）',
    errLate?.code === 'UNKNOWN_RESULT' && threw === false, `→ ${errLate?.code}, threw=${threw}`)
  check('E 迟到回执也不会留下定时器', live.size === 0, `→ live=${live.size}`)

  let cbTwice = null
  const pTwice = createAckRequest({
    isConnected: () => true,
    emit: (_ev, ...a) => { cbTwice = a[a.length - 1] },
    event: 'create-agent',
    args: [{}],
    timeoutMs: 5000,
  })
  cbTwice({ n: 1 })
  cbTwice({ n: 2 })
  const rTwice = await pTwice
  check('E 重复回执只认第一次', rTwice?.n === 1, `→ ${JSON.stringify(rTwice)}`)
  check('E 重复回执后定时器也归零', live.size === 0, `→ live=${live.size}`)
} finally {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}

// ════════════════════════════════════════════════════════════
// F. "进程能自然退出" —— 独立子进程里做一次成功请求，ack 超时故意设成 60s：
//    若 success 后没 clearTimeout，子进程会被那个定时器吊住 ⇒ 15s 看门狗杀掉 ⇒ FAIL。
// ════════════════════════════════════════════════════════════
{
  const childFile = path.join(tmp, 'child-natural-exit.mjs')
  fs.writeFileSync(childFile, `
import { createAckRequest } from ${JSON.stringify(CORE_URL)}
const p = createAckRequest({
  isConnected: () => true,
  emit: (ev, ...a) => { setTimeout(() => a[a.length - 1]({ ok: true }), 10) },
  event: 'create-agent',
  args: [{}],
  timeoutMs: 60000,
})
const r = await p
console.log('child-resolved', r?.ok === true)
`, 'utf8')
  let out = ''
  let reason = ''
  try {
    out = execFileSync(process.execPath, [childFile], { timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    reason = e?.killed || e?.signal ? `子进程被看门狗杀掉（${e?.signal || 'timeout'}）= 定时器残留` : String(e?.message ?? e)
  }
  check('F 成功后进程能自然退出（60s 定时器没有吊住进程）',
    /child-resolved true/.test(out), `→ ${reason || out.trim()}`)
}

fs.rmSync(tmp, { recursive: true, force: true })

// 工厂函数也要能被界面识别（socket.ts 用它换成 RequestError）
{
  const e = ackError('OFFLINE', 'create-agent', '未发送')
  check('G ackError 工厂产出 code/event/message 齐全的错误',
    e.code === 'OFFLINE' && e.event === 'create-agent' && e.message === '未发送' && e instanceof AckError)
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAILURES'}: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
