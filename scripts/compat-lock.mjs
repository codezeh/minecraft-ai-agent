#!/usr/bin/env node
/**
 * 发布组合锁（第七轮 #4）：父仓（控制台 UI）+ mindcraft 子仓（服务端）必须被**固定成一个组合**。
 *
 * 为什么需要它：
 *   `mindcraft/` 在父仓 `.gitignore:13` 里，不是 submodule —— 所以「父仓某次提交」根本不记录
 *   子仓是哪个提交。只 clone 父仓 + 随手 clone 子仓默认分支，得到的是一个**谁也没测过的组合**：
 *   UI 期望的事件、服务端注册的事件、world_id 的存储位置都可能错位，而错位只在运行期以
 *   「点了没反应 / 板被清空」的形式暴露。本文件把「哪两个提交配起来才算发布」变成一个**可判定的断言**。
 *
 * 用法：
 *   node scripts/compat-lock.mjs             # 等价于 --verify
 *   node scripts/compat-lock.mjs --verify    # 读锁，比对两仓 HEAD；不一致/脏 ⇒ exit 1
 *   node scripts/compat-lock.mjs --stamp     # 写锁（照实记录 dirty，绝不假装干净）
 *   node scripts/compat-lock.mjs --root <dir>  # 只对测试用：把 <dir> 当仓根（单测用临时双仓）
 *
 * 退出码：0 通过（或已写锁）；1 失败；2 用法错误。
 *
 * 输出风格与同目录既有门禁 `scripts/compose-gate.mjs` 一致：`PASS  …` / `FAIL  …` + `      · …`。
 *
 * ★ 关于 dirty 的判定口径（刻意的设计，见 docs/audit-r7/release-compat.md）：
 *   - `dirty=true` 只看**已跟踪文件**的改动（`git status --porcelain --untracked-files=no`）。
 *     这是「工作树 vs 提交」的准确含义，也是发布门禁真正要拦的东西：产物绑定的是工作树、
 *     别人无法复现同一份字节。
 *   - **未跟踪文件**单独记在 `untracked` 里（数量 + 抽样），stamp/verify 都会在 stderr 提醒。
 *     它们不会被任何提交包含，所以「锁指向的提交」里确实没有它们；是否影响发布（比如新脚本
 *     还没入库）是人的判断，脚本不替人下结论，只把它**显式摆出来**。
 *     之所以不拿它当硬失败：本仓的审计文档（docs/audit-r7/）在提交前天然是未跟踪的，
 *     若未跟踪即红，这个门禁在「改完还没提交」的正常节奏里永远无法通过 —— 门禁一旦无法通过，
 *     就会被加 `-Skip` 绕过，最后什么都没守住。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

// ────────────────────────────────────────────────────────────────────────
// 常量：抽取口径（改这些值等于改协议快照的含义，务必与 evidence 文档同步）
// ────────────────────────────────────────────────────────────────────────
const SCHEMA_VERSION = 1
const LOCK_NAME = 'compat.lock.json'
const EVIDENCE = ['docs/audit-r7/release-compat.md']

/** 子仓在父仓里的固定位置（`/mindcraft/` 被 .gitignore 排除，不是 submodule）。 */
const CHILD_DIR = 'mindcraft'

/** UI 源码根（父仓内）。 */
const UI_ROOT = 'web/src'

/**
 * 服务端**注册客户端事件**的文件（人工核对过：其余文件的 `.on(` 都是客户端侧监听）。
 * 若将来把事件注册挪进新文件，这里的 `otherRegistrars` 检查会把它报出来（见 extractProtocol）。
 *
 * ★ 2026-11-20（t4）：新增 `panel_job_server.js`（面板作业 `job:list/stop/retry/state`）。
 *   加进这份口径而不是让它落进 `otherRegistrars` 的告警里 —— 作业的"停止/重试"是有副作用
 *   的协议面，必须能被快照**枚举**，否则它就成了"锁看不见的私有渠道"。改动本清单
 *   等于改抽取口径，下次 `--stamp` 后锁里的 `extraction.serverFiles` 会跟着变（这是有意的）。
 */
const SERVER_FILES = [
  'mindcraft/src/mindcraft/mindserver.js',
  'mindcraft/src/agent/library/board_server.js',
  'mindcraft/src/agent/library/panel_job_server.js',
  // P1 controller 拆分后，协议注册已按域下沉；这些文件必须一起进快照，
  // 否则锁只能看到 mindserver 外壳，看不到真正的 handler。
  'mindcraft/src/controller/system_controller.js',
  'mindcraft/src/controller/identity_controller.js',
  'mindcraft/src/controller/federation_controller.js',
  'mindcraft/src/controller/server_controller.js',
  'mindcraft/src/controller/agents_controller.js',
  'mindcraft/src/controller/channel_controller.js',
  'mindcraft/src/controller/messaging_controller.js',
  'mindcraft/src/controller/relay_controller.js',
]

