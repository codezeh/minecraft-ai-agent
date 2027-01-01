#!/usr/bin/env node
/**
 * 发布组合锁单测（第七轮 #4）：`scripts/compat-lock.mjs` 的判定口径必须**可复现地**成立，
 * 而不是"在真仓上手动看一眼是绿的"。
 *
 * 为什么要这层测试：
 *   锁的价值全在**红得准**。如果 `--verify` 对「子仓 HEAD 变了」和「锁文件缺失」都只是
 *   一声不吭地 exit 0，那么发布门禁就变成了心理安慰。这里用**临时双仓**（不碰真仓库的
 *   git 状态）把几条红线钉死：
 *     ① 锁与 HEAD 一致                    ⇒ exit 0（证明"通过"这条路是通的，不是恒红）
 *     ② 已跟踪文件 dirty                  ⇒ exit 1（发布必须对应提交，不是工作树）
 *     ③ 子仓 HEAD 变了                    ⇒ exit 1，且输出**点名子仓**
 *     ④ 锁文件缺失                        ⇒ exit 1（"从没固定过"不等于"可发布"）
 *
 * 做法：
 *   · 在系统临时目录下 `git init` 两个小仓（父仓 + 父仓/mindcraft 子仓），各造一个提交；
 *   · 造出 `compat-lock.mjs` 抽取口径需要的**最小**输入：两个注册事件的 server 文件、
 *     一个 UI 侧 `request('…')` 调用；
 *   · 用 `node scripts/compat-lock.mjs --root <tmp> --stamp` 写锁，然后逐条跑 --verify；
 *   · 全程只用 `--root`，真仓库（本脚本所在仓库）的 git 状态**一次都不碰**。
 *
 * 用法：node scripts/tests/compat-lock-unit.mjs
 * 退出码：0 = 全部 PASS；1 = 有 FAIL（逐条列出期望/实际）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'

const HERE = import.meta.dirname
const REPO_ROOT = path.resolve(HERE, '..', '..')
const LOCK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'compat-lock.mjs')

// ────────────────────────────────────────────────────────────────────────
// 输出（与 scripts/compat-lock.mjs、compose-gate.mjs 同风格）
// ────────────────────────────────────────────────────────────────────────
let failures = 0
let checks = 0
const pass = (m) => { checks++; console.log(`PASS  ${m}`) }
const info = (m) => console.log(`      · ${m}`)
const fail = (m, details = []) => {
  checks++
  failures++
  console.log(`FAIL  ${m}`)
  for (const d of details) console.log(`      · ${d}`)
}

// ────────────────────────────────────────────────────────────────────────
// git 辅助：一律显式 -C <dir>，并且**不继承** GIT_DIR/GIT_WORK_TREE
//   （否则在某个 hook / CI 里跑本测试，git 命令可能落到别的仓上）
// ────────────────────────────────────────────────────────────────────────
const GIT_ENV = { ...process.env }
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) {
  delete GIT_ENV[k]
}
// 测试仓里不许触发用户的全局钩子/签名配置
const GIT_CFG = ['-c', 'user.name=compat-lock-unit', '-c', 'user.email=unit@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=']

function git(repo, args) {
  try {
    const out = execFileSync('git', [...GIT_CFG, '-C', repo, ...args], {
      encoding: 'utf8',
      env: GIT_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: String(out).trim() }
  } catch (e) {
    return { ok: false, out: String(e?.stdout ?? '').trim(), err: String(e?.stderr ?? e?.message ?? e).trim() }
  }
}

function gitMust(repo, args, why) {
  const r = git(repo, args)
  if (!r.ok) throw new Error(`${why}（git ${args.join(' ')} 失败）：${r.err || r.out}`)
  return r.out
}

function writeFile(abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text, 'utf8')
}

// ────────────────────────────────────────────────────────────────────────
// 造"最小可 stamp 的双仓"
//
// compat-lock.mjs 的 --stamp 会拒绝在"输入不全"时写锁（missingSources 非空即 fail），
// 所以这里必须造出它抽取口径真正需要的文件 —— 这本身也是一条断言：
// **锁不可能在缺源码的情况下被写出来**。
// ────────────────────────────────────────────────────────────────────────
const SERVER_MIND = `// 单测夹具：模拟 mindcraft/src/mindcraft/mindserver.js 的事件注册
export function attach(io) {
  const socket = io
  socket.on('connection', () => {})
  socket.on('get-settings', (ack) => ack?.({}))
  socket.on('board:list', (ack) => ack?.([]))
  socket.on('create-agent', (settings, ack) => ack?.({ ok: true }))
}
`
const SERVER_BOARD = `// 单测夹具：模拟 board_server.js（真文件同样用 socket.on 注册）
export function attachBoard(socket) {
  socket.on('board:set-state', (state, ack) => ack?.({ ok: true }))
}
`

const SERVER_PANEL_JOBS = `// 单测夹具：模拟 panel_job_server.js 的作业协议注册
export function attachPanelJobServer(io) {
  io.on('connection', (socket) => {
    socket.on('job:list', (agentName, payload, ack) => ack?.({ ok: true, jobs: [] }))
    socket.on('job:stop', (agentName, jobId, ack) => ack?.({ ok: true }))
    socket.on('job:retry', (agentName, jobId, ack) => ack?.({ ok: true }))
    socket.on('job:state', (agentName, view) => { void agentName; void view })
  })
}
`
const CONTROLLER_FIXTURES = {
  'system_controller.js': "export function attach(socket) { socket.on('server-status', () => {}) }\n",
  'identity_controller.js': "export function attach(socket) { socket.on('identity-status', () => {}) }\n",
  'federation_controller.js': "export function attach(socket) { const fedOn = (event) => { void event }; fedOn('federation-status') }\n",
  'server_controller.js': "export function attach() {}\n",
  'agents_controller.js': "export function attach() {}\n",
  'channel_controller.js': "export function attach() {}\n",
  'messaging_controller.js': "export function attach() {}\n",
  'relay_controller.js': "export function attach() {}\n",
}

const UI_MAIN = `// 单测夹具：模拟 web/src 里通过统一封装发事件的调用点
export function boot(request: (e: string) => Promise<unknown>) {
  void request('get-settings')
  void request('board:list')
}
`
const README = '# 单测夹具父仓\n\n（这个文件只为制造一次「已跟踪文件被改动」的 dirty 状态）\n'

function makeFixturePair(root) {
  fs.mkdirSync(root, { recursive: true })

  // 父仓
  gitMust(root, ['init', '--quiet'], '父仓 git init 失败')
  writeFile(path.join(root, 'README.md'), README)
  // ★ 与真仓一致：父仓 .gitignore 排除 /mindcraft/（否则 `git add -A` 会把子仓记成 gitlink，
  //   父仓从此一直显示 "M mindcraft"，dirty 判定被夹具自己污染 —— 用例 3 会因此假红）。
  writeFile(path.join(root, '.gitignore'), 'mindcraft/\n')
  writeFile(path.join(root, 'web', 'src', 'main.ts'), UI_MAIN)
  // ★ R7 收尾：compat-lock 的父仓门禁是**UI 源码指纹**（口径 = release.ps1 的 SOURCE_ENTRIES），
  //   所以"最小可 stamp 的父仓"必须包含这 6 个输入项，否则 computeUiSourceHash 会拒绝出指纹。
  //   这本身也是一条约定：锁不可能在父仓不完整时被写出来。
  writeFile(path.join(root, 'web', 'index.html'), '<!doctype html><div id="app"></div>')
  writeFile(path.join(root, 'web', 'vite.config.ts'), 'export default {}\n')
  writeFile(path.join(root, 'web', 'tsconfig.json'), '{ "compilerOptions": {} }\n')
  writeFile(path.join(root, 'web', 'package.json'), '{ "name": "fixture-ui", "private": true }\n')
  writeFile(path.join(root, 'web', 'package-lock.json'), '{ "lockfileVersion": 3 }\n')
  gitMust(root, ['add', '-A'], '父仓 git add 失败')
  gitMust(root, ['commit', '--quiet', '-m', 'fixture: 父仓基线'], '父仓提交失败')

  // 子仓（<root>/mindcraft，与真仓同构：父仓 .gitignore 排除了它）
  const child = path.join(root, 'mindcraft')
  fs.mkdirSync(child, { recursive: true })
  gitMust(child, ['init', '--quiet'], '子仓 git init 失败')
  writeFile(path.join(child, 'src', 'mindcraft', 'mindserver.js'), SERVER_MIND)
  writeFile(path.join(child, 'src', 'agent', 'library', 'board_server.js'), SERVER_BOARD)
  writeFile(path.join(child, 'src', 'agent', 'library', 'panel_job_server.js'), SERVER_PANEL_JOBS)
  for (const [name, source] of Object.entries(CONTROLLER_FIXTURES)) {
    writeFile(path.join(child, 'src', 'controller', name), source)
  }
  gitMust(child, ['add', '-A'], '子仓 git add 失败')
  gitMust(child, ['commit', '--quiet', '-m', 'fixture: 子仓基线'], '子仓提交失败')

  return { root, child }
}

// ────────────────────────────────────────────────────────────────────────
// 跑 compat-lock.mjs（子进程；既拿退出码，也拿全文用于断言）
// ────────────────────────────────────────────────────────────────────────
function runLock(root, mode) {
  const r = spawnSync(process.execPath, [LOCK_SCRIPT, `--${mode}`, '--root', root], {
    encoding: 'utf8',
    cwd: root,
    env: GIT_ENV,
    timeout: 120000,
  })
  if (r.error) throw new Error(`调用 compat-lock.mjs 失败：${r.error.message}`)
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

// ── 0. 前置：待测脚本存在 ──
if (!fs.existsSync(LOCK_SCRIPT)) {
  console.log(`FAIL  找不到待测脚本：${LOCK_SCRIPT}`)
  console.log('      · 在仓库根运行：node scripts/tests/compat-lock-unit.mjs')
  process.exit(1)
}
console.log(`INFO  待测脚本：${path.relative(REPO_ROOT, LOCK_SCRIPT)}`)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-lock-unit-'))
try {
  const shape = makeFixturePair(path.join(tmp, 'repo'))
  console.log(`INFO  临时双仓：${shape.root}`)
  info('全程只用 --root 指向这里；真仓库的 git 状态不参与本测试。')

  // ── 写锁（前置动作，不是断言）──
  const stamped = runLock(shape.root, 'stamp')
  if (stamped.code !== 0) {
    fail('用 --stamp 在临时双仓上写锁', [
      `期望退出码 0，实际 ${stamped.code}`,
      ...stamped.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
    ])
    throw new Error('夹具本身没跑通，后续断言无从谈起')
  }
  pass('夹具可用：--stamp 在临时双仓上写出了 compat.lock.json')

  // ── 用例 1：锁与 HEAD 一致 ⇒ exit 0 ──
  //   这条是"通过路径"的正样本：没有它，后面的红全都可能是"恒红"造成的假安全。
  const c1 = runLock(shape.root, 'verify')
  const c1PassLine = c1.out.includes('PASS  发布组合已固定并一致')
  if (c1.code === 0 && c1PassLine) {
    pass('用例 1：锁与 HEAD 一致 ⇒ exit 0')
  } else {
    fail('用例 1：锁与 HEAD 一致 ⇒ exit 0', [
      `期望退出码 0 且输出含「PASS  发布组合已固定并一致」，实际退出码 ${c1.code}、含该行=${c1PassLine}`,
      ...c1.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
    ])
  }

  {
    const main = path.join(shape.root, 'web/src/main.ts')
    const original = fs.readFileSync(main)
    const before = fs.readFileSync(path.join(shape.root, 'compat.lock.json'))
    fs.writeFileSync(main, original.toString('utf8').replace(/\r?\n/g, '\r\n'))
    const result = runLock(shape.root, 'stamp')
    if (result.code === 1 && /LF|CRLF/.test(result.out)
        && before.equals(fs.readFileSync(path.join(shape.root, 'compat.lock.json')))) {
      pass('CRLF 工作区源码拒绝签锁，避免本地与干净检出指纹不同')
    } else {
      fail('CRLF 源码必须在签锁前拒绝', [`exit=${result.code}`, result.out])
    }
    fs.writeFileSync(main, original)
    const restore = runLock(shape.root, 'stamp')
    if (restore.code !== 0) throw new Error(restore.out)
  }

  // ── 用例 5：父仓**提交前进但代码没变** ⇒ 仍然 exit 0（锁必须自洽）──
  //   ★ 这条是 R7 收尾修正的守卫。设计缺陷原貌：锁记录 parent.commit，而「提交锁」这个动作
  //   必然让 HEAD 前进 ⇒ 在已发布的 tip 上 --verify 永远红 ⇒ 一个永远过不了的门禁只会被 -Skip 绕过。
  //   修法：父仓改用 UI 源码指纹做门禁、提交哈希只作信息性记录。
  //   这条用例直接模拟那个场景：把锁提交进去（HEAD 前进一格，web/ 一个字节没动）⇒ 必须仍然通过。
  {
    const webMainBefore = fs.readFileSync(path.join(shape.root, 'web', 'src', 'main.ts'), 'utf8')
    gitMust(shape.root, ['add', 'compat.lock.json'], '（用例 5）父仓 git add 失败')
    gitMust(shape.root, ['commit', '--quiet', '-m', 'fixture: 提交锁（模拟"发布 tip"）'], '（用例 5）父仓提交失败')
    const c5 = runLock(shape.root, 'verify')
    const webMainAfter = fs.readFileSync(path.join(shape.root, 'web', 'src', 'main.ts'), 'utf8')
    const namesInfo = /信息性/.test(c5.out)
    if (c5.code === 0 && webMainBefore === webMainAfter) {
      pass('用例 5：提交锁之后（HEAD 前进、UI 代码未变）⇒ 仍然 exit 0（锁自洽，tip 上可绿）')
    } else {
      fail('用例 5：提交锁之后 HEAD 前进但 UI 未变 ⇒ 应仍 exit 0', [
        `期望退出码 0（锁不该把"提交锁本身"判成组合变更），实际 ${c5.code}`,
        `UI 源码是否被动过：${webMainBefore === webMainAfter ? '没动' : '**被动过（夹具问题）**'}`,
        ...c5.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
      ])
    }
    if (namesInfo) {
      pass('用例 5 附带：提交哈希不一致时输出「信息性」而不是静默')
    } else {
      fail('用例 5 附带：应把"提交哈希不同"标成信息性提示', ['输出里没有「信息性」字样'])
    }
  }

  // ── 用例 6：UI 源码变了 ⇒ exit 1（内容门禁真的灵敏，不是摆设）──
  //   与用例 5 成对：一个证明"只提交不拦"，一个证明"改代码必拦"。
  //   少了这一条，用例 5 那类"放宽"很容易退化成"什么都不检查"。
  {
    const webMain = path.join(shape.root, 'web', 'src', 'main.ts')
    const original = fs.readFileSync(webMain, 'utf8')
    fs.writeFileSync(webMain, original + '\n// 单测用例 6：模拟改了 UI 源码\n', 'utf8')
    // ★ 必须先提交再 verify：否则先被"工作树 dirty"拦下，测的还是 dirty 门禁，
    //   内容门禁（UI 源码指纹）根本没被触发 —— 那样这条用例就是假绿的自我安慰。
    gitMust(shape.root, ['add', 'web/src/main.ts'], '（用例 6）父仓 git add 失败')
    gitMust(shape.root, ['commit', '--quiet', '-m', 'fixture: 改 UI 源码（模拟真实代码变更）'], '（用例 6）父仓提交失败')
    const c6 = runLock(shape.root, 'verify')
    const namesUi = /UI 源码与锁不一致|源码指纹/.test(c6.out)
    if (c6.code === 1 && namesUi) {
      pass('用例 6：UI 源码改了 ⇒ exit 1，且输出指向 UI 源码指纹')
    } else {
      fail('用例 6：UI 源码改了 ⇒ exit 1 且指向源码指纹', [
        `期望退出码 1 且输出含源码指纹相关说明，实际退出码 ${c6.code}、含说明=${namesUi}`,
        ...c6.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
      ])
    }
    // 复原（并提交），保证后续用例看到的是干净工作树
    fs.writeFileSync(webMain, original, 'utf8')
    gitMust(shape.root, ['add', 'web/src/main.ts'], '（用例 6 复原）父仓 git add 失败')
    gitMust(shape.root, ['commit', '--quiet', '-m', 'fixture: UI 源码复原'], '（用例 6 复原）父仓提交失败')
    const c6b = runLock(shape.root, 'verify')
    if (c6b.code === 0) {
      pass('用例 6 复原：UI 源码写回原内容后 ⇒ exit 0（证明红的是内容，不是别的）')
    } else {
      fail('用例 6 复原：写回原内容后应恢复 exit 0', [`实际退出码 ${c6b.code}`, ...c6b.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`)])
    }
  }

  // ── 用例 2：父仓「已跟踪文件」dirty ⇒ exit 1 ──
  //   改 README（不是协议抽取输入）：这样红的原因只能是 dirty，不会是协议快照漂移。
  const readme = path.join(shape.root, 'README.md')
  fs.appendFileSync(readme, '\n未提交的一行（单测用例 2）\n', 'utf8')
  const c2 = runLock(shape.root, 'verify')
  const c2Dirty = /工作树有未提交改动/.test(c2.out)
  const c2NamesParent = /父仓工作树有未提交改动/.test(c2.out)
  if (c2.code === 1 && c2Dirty && c2NamesParent) {
    pass('用例 2：父仓已跟踪文件 dirty ⇒ exit 1（输出说明"发布必须对应提交"）')
  } else {
    fail('用例 2：父仓已跟踪文件 dirty ⇒ exit 1', [
      `期望退出码 1 且输出点名父仓工作树，实际退出码 ${c2.code}、含"工作树有未提交改动"=${c2Dirty}、点名父仓=${c2NamesParent}`,
      ...c2.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
    ])
  }
  // 复原为最初字节（用 fs 写回，不用 git checkout：临时仓也保持"只有 add/commit"这一种写操作）
  fs.writeFileSync(readme, README, 'utf8')
  const c2b = runLock(shape.root, 'verify')
  if (c2b.code === 0) {
    pass('用例 2 复原：文件写回原内容后 ⇒ exit 0（证明红的是 dirty，不是别的）')
  } else {
    fail('用例 2 复原：写回原内容后应恢复 exit 0', [`实际退出码 ${c2b.code}`, ...c2b.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`)])
  }

  // ── 用例 3：子仓 HEAD 变了 ⇒ exit 1，且输出**点名子仓** ──
  //   "点了名"是这条断言的重点：发行者必须一眼看出该回滚哪一边。
  writeFile(path.join(shape.child, 'src', 'agent', 'library', 'extra.js'), '// 单测用例 3：子仓多一个提交\n')
  gitMust(shape.child, ['add', '-A'], '（用例 3）子仓 git add 失败')
  gitMust(shape.child, ['commit', '--quiet', '-m', 'fixture: 子仓 HEAD 前进一格'], '（用例 3）子仓提交失败')
  const c3 = runLock(shape.root, 'verify')
  const c3NamesChild = /子仓 HEAD 与锁不一致/.test(c3.out)
  const c3HintsStamp = /--stamp/.test(c3.out)
  if (c3.code === 1 && c3NamesChild) {
    pass('用例 3：子仓 HEAD 变了 ⇒ exit 1 且输出点名「子仓 HEAD 与锁不一致」')
  } else {
    fail('用例 3：子仓 HEAD 变了 ⇒ exit 1 且点名子仓', [
      `期望退出码 1 且输出含「子仓 HEAD 与锁不一致」，实际退出码 ${c3.code}、含该串=${c3NamesChild}`,
      ...c3.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
    ])
  }
  if (c3HintsStamp) {
    pass('用例 3 附带：失败信息里给了可照做的下一步（--stamp）')
  } else {
    fail('用例 3 附带：失败信息应给出 --stamp 的修法', ['输出里没有 --stamp；门禁红了却不告诉人怎么办，等于逼人加 -Skip'])
  }

  // ── 用例 4：锁文件缺失 ⇒ exit 1（"没固定过"不能被当成"通过"）──
  fs.unlinkSync(path.join(shape.root, 'compat.lock.json'))
  const c4 = runLock(shape.root, 'verify')
  const c4Missing = /找不到锁文件/.test(c4.out) && /--stamp/.test(c4.out)
  if (c4.code === 1 && c4Missing) {
    pass('用例 4：锁文件缺失 ⇒ exit 1（"从没固定过"不等于"可发布"）')
  } else {
    fail('用例 4：锁文件缺失 ⇒ exit 1 且提示 --stamp', [
      `期望退出码 1 且输出含「找不到锁文件」与 --stamp，实际退出码 ${c4.code}`,
      ...c4.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`),
    ])
  }
} catch (e) {
  fail('测试执行异常', [String(e?.message ?? e)])
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录删不掉不影响结论 */ }
}

console.log('')
if (failures > 0) {
  console.log(`FAIL  ${checks - failures}/${checks} 项通过：发布组合锁的判定口径不可信，先修 scripts/compat-lock.mjs`)
  process.exit(1)
}
console.log(`PASS  ${checks} 项全部通过：锁的通过/拦下口径都可复现`)
process.exit(0)
