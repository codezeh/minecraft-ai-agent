#!/usr/bin/env node
/**
 * R8 P2-8 离线回归 —— "设置页新增白名单玩家后保存无效"。
 *
 * 缺陷原貌（web/src/views/SettingsView.vue）：
 *   `syncFromServer()` 用 `Object.assign(form.network, d.network)` 同步服务端快照。
 *   Object.assign 是**浅拷贝** ⇒ `form.network.players` 与"比较基准" `d.network.players`
 *   是**同一个数组**。用户点「添加玩家」执行 `form.network.players.push(name)` 时，
 *   基准数组被一起改掉 ⇒ `diffOf('network')` 逐键 JSON 比较两边完全相同 ⇒
 *   判定"没变化" ⇒ `save()` 里 `if (!Object.keys(patch).length) return` 直接返回，
 *   **PUT 根本没发出**（就算发出 patch 也是 {}）⇒ 界面显示已添加、服务端白名单没更新、
 *   刷新页面后玩家消失。
 *
 * 修复口径（design 冻结）：表单同步与 patch 计算抽成纯模块
 *   `web/src/stores/config-patch.ts`，其中 `syncNetworkForm` 对 players 做**复制**，
 *   表单与基准从此互相独立；`diffGroup` 只保留真正的差异键。
 *
 * ★ 这份断言怎么"变红"：同一套断言跑两个变体 ——
 *   ① real（真实源码）：必须全绿；
 *   ② mutant-share（把 `copyPlayers` 换回"直接引用 src.players"= 修复前的共享数组）：
 *      "新增玩家后 patch 含该玩家"等断言必须红，而"没有改动时 patch 为空"必须仍绿
 *      （证明断言是逐条有效的，不是一删全红）。
 *
 * 用法：node web/scripts/config-patch-unit.mjs（仓库根或 web/ 下都行）
 * 输出：PASS/FAIL 逐条；全过退出码 0，否则 1。
 */
import { loadVariant, createReporter, WEB_ROOT } from './lib/source-variant.mjs'
import fs from 'node:fs'
import path from 'node:path'

const ENTRY = 'src/stores/config-patch.ts'
/** 变异体：把"复制"换回"共享引用"（= P2-8 修复前的实际行为）。 */
const MUT_SHARE = 'mutant-share'

/** 服务端快照（network 组）的典型内容。 */
function makeBase() {
  return {
    bind: 'localhost',
    nic: '',
    whiteList: true,
    enforceWhiteList: true,
    onlineMode: false,
    players: ['alice'],
  }
}

/** 空表单（与服务端同步前的初始状态）。 */
function makeForm() {
  return {
    bind: 'localhost',
    nic: '',
    whiteList: true,
    enforceWhiteList: true,
    onlineMode: false,
    players: [],
  }
}

/**
 * 跑一套断言。
 * @param {object} mod  config-patch 模块
 * @param {string} tag  变体名
 */