/** socket.io / 进程生命周期事件：不是「协议」，不进快照的比对口径。 */
const LIFECYCLE = new Set([
  'connection', 'connect', 'disconnect', 'disconnect-reason', 'connect_error',
  'error', 'timeout', 'uncaughtException', 'unhandledRejection',
])

/**
 * 只读事件（人工维护）：不改变服务端/存档状态，丢了最多是面板看不到东西。
 * 其余一律按「有副作用」处理 —— **默认从严**：新增事件若没被归到这里，就自动进有副作用清单，
 * 从而必须被人看一眼，而不是悄悄漏过审计。
 */
const READONLY_EVENTS = [
  'federation:grant-list', 'federation:card-list', 'federation:relations-since',
  'federation-status', 'events:since', 'events:stats',
  'get-settings', 'get-profiles', 'get-profile', 'get-output', 'get-events', 'get-map',
  'get-memory', 'get-full-state', 'get-task-state', 'get-terrain', 'request-map', 'request-terrain',
  'server-status', 'server-log', 'identity-status', 'listen-to-agents',
  'board:list', 'board:get', 'board:get-checkpoint', 'board:claims',
  'board:shared-list', 'board:shared-get', 'board:shared-find-item',
  'team:list', 'team:chest-list',
  // ★ t4：`job:list` 只读（拉一组作业状态）。`job:stop` / `job:retry` 相反 ——
  //   会让 bot 停下/重跑，故意**不**放进来，于是它们自动落进"有副作用"清单，被人看一眼。
  'job:list',
]

// ────────────────────────────────────────────────────────────────────────
// 参数
// ────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
let mode = ''
let rootOverride = ''

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--stamp' || a === '--verify') {
    if (mode) usage(`只能选一个模式（已给 --${mode}，又来 ${a}）`)
    mode = a.slice(2)
  } else if (a === '--root') {
    rootOverride = argv[++i] ?? ''
    if (!rootOverride) usage('--root 需要一个目录参数')
  } else if (a === '--help' || a === '-h') {
    usage('', 0)
  } else {
    usage(`不认识的参数：${a}`)
  }
}
if (!mode) mode = 'verify' // 默认 = --verify（防呆：忘了写参数就变成「什么都不做」是最坏的行为）

const ROOT = path.resolve(rootOverride || path.resolve(import.meta.dirname, '..'))
const LOCK_PATH = path.join(ROOT, LOCK_NAME)

// ────────────────────────────────────────────────────────────────────────
// 输出小工具（与 compose-gate.mjs 同风格）
// ────────────────────────────────────────────────────────────────────────
let pass = 0
const ok = (m) => { pass++; console.log(`PASS  ${m}`) }
const note = (m) => console.log(`NOTE  ${m}`)
const bullet = (m) => console.log(`      · ${m}`)
const warnErr = (m) => console.error(`WARN  ${m}`)

function usage(msg, code = 2) {
  if (msg) console.error(`用法错误：${msg}`)
  console.error('用法: node scripts/compat-lock.mjs [--stamp|--verify] [--root <dir>]')
  console.error('  --stamp   写 compat.lock.json（如实记录 dirty；dirty 时在 stderr 告警）')
  console.error('  --verify  读锁并与两仓当前 HEAD 比对（默认行为）')
  process.exit(code)
}

function fail(title, bullets = []) {
  console.log(`FAIL  ${title}`)
  for (const b of bullets) bullet(b)
  console.log('')
  console.log(`FAIL  ${pass} 项通过，发布组合未通过校验`)
  process.exit(1)
}

// ────────────────────────────────────────────────────────────────────────
// git（不继承任何 GIT_DIR/GIT_WORK_TREE：本脚本可能被单测在临时仓里调用）
// ────────────────────────────────────────────────────────────────────────
const GIT_ENV = { ...process.env }
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) {
  delete GIT_ENV[k]
}

function git(repo, args) {
  try {
    const out = execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: GIT_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: String(out).trim() }
  } catch (e) {
    return {
      ok: false,
      out: String(e?.stdout ?? '').trim(),
      err: String(e?.stderr ?? e?.message ?? e).trim(),
      code: typeof e?.status === 'number' ? e.status : null,
    }
  }
}

const shortOf = (full) => (typeof full === 'string' ? full.slice(0, 7) : '')

/**
 * 读一个仓的状态。
 * @returns {{ok:true, commit, short, branch, subject, dirty, dirtyCount, dirtyFiles, untrackedCount, untrackedFiles, untrackedSample}|{ok:false, reason}}
 */