function run(mod, tag, check) {
  // ── 1. 同步：players 必须是新数组（不与基准共享引用） ──
  {
    const base = makeBase()
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    check(tag, '同步后表单 players 与基准不是同一个数组（复制，不是共享引用）',
      form.players !== base.players, `→ same=${form.players === base.players}`)
    check(tag, '同步后内容一致', JSON.stringify(form.players) === JSON.stringify(['alice']),
      `→ ${JSON.stringify(form.players)}`)
  }

  // ── 2. 核心：新增一个玩家 ⇒ patch 必须包含该玩家 ──
  {
    const base = makeBase()
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    form.players.push('bob')
    const patch = mod.diffGroup(form, base)
    const players = patch.players
    check(tag, '新增玩家 ⇒ patch 含 players 键（不是空对象）',
      Object.prototype.hasOwnProperty.call(patch, 'players'), `→ ${JSON.stringify(patch)}`)
    check(tag, '新增玩家 ⇒ patch.players 里有 bob',
      Array.isArray(players) && players.includes('bob'), `→ ${JSON.stringify(players)}`)
    check(tag, '新增玩家 ⇒ patch.players 保留原有 alice',
      Array.isArray(players) && players.includes('alice'), `→ ${JSON.stringify(players)}`)
    check(tag, '新增玩家 ⇒ patch 只有 players 一个键（没把没改的键一起重写）',
      Object.keys(patch).length === 1, `→ keys=${Object.keys(patch).join(',') || '(空)'}`)
    // 对照：基准本身必须没被改（这就是"服务端为什么没更新"的直接证据）
    check(tag, '基准里的 players 没有被表单的 push 污染（仍是 [alice]）',
      JSON.stringify(base.players) === JSON.stringify(['alice']), `→ ${JSON.stringify(base.players)}`)
  }

  // ── 3. 没有改动 ⇒ patch 为空（不许"点一次保存重写整个文件"） ──
  {
    const base = makeBase()
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    const patch = mod.diffGroup(form, base)
    check(tag, '未做任何修改 ⇒ patch 是空对象', Object.keys(patch).length === 0,
      `→ ${JSON.stringify(patch)}`)
  }

  // ── 4. 删除玩家同样要进 patch ──
  {
    const base = makeBase()
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    form.players = form.players.filter((p) => p !== 'alice')
    const patch = mod.diffGroup(form, base)
    check(tag, '删除玩家 ⇒ patch.players 为空数组',
      Array.isArray(patch.players) && patch.players.length === 0, `→ ${JSON.stringify(patch.players)}`)
  }

  // ── 5. 非白名单字段的改动仍然只报本键 ──
  {
    const base = makeBase()
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    form.whiteList = false
    const patch = mod.diffGroup(form, base)
    check(tag, '只改 whiteList ⇒ patch 只有 whiteList',
      Object.keys(patch).length === 1 && patch.whiteList === false, `→ ${JSON.stringify(patch)}`)
  }

  // ── 6. 脏数据归一：null/空串/数字一律不带进表单（否则界面上出现删不掉的行） ──
  {
    const base = { ...makeBase(), players: [' alice ', '', 'bob', null, 7] }
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    check(tag, '脏 players 被归一成合法名字数组',
      JSON.stringify(form.players) === JSON.stringify(['alice', 'bob']), `→ ${JSON.stringify(form.players)}`)
    // 归一后与"原始脏数据"确实不同 ⇒ patch 会带上清洗后的列表。
    // 这是**有意**的：手改配置留下的脏值在下一次保存时被顺手修好，而不是永远留在文件里。
    const patch = mod.diffGroup(form, base)
    check(tag, '脏数据归一后 patch 带的是清洗过的列表（不是原样的脏值）',
      JSON.stringify(patch.players) === JSON.stringify(['alice', 'bob']), `→ ${JSON.stringify(patch.players)}`)
  }

  // ── 7. 旧配置完全没有 players 段 ⇒ 空数组，而且能和"用户第一次添加"比出差异 ──
  {
    const base = { ...makeBase(), players: undefined }
    const form = makeForm()
    mod.syncNetworkForm(form, base)
    check(tag, 'players 缺失 ⇒ 表单是空数组（不是 undefined）',
      Array.isArray(form.players) && form.players.length === 0)
    form.players.push('carol')
    const patch = mod.diffGroup(form, base)
    check(tag, '原配置没有白名单 ⇒ 第一次添加也能进 patch',
      Array.isArray(patch.players) && patch.players.includes('carol'), `→ ${JSON.stringify(patch)}`)
  }
}

// ══════════════════════════════════════════════════════════════
// 视图层源码契约：确认页面真的走这条纯逻辑（否则纯模块再对也没用）
// ══════════════════════════════════════════════════════════════
function runSourceContract(check) {
  const tag = 'source'
  const view = fs.readFileSync(path.join(WEB_ROOT, 'src/views/SettingsView.vue'), 'utf8')
  const code = view
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  check(tag, 'SettingsView 使用 syncNetworkForm 同步 network 组', /syncNetworkForm\s*\(/.test(code))
  check(tag, 'SettingsView 使用 diffGroup 计算 patch', /diffGroup\s*\(/.test(code))
  check(tag, 'SettingsView 不再对 network 用 Object.assign（浅拷贝 = 共享 players）',
    !/Object\.assign\s*\(\s*form\.network/.test(code))
  check(tag, 'SettingsView 的 addPlayer 仍是 push 到 form.network.players',
    /form\.network\.players\.push\s*\(/.test(code))
}

// ══════════════════════════════════════════════════════════════
const rep = createReporter()
rep.setStrict(['real', 'source'])

// 真实源码
run(await loadVariant({ entry: ENTRY, tag: 'real' }), 'real', rep.check)
runSourceContract(rep.check)
rep.requireAll('real')
rep.requireAll('source')

// 变异体：把"复制"换回"直接引用"（= P2-8 修复前 Object.assign 的实际效果）
const mutShare = await loadVariant({
  entry: ENTRY,
  tag: MUT_SHARE,
  transform: (src) => {
    const from = 'form.players = copyPlayers(src.players)'
    if (!src.includes(from)) throw new Error('变异体改写失败：没找到 copyPlayers 赋值行')
    return src.replace(from, 'form.players = (src.players ?? []) as string[]')
  },
})
run(mutShare, MUT_SHARE, rep.check)
rep.requireRed(MUT_SHARE, [
  '同步后表单 players 与基准不是同一个数组（复制，不是共享引用）',
  '新增玩家 ⇒ patch 含 players 键（不是空对象）',
  '新增玩家 ⇒ patch.players 里有 bob',
  '新增玩家 ⇒ patch.players 保留原有 alice',
  '基准里的 players 没有被表单的 push 污染（仍是 [alice]）',
  '脏 players 被归一成合法名字数组',
])
rep.requireGreen(MUT_SHARE, [
  '未做任何修改 ⇒ patch 是空对象',
  '只改 whiteList ⇒ patch 只有 whiteList',
])

rep.done('P2-8 白名单 patch 单测')