function readRepo(repoPath) {
  const head = git(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) {
    return { ok: false, reason: `读不到 HEAD（不是 git 仓库，或还没有任何提交）：${repoPath}` }
  }
  const commit = head.out
  const branch = git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const subject = git(repoPath, ['log', '-1', '--format=%s'])

  // dirty = 已跟踪文件的改动（暂存或未暂存）；未跟踪**单独**统计，见文件头说明。
  const tracked = git(repoPath, ['status', '--porcelain', '--untracked-files=no'])
  if (!tracked.ok) return { ok: false, reason: `git status 失败：${tracked.err || tracked.out}` }
  const dirtyFiles = tracked.out ? tracked.out.split(/\r?\n/).filter(Boolean) : []

  const all = git(repoPath, ['status', '--porcelain', '--untracked-files=normal'])
  const untrackedFiles = all.ok ? all.out.split(/\r?\n/).filter((l) => l.startsWith('?? ')).map((l) => l.slice(3)) : []

  return {
    ok: true,
    commit,
    short: shortOf(commit),
    branch: branch.ok ? branch.out : '(detached)',
    subject: subject.ok ? subject.out : '',
    dirty: dirtyFiles.length > 0,
    dirtyCount: dirtyFiles.length,
    dirtyFiles: dirtyFiles.slice(0, 8),
    untrackedCount: untrackedFiles.length,
    untrackedFiles,
    untrackedSample: untrackedFiles.slice(0, 8),
  }
}

// ────────────────────────────────────────────────────────────────────────
// 协议快照：从源码**抽取**（不是手抄）两边的真实事件名
// ────────────────────────────────────────────────────────────────────────
const toPosix = (p) => p.split(path.sep).join('/')
const lineOf = (text, index) => text.slice(0, index).split('\n').length
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function walkFiles(absDir, relBase, out) {
  for (const name of fs.readdirSync(absDir).sort()) {
    const abs = path.join(absDir, name)
    const rel = `${relBase}/${name}`
    const st = fs.statSync(abs)
    if (st.isDirectory()) walkFiles(abs, rel, out)
    else if (/\.(ts|mjs|js|vue)$/.test(name)) out.push(rel)
  }
  return out
}

/** 服务端注册的事件：`socket.on('x')` / `sock.on('x')`（board_server.js 用 socket.on）。 */
function extractServerEvents() {
  const events = new Map() // name → [{file,line}]
  const missing = []
  const sources = []

  for (const rel of SERVER_FILES) {
    const abs = path.join(ROOT, rel)
    if (!fs.existsSync(abs)) { missing.push(rel); continue }
    const buf = fs.readFileSync(abs)
    sources.push({ path: rel, sha256: sha256(buf) })
    const text = buf.toString('utf8')
    const re = /(?:^|[^\w$])(?:(?:socket|sock)\s*\.\s*on|fedOn)\s*\(\s*'([^']+)'/g
    let m
    while ((m = re.exec(text))) {
      const name = m[1]
      if (LIFECYCLE.has(name)) continue
      if (!events.has(name)) events.set(name, [])
      events.get(name).push({ file: rel, line: lineOf(text, m.index) })
    }
  }

  // 诚实性检查：别的文件也在注册 socket 事件时要说出来（否则快照会漏）
  const otherRegistrars = []
  for (const rel of walkFiles(path.join(ROOT, 'mindcraft/src'), 'mindcraft/src', [])) {
    if (SERVER_FILES.includes(rel)) continue
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    if (/(?:^|[^\w$])(?:(?:socket|sock)\s*\.\s*on|fedOn)\s*\(\s*'/.test(text)) otherRegistrars.push(rel)
  }

  return { events, missing, sources, otherRegistrars }
}

/** UI 侧真实发出的事件：既认 `request('x')` 之类封装，也认裸 `socket.emit('x')`。 */
function extractUiEvents() {
  const events = new Map() // name → Set(site)
  const dynamic = []
  const sources = []
  const uiAbs = path.join(ROOT, UI_ROOT)
  if (!fs.existsSync(uiAbs)) return { events, dynamic, sources, missingRoot: true, files: 0 }

  const files = walkFiles(uiAbs, UI_ROOT, [])
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(ROOT, rel))
    const text = buf.toString('utf8')
    sources.push({ path: rel, sha256: sha256(buf) })

    const push = (name, index) => {
      if (!name || LIFECYCLE.has(name)) return
      if (!events.has(name)) events.set(name, new Set())
      events.get(name).add(`${rel}:${lineOf(text, index)}`)
    }

    // ① 封装调用：request / requestRead / requestWithTimeout / emitControl（可带泛型 <…>）
    const helperRe = /(?:^|[^\w$.])(request|requestRead|requestWithTimeout|emitControl|emitControlWithAck)\s*(?:<[^>\n]{0,200}>)?\s*\(\s*'([^']+)'/g
    let m
    while ((m = helperRe.exec(text))) push(m[2], m.index)

    // ② 裸 socket.emit('x', …) / (socket as any).emit('x', …)
    const emitRe = /(?:socket|\(socket as any\))\s*\.\s*emit\s*\(\s*'([^']+)'/g
    while ((m = emitRe.exec(text))) push(m[1], m.index)

    // ③ 事件名不是字面量（变量）→ 抽取不了，必须人工看。宁可报出来也不猜。
    const dynRe = /(?:socket|\(socket as any\))\s*\.\s*emit\s*\(\s*([A-Za-z_$][\w$.]*)/g
    while ((m = dynRe.exec(text))) dynamic.push({ site: `${rel}:${lineOf(text, m.index)}`, expression: m[1] })
  }

  return { events, dynamic, sources, missingRoot: false, files: files.length }
}

function extractProtocol() {
  const server = extractServerEvents()
  const ui = extractUiEvents()

  const uiEvents = [...ui.events.keys()].sort().map((event) => {
    const hits = server.events.get(event) ?? []
    const first = hits[0] ?? null
    return {
      event,
      sideEffect: !READONLY_EVENTS.includes(event),
      uiSites: [...(ui.events.get(event) ?? [])].sort(),
      serverHandler: first ? `${first.file}:${first.line}` : null,
      serverHandlerCount: hits.length,
    }
  })

  return {
    // 抽取口径本身也进锁：口径变了，锁就该重新 stamp（否则「快照一样」可能只是口径缩小了）
    extraction: {
      uiRoot: UI_ROOT,
      serverFiles: SERVER_FILES,
      lifecycleIgnored: [...LIFECYCLE].sort(),
      readOnlyAllowlist: [...READONLY_EVENTS].sort(),
    },
    sources: [...ui.sources, ...server.sources].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    uiEvents,
    sideEffectingEvents: uiEvents.filter((e) => e.sideEffect).map((e) => e.event),
    // UI 发了但服务端没人注册 ⇒ 点了必然没反应（或 ack 超时）。这是组合错位的直接证据。
    unmatchedUiEvents: uiEvents.filter((e) => !e.serverHandler).map((e) => e.event),
    dynamicUiEmits: ui.dynamic.sort((a, b) => (a.site < b.site ? -1 : 1)),
    counts: { uiEvents: uiEvents.length, serverEvents: server.events.size, uiFiles: ui.files },
    // 这些文件也在注册事件，但没进快照口径 —— 出现时要么把它们加进 SERVER_FILES，要么确认可忽略
    otherRegistrars: server.otherRegistrars.sort(),
    missingSources: [...server.missing, ...(ui.missingRoot ? [`${UI_ROOT}（目录不存在）`] : [])],
  }
}

// ────────────────────────────────────────────────────────────────────────
// --stamp
// ────────────────────────────────────────────────────────────────────────
/**
 * 父仓 UI 源码指纹（与 release.ps1 打在 MANIFEST.json 里的 SOURCE_ENTRIES 同一套算法）。
 *
 * ★ 为什么父仓用「内容指纹」而不是「提交哈希」做门禁（R7 收尾修正，重要）：
 *   锁文件本身必须提交进父仓 ⇒ 「提交锁」这个动作必然让父仓 HEAD 前进。
 *   若硬比 parent.commit，那么在**已发布的 tip 上 --verify 永远红** ——
 *   一个永远无法通过的门禁只会被 -Skip 绕过，最后什么都守不住（本仓反复踩过的坑）。
 *   改用内容门禁后语义更准：代码一改指纹就变（必须重新 stamp）；
 *   只推进提交、代码没动 ⇒ 自然通过。parent.commit 仍记录，供人核对"在哪个提交上验过"。
 */
const UI_SOURCE_ENTRIES = ['src', 'index.html', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']

function computeUiSourceHash(webDir = path.join(ROOT, 'web')) {
  const files = []
  const invalidLineEndings = []
  const walk = (abs, rel) => {
    const st = fs.statSync(abs)
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(abs).sort()) walk(path.join(abs, n), `${rel}/${n}`)
    } else {
      const bytes = fs.readFileSync(abs)
      if (/\.(?:ts|js|mjs|vue|css|html|json)$/.test(rel) && bytes.includes(Buffer.from('\r\n'))) invalidLineEndings.push(rel)
      files.push({ rel, hash: crypto.createHash('sha256').update(bytes).digest('hex') })
    }
  }
  for (const entry of UI_SOURCE_ENTRIES) {
    const abs = path.join(webDir, entry)
    if (!fs.existsSync(abs)) return { ok: false, reason: `缺少 web/${entry}（父仓不完整）`, hash: null, count: 0 }
    walk(abs, entry)
  }
  if (invalidLineEndings.length) {
    return { ok: false, reason: `web 源码必须保存为 LF，当前含 CRLF：${invalidLineEndings.join(', ')}`, hash: null, count: files.length }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const joined = files.map((f) => `${f.rel}\0${f.hash}\n`).join('')
  return {
    ok: true,
    reason: '',
    hash: 'sha256:' + crypto.createHash('sha256').update(Buffer.from(joined, 'utf8')).digest('hex'),
    count: files.length,
  }
}

function stamp() {
  const parent = readRepo(ROOT)
  if (!parent.ok) fail('父仓状态读不出来', [parent.reason])

  const childPath = path.join(ROOT, CHILD_DIR)
  if (!fs.existsSync(childPath)) {
    fail(`找不到子仓：${CHILD_DIR}/`, [
      '锁必须同时固定父仓与子仓两个提交，缺一个就无从谈起。',
      '补齐：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/clone-all.ps1 -LocalSource -Dest <目录>',
    ])
  }
  const child = readRepo(childPath)
  if (!child.ok) fail('子仓状态读不出来', [child.reason])

  const protocol = extractProtocol()
  if (protocol.missingSources.length) {
    fail('协议快照的输入文件不全，拒绝写一个「看起来完整」的锁', [
      ...protocol.missingSources.map((m) => `缺：${m}`),
      '在仓库根运行（父仓要有 web/src，子仓要在 mindcraft/）。',
    ])
  }

  const ui = computeUiSourceHash()
  if (!ui.ok) {
    fail('无法计算父仓 UI 源码指纹，拒绝写一个「看起来完整」的锁', [ui.reason, '在仓库根运行（父仓要有 web/）。'])
  }
  const manifestPathForStamp = path.join(childPath, 'web-dist', 'MANIFEST.json')
  if (fs.existsSync(manifestPathForStamp)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPathForStamp, 'utf8'))
      const mh = m && m.source && m.source.hash
      if (mh && mh !== ui.hash) {
        fail('mindcraft/web-dist 的产物与当前 web/ 源码不一致（产物漂移），拒绝把漂移的产物写进锁', [
          `MANIFEST.source.hash = ${mh}`,
          `当前 web/ 源码指纹   = ${ui.hash}（${ui.count} 个输入文件）`,
          '先重建产物（产物唯一写者）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -SkipDocker',
          '再重新 stamp。理由：锁必须固定「UI 源码 = 镜像里的产物」这一对，否则发布出去的 UI 不是这份源码。',
        ])
      }
      if (mh) ok(`产物与源码一致：MANIFEST.source.hash = ${mh}`)
    } catch (e) {
      warnErr(`MANIFEST.json 读不出来，未做产物漂移交叉验证：${e.message}`)
    }
  } else {
    note('没有 mindcraft/web-dist/MANIFEST.json，未做产物漂移交叉验证（干净 clone 里应先跑 release.ps1）')
  }

  const lock = {
    schemaVersion: SCHEMA_VERSION,
    verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    note: '发布组合锁：父仓 UI 提交 + mindcraft 服务端提交。改任一边都必须重新 --stamp 并提交本文件；--verify 不一致即拒绝发布。',
    evidence: EVIDENCE,
    parent: { ...repoBlock(parent), uiSourceHash: ui.hash, uiSourceFiles: ui.count },
    mindcraft: repoBlock(child),
    protocol,
  }

  // ★ OPS-16（2026-11-15）：原子写。以前直接 writeFileSync(LOCK_PATH) —— --stamp 中途被中断
  //   （Ctrl-C / 磁盘满 / 断电）就会得到**半截 JSON**，而它是 git 跟踪的发布门禁输入：
  //   --verify 会报"解析失败"而不是"锁与仓库不一致"，两种结论的处置完全不同；
  //   半截文件还很容易被 git add 进提交。现在写同目录 .tmp → rename（同目录 rename 是原子的）：
  //   compat.lock.json 要么是**上一份完整的**，要么是**这一份完整的**，不存在半截。
  const lockTmpPath = `${LOCK_PATH}.tmp`
  try {
    fs.writeFileSync(lockTmpPath, JSON.stringify(lock, null, 2) + '\n', 'utf8')
    fs.renameSync(lockTmpPath, LOCK_PATH)
  } catch (e) {
    try { if (fs.existsSync(lockTmpPath)) fs.unlinkSync(lockTmpPath) } catch { /* 清不掉也不掩盖原始错误 */ }
    fail(`写锁失败（已保留原有 ${LOCK_NAME}，未产生半截文件）：${e.message}`, [
      `目标：${LOCK_PATH}`,
      '常见的具体原因：文件被编辑器/AV 占用、磁盘满、目录只读。',
    ])
  }

  ok(`已写锁 ${LOCK_NAME}（parent ${parent.short} + mindcraft ${child.short}）`)
  printRepoWarnings('父仓', parent)
  printRepoWarnings('子仓', child)

  // 有副作用的事件是「UI ↔ 服务端」耦合最重的一层，stamp 时直接把清单打出来，方便人当场比对
  note(`UI 侧有副作用事件 ${protocol.sideEffectingEvents.length} 个：${protocol.sideEffectingEvents.join(' ')}`)
  if (protocol.unmatchedUiEvents.length) {
    warnErr(`UI 发了但服务端没注册的事件：${protocol.unmatchedUiEvents.join(' ')}（组合可能已错位）`)
  }
  if (protocol.dynamicUiEmits.length) {
    note(`有 ${protocol.dynamicUiEmits.length} 处事件名不是字面量，抽取不了，需人工核对：${protocol.dynamicUiEmits.map((d) => `${d.site}(${d.expression})`).join(' ')}`)
  }
  if (protocol.otherRegistrars.length) {
    warnErr(`这些文件也注册了 socket 事件但不在抽取口径里：${protocol.otherRegistrars.join(' ')}`)
  }

  console.log('')
  console.log(`PASS  锁已写入 ${LOCK_PATH}`)
  console.log(`      · 下一步：把 ${LOCK_NAME} 与本次修复一起提交；之后发布前跑 --verify`)
  process.exit(0)
}

function repoBlock(s) {
  return {
    commit: s.commit,
    short: s.short,
    branch: s.branch,
    subject: s.subject,
    dirty: s.dirty,
    dirtyCount: s.dirtyCount,
    dirtyFiles: s.dirtyFiles,
    untrackedCount: s.untrackedCount,
    untrackedSample: s.untrackedSample,
  }
}

/** dirty / 未跟踪一律如实告警（stderr），绝不当干净。 */
function printRepoWarnings(label, s) {
  if (s.dirty) {
    warnErr(`${label}工作树有 ${s.dirtyCount} 处未提交改动 —— 锁已如实记录 dirty=true，--verify 会拒绝通过（发布必须对应提交，不是工作树）`)
    for (const f of s.dirtyFiles) console.error(`       ${f}`)
    if (s.dirtyCount > s.dirtyFiles.length) console.error(`       …另有 ${s.dirtyCount - s.dirtyFiles.length} 处`)
  } else {
    ok(`${label}工作树干净（无未提交的已跟踪改动）`)
  }
  if (s.untrackedCount > 0) {
    warnErr(`${label}有 ${s.untrackedCount} 个未跟踪文件（不在锁指向的提交里）：${s.untrackedSample.join(' ')}${s.untrackedCount > s.untrackedSample.length ? ' …' : ''}`)
  }
}

// ────────────────────────────────────────────────────────────────────────
// --verify
// ────────────────────────────────────────────────────────────────────────
function readLock() {
  if (!fs.existsSync(LOCK_PATH)) {
    fail(`找不到锁文件：${path.relative(ROOT, LOCK_PATH) || LOCK_NAME}`, [
      '这个组合从来没被固定过，因此没有任何东西能证明它是可发布的。',
      '先固定：node scripts/compat-lock.mjs --stamp（然后提交 compat.lock.json）',
      '克隆整套：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/clone-all.ps1 -LocalSource -Dest <目录>',
    ])
  }
  let lock
  try {
    lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'))
  } catch (e) {
    fail(`锁文件不是合法 JSON：${LOCK_NAME}`, [String(e?.message ?? e), '重写：node scripts/compat-lock.mjs --stamp'])
  }
  if (lock.schemaVersion !== SCHEMA_VERSION) {
    fail(`锁文件版本不支持：schemaVersion=${JSON.stringify(lock.schemaVersion)}（本脚本支持 ${SCHEMA_VERSION}）`, [
      '锁是旧格式/新格式，当前脚本不知道该怎么解释它。',
      `重新生成：node scripts/compat-lock.mjs --stamp`,
    ])
  }
  for (const key of ['parent', 'mindcraft', 'protocol']) {
    if (!lock[key] || typeof lock[key] !== 'object') {
      fail(`锁文件缺字段：${key}`, ['锁不完整 ⇒ 无法判定组合。重新生成：node scripts/compat-lock.mjs --stamp'])
    }
  }
  return lock
}

function verify() {
  const lock = readLock()
  ok(`锁存在（schemaVersion=${lock.schemaVersion}，verifiedAt=${lock.verifiedAt || '(未记录)'}）`)

  // ── 1. 父仓 ──
  // ★ 父仓的**提交**不作为硬门禁（见 computeUiSourceHash 上方说明）：提交锁必然让 HEAD 前进，
  //   硬比会得到一个「tip 上永远红」的门禁。这里只作信息性提示，一致性由 UI 源码指纹判定。
  const parent = readRepo(ROOT)
  if (!parent.ok) fail('父仓状态读不出来', [parent.reason, '在仓库根运行本脚本。'])
  checkRepo('父仓', '.', parent, lock.parent, { commitInformational: true })

  const ui = computeUiSourceHash()
  if (!ui.ok) fail('无法计算父仓 UI 源码指纹，无法复核组合', [ui.reason, '在仓库根运行（父仓要有 web/）。'])
  const lockedUi = lock.parent && lock.parent.uiSourceHash
  if (!lockedUi) {
    fail('锁里没有 parent.uiSourceHash（旧格式锁）', [
      '旧锁只记提交，无法在「提交锁导致 HEAD 前进」之后自洽 —— 在 tip 上必然红。',
      '重新生成：node scripts/compat-lock.mjs --stamp 并提交 compat.lock.json。',
    ])
  }
  if (lockedUi !== ui.hash) {
    fail('父仓 UI 源码与锁不一致（代码改过但没重新 stamp）', [
      `期望（锁）：${lockedUi}`,
      `实际（当前）：${ui.hash}（${ui.count} 个输入文件）`,
      '若这次发布就是要发这份 UI：node scripts/compat-lock.mjs --stamp，并确认 mindcraft/web-dist 已由 release.ps1 重建。',
      '若不是：git -C . status 看是谁改了 web/。',
    ])
  }
  ok(`父仓 UI 源码指纹与锁一致：${ui.hash}（${ui.count} 个输入文件）`)

  // 交叉验证「源码 → 产物」这一环：MANIFEST 记录的 source.hash 必须等于同一份指纹。
  // 这一条把「锁里说 UI 是这份源码」与「镜像里真的是这份产物」扣在一起（缺了它，
  // 锁只能证明源码没变，不能证明发布出去的东西是这份源码构建的）。
  const manifestPath = path.join(ROOT, CHILD_DIR, 'web-dist', 'MANIFEST.json')
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const mh = m && m.source && m.source.hash
      if (!mh) {
        note('MANIFEST.json 里没有 source.hash（旧格式清单），跳过产物漂移交叉验证')
      } else if (mh !== ui.hash) {
        fail('mindcraft/web-dist 的产物与当前 web/ 源码不一致（产物漂移）', [
          `MANIFEST.source.hash = ${mh}`,
          `当前 web/ 源码指纹   = ${ui.hash}`,
          '重建产物（唯一写者）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -SkipDocker',
        ])
      } else {
        ok('mindcraft/web-dist/MANIFEST.json 的源码指纹与 web/ 一致（产物没有漂移）')
      }
    } catch (e) {
      warnErr(`MANIFEST.json 读不出来，跳过产物漂移交叉验证：${e.message}`)
    }
  } else {
    note('没有 mindcraft/web-dist/MANIFEST.json，跳过产物漂移交叉验证（干净 clone 里应先跑 release.ps1）')
  }

  // ── 2. 子仓 ──
  const childPath = path.join(ROOT, CHILD_DIR)
  if (!fs.existsSync(childPath)) {
    fail(`找不到子仓：${CHILD_DIR}/`, [
      '锁固定的是「父仓 + 子仓」的组合，子仓不在就无法发布。',
      '补齐：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/clone-all.ps1 -LocalSource -Dest <目录>',
    ])
  }
  const child = readRepo(childPath)
  if (!child.ok) fail('子仓状态读不出来', [child.reason, `子仓必须是独立 git 仓库：${CHILD_DIR}/`])
  checkRepo('子仓', CHILD_DIR, child, lock.mindcraft)

  // ── 3. 协议快照：锁里记的必须仍能从源码抽出来 ──
  const now = extractProtocol()
  if (now.missingSources.length) {
    fail('协议快照的输入文件不全，无法复核', [
      ...now.missingSources.map((m) => `缺：${m}`),
      '确认在仓库根运行，且 mindcraft/ 与 web/src 都在。',
    ])
  }
  const locked = lock.protocol
  const drift = diffProtocol(locked, now)
  if (drift.length) {
    fail('锁里的协议快照与当前源码不一致', [
      ...drift.slice(0, 10),
      ...(drift.length > 10 ? [`…另有 ${drift.length - 10} 处差异`] : []),
      '若这是有意的协议变更（改事件名/加事件）：node scripts/compat-lock.mjs --stamp 并提交锁。',
      '若不该变：git -C . diff 与 git -C mindcraft diff 看是谁改了 web/src 或 mindcraft/src。',
    ])
  }
  ok(`协议快照可复核：UI 事件 ${now.counts.uiEvents} 个 / 服务端注册 ${now.counts.serverEvents} 个（有副作用 ${now.sideEffectingEvents.length} 个）`)
  if (now.unmatchedUiEvents.length) {
    note(`UI 发了但服务端没注册：${now.unmatchedUiEvents.join(' ')}（锁里已记录；若这是新的错位，重新 stamp 前先修）`)
  }

  console.log('')
  console.log(`PASS  发布组合已固定并一致：parent ${parent.short} + mindcraft ${child.short}`)
  console.log(`      · 证据：${EVIDENCE.join(', ')}`)
  process.exit(0)
}

function checkRepo(label, rel, actual, expected, opts = {}) {
  const commitInformational = opts.commitInformational === true
  if (actual.commit !== expected.commit && commitInformational) {
    // 信息性：记下来供人核对，但不作为门禁（内容门禁在 verify 里，见 computeUiSourceHash 说明）
    note(`${label}HEAD 与锁记录的提交不同（信息性，非门禁）：锁 ${shortOf(expected.commit)} → 当前 ${actual.short}`)
  } else if (actual.commit !== expected.commit) {
    fail(`${label} HEAD 与锁不一致`, [
      `期望（锁 ${LOCK_NAME}）：${label}@${shortOf(expected.commit)}  ${expected.subject || ''}`,
      `实际（当前工作区）  ：${label}@${actual.short}  ${actual.subject || ''}`,
      `查看两个提交的差异：git -C ${rel} log --oneline ${shortOf(expected.commit)}..HEAD`,
      `若这次发布就是要发这个新提交：node scripts/compat-lock.mjs --stamp，然后提交 ${LOCK_NAME}`,
      `若要回到锁定的组合：git -C ${rel} checkout ${shortOf(expected.commit)}（或 powershell -NoProfile -ExecutionPolicy Bypass -File scripts/clone-all.ps1 -LocalSource -Dest <目录>）`,
    ])
  }
  ok(`${label} HEAD 与锁一致：${actual.short}${actual.branch ? `（branch ${actual.branch}）` : ''}`)

  if (actual.dirty) {
    fail(`${label}工作树有未提交改动（发布必须对应提交，不是工作树）`, [
      `${actual.dirtyCount} 处改动：${actual.dirtyFiles.join(' ; ')}${actual.dirtyCount > actual.dirtyFiles.length ? ' …' : ''}`,
      '为什么必须拦：产物/镜像绑定的是**工作树当前字节**，别人拿锁里的提交复现不出同一份东西。',
      `要么提交：git -C ${rel} add -A && git -C ${rel} commit -m "…"（然后重新 --stamp）`,
      `要么丢弃：git -C ${rel} checkout -- .（确认这些改动不需要）`,
    ])
  }
  ok(`${label}工作树干净`)

  if (actual.untrackedCount > 0) {
    note(`${label}有 ${actual.untrackedCount} 个未跟踪文件（不属于任何提交，发布前请确认它们不参与构建）：${actual.untrackedSample.join(' ')}${actual.untrackedCount > actual.untrackedSample.length ? ' …' : ''}`)
  }
}

/** 逐条比对协议快照，返回人类可读的差异列表（空数组 = 一致）。 */
function diffProtocol(locked, now) {
  const diffs = []
  const norm = (v) => JSON.stringify(v)

  for (const key of ['extraction', 'sources', 'uiEvents', 'sideEffectingEvents', 'unmatchedUiEvents', 'dynamicUiEmits']) {
    if (norm(locked[key] ?? null) !== norm(now[key] ?? null)) {
      // 细化到「哪个事件变了」，否则只有一句「不一样」没法排查
      if (key === 'uiEvents') {
        const a = new Map((locked.uiEvents ?? []).map((e) => [e.event, e]))
        const b = new Map(now.uiEvents.map((e) => [e.event, e]))
        for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
          if (!a.has(name)) diffs.push(`新增事件 ${name}（锁里没有）`)
          else if (!b.has(name)) diffs.push(`消失事件 ${name}（源码里已没有）`)
          else if (norm(a.get(name)) !== norm(b.get(name))) diffs.push(`事件 ${name} 的快照变了：锁 ${norm(a.get(name))} → 现在 ${norm(b.get(name))}`)
        }
      } else if (norm(locked[key] ?? null) !== norm(now[key] ?? null)) {
        diffs.push(`${key} 变了：锁 ${trunc(norm(locked[key] ?? null))} → 现在 ${trunc(norm(now[key] ?? null))}`)
      }
    }
  }
  return diffs
}

const trunc = (s, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s)

// ────────────────────────────────────────────────────────────────────────
// 入口
// ────────────────────────────────────────────────────────────────────────
if (mode === 'stamp') stamp()
else verify()
