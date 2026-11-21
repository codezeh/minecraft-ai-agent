#!/usr/bin/env node
/**
 * t5 离线回归 —— 「和 AI 队友一起过第一夜」面板**读作业状态**的纯逻辑。
 *
 * 被钉住的东西（全部在 `web/src/api/first-night-core.mjs`，组件只摆 DOM）：
 *   ① t4 的五个作业状态 → 中文 + 色调（不新增状态、不新增颜色）；
 *   ② `strat_first_night` 的父单/子单识别（`skill='first_night'` + `parentId`），顺序 = 她的做事顺序；
 *   ③ 进度只数 `done` 的子单（卡住/失败/取消不进分子 —— 进度不许虚高）；
 *   ④ 失败码 → 三类**必须**说成「队友在请求协助」：缺工具 / 路走不通 / 你不在身边；
 *      被打断**不是**求助；未知码照实显示原始码，不静默吞掉。
 *
 * ★ 这份断言怎么"变红"（两个变异体，见本轮 `loadVariant` 的 transform）：
 *   · mutant-noassist：把 `ASSIST_KINDS` 清空 ⇒ "缺工具/寻路/玩家不在要算请求协助"必须红，
 *     而"被打断不算协助"必须仍绿（证明断言逐条有效，不是一删全红）；
 *   · mutant-noskill：`findNightParent` 不看 `skill==='first_night'` ⇒ 父单/子单/进度必须红。
 *
 * 用法：node web/scripts/first-night-core-unit.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { loadVariant, createReporter, WEB_ROOT } from './lib/source-variant.mjs'

const ENTRY = 'src/api/first-night-core.ts'

/** 一份**真实形状**的任务板：父单 + 两张已完成：一张在跑：一张卡住（缺工具）。 */
function boardFixture() {
  return [
    { id: 'j-parent', skill: 'first_night', state: 'running', createdAt: 100, args: { maxJobs: 12 }, assignee: '小沐' },
    { id: 'j-wood', parentId: 'j-parent', skill: 'obtain', state: 'done', createdAt: 110, args: { item: 'oak_log', count: 8 }, why: '第一夜要先有木头', progress: { count: 8, want: 8 } },
    { id: 'j-table', parentId: 'j-parent', skill: 'obtain', state: 'done', createdAt: 120, args: { item: 'crafting_table', count: 1 } },
    { id: 'j-pick', parentId: 'j-parent', skill: 'obtain', state: 'running', createdAt: 130, args: { item: 'wooden_pickaxe', count: 1 } },
    {
      id: 'j-stone', parentId: 'j-parent', skill: 'obtain', state: 'blocked', createdAt: 140,
      args: { item: 'stone_pickaxe', count: 1 },
      result: { ok: false, code: 'NO_TOOL', message: '需要木镐才能挖石头' },
    },
    // 孙子单：`obtain` 自己拆出来的，**不是**第一夜的步骤，不许进步骤列表
    { id: 'j-grand', parentId: 'j-pick', skill: 'craft', state: 'done', createdAt: 135, args: { item: 'oak_planks' } },
    // 上一夜的旧父单（更老）：取新的那张
    { id: 'j-parent-old', skill: 'first_night', state: 'done', createdAt: 10, args: {}, parentId: null },
    // 同一只 bot 的**别的**顶层单（更新）：它不是第一夜，不许被当成父单
    { id: 'j-other', skill: 'collect', state: 'done', createdAt: 200, args: { block: 'oak_log' } },
  ]
}

function panelFixture() {
  return [
    { id: 'job-a', agent: '小沐', message: '!do("first_night", "")', state: 'running', createdAt: 1000, attempt: 1 },
    { id: 'job-b', agent: '小沐', message: '!collectBlocks("oak_log", 8)', state: 'succeeded', createdAt: 900 },
    { id: 'job-c', agent: '小沐', message: '!do("first_night", "")', state: 'accepted', createdAt: 1200, attempt: 2, retryOf: 'job-a' },
  ]
}

function run(mod, tag, check) {
  const {
    PANEL_STATE, PANEL_TERMINAL, panelStateLabel, panelStateTone, isPanelTerminal,
    boardStateLabel, boardStateTone, stepTitle,
    findNightParent, nightSteps, progressOf, stepProgressText,
    classifyFailure, describeBoardJob, describePanelJob, pickNightJob, summarizeNight,
    describeSettlement, describeStop, SETTLED_BY,
    FIRST_NIGHT_COMMAND, FIRST_NIGHT_SKILL,
  } = mod

  // ── A. 命令串与技能名（改了就等于换了玩法，必须显式） ──
  check(tag, 'A1 一键命令是 !do("first_night", "")', FIRST_NIGHT_COMMAND === '!do("first_night", "")')
  check(tag, 'A2 技能名是 first_night', FIRST_NIGHT_SKILL === 'first_night')

  // ── B. 面板作业五态 → 中文 + 色调（色调只能落在既有 .badge/.tag 类上） ──
  const TONES = new Set(['ok', 'bad', 'warn', 'info', 'act', 'plain'])
  check(tag, 'B1 accepted = 已接单', panelStateLabel(PANEL_STATE.ACCEPTED) === '已接单')
  check(tag, 'B2 running = 执行中', panelStateLabel(PANEL_STATE.RUNNING) === '执行中')
  check(tag, 'B3 succeeded = 成功', panelStateLabel('succeeded') === '成功')
  check(tag, 'B4 failed = 失败', panelStateLabel('failed') === '失败')
  check(tag, 'B5 cancelled = 已停止', panelStateLabel('cancelled') === '已停止')
  check(tag, 'B6 五态色调都在既有集合里',
    ['accepted', 'running', 'succeeded', 'failed', 'cancelled'].every((s) => TONES.has(panelStateTone(s))))
  check(tag, 'B7 终态判定', ['succeeded', 'failed', 'cancelled'].every(isPanelTerminal)
    && !isPanelTerminal('running') && !isPanelTerminal('accepted'))
  check(tag, 'B8 终态集合就三个', PANEL_TERMINAL.length === 3)

  // ── C. 板上单状态 ──
  check(tag, 'C1 blocked = 卡住了（不是"失败"）', boardStateLabel('blocked') === '卡住了')
  check(tag, 'C2 done = 完成', boardStateLabel('done') === '完成')
  check(tag, 'C3 未知状态原样显示（不吞）', boardStateLabel('weird') === 'weird')

  // ── D. 步骤标题（顺序是 04 §6.3 的那串） ──
  check(tag, 'D1 obtain oak_log = 找木头', stepTitle({ skill: 'obtain', args: { item: 'oak_log' } }) === '找木头')
  check(tag, 'D2 obtain crafting_table = 做工作台', stepTitle({ skill: 'obtain', args: { item: 'crafting_table' } }) === '做工作台')
  check(tag, 'D3 obtain wooden_pickaxe = 做木镐', stepTitle({ skill: 'obtain', args: { item: 'wooden_pickaxe' } }) === '做木镐')
  check(tag, 'D4 obtain stone_pickaxe = 做石镐', stepTitle({ skill: 'obtain', args: { item: 'stone_pickaxe' } }) === '做石镐')
  check(tag, 'D5 shelter = 搭庇护所', stepTitle({ skill: 'shelter', args: {} }) === '搭庇护所')
  check(tag, 'D6 sleep = 睡一觉', stepTitle({ skill: 'sleep', args: {} }) === '睡一觉')
  check(tag, 'D7 eat = 吃饱', stepTitle({ skill: 'eat', args: {} }) === '吃饱')
  check(tag, 'D8 不认识的物品退回 skill：item（不猜）',
    stepTitle({ skill: 'obtain', args: { item: 'iron_ore' } }) === '去弄到：iron_ore')

  // ── E. 父单识别：父单 ≠ 子单 ≠ 孙子单，且取最新那张 ──
  const board = boardFixture()
  const parent = findNightParent(board)
  check(tag, 'E1 父单是最新那张 first_night', parent?.id === 'j-parent')
  check(tag, 'E2 没有 first_night 时返回 null', findNightParent([{ id: 'x', skill: 'obtain' }]) === null)

  // ── F. 步骤 = 直接子单，按创建时间排序，孙子单不算 ──
  const steps = nightSteps(board, parent.id)
  check(tag, 'F1 只取直接子单（4 张）', steps.length === 4)
  check(tag, 'F2 顺序 = 她的做事顺序', steps.map((s) => s.id).join(',') === 'j-wood,j-table,j-pick,j-stone')
  check(tag, 'F3 孙子单不进步骤', !steps.some((s) => s.id === 'j-grand'))

  // ── G. 进度：只数 done（卡住的不许算做到） ──
  const prog = progressOf(steps)
  check(tag, 'G1 进度 2/4（running/blocked 都不进分子）', prog.done === 2 && prog.total === 4 && prog.text === '2/4')
  check(tag, 'G2 没有子单时进度是空（不是 0/0）', progressOf([]).text === '')
  check(tag, 'G3 子单进度读 board 的 progress{count,want}',
    stepProgressText({ progress: { count: 3, want: 8 } }) === '已采集 3/8')
  check(tag, 'G4 没有进度就不编', stepProgressText({}) === '')

  // ── H. 三类"请求协助" + 一个"被打断"的反例（需求 3） ──
  check(tag, 'H1 NO_TOOL = 缺工具，要请求协助',
    classifyFailure('NO_TOOL', '没有镐').kind === 'tool' && classifyFailure('NO_TOOL').assistance === true)
  check(tag, 'H2 NO_ITEM 也算缺材料',
    classifyFailure('NO_ITEM', '料不够').assistance === true)
  check(tag, 'H3 NO_PATH = 路走不通',
    classifyFailure('NO_PATH', '没有可走的路').kind === 'path' && classifyFailure('NO_PATH').assistance === true)
  check(tag, 'H4 STUCK / TIMEOUT 都算寻路卡住',
    classifyFailure('STUCK').kind === 'path' && classifyFailure('TIMEOUT').assistance === true)
  check(tag, 'H5 NO_TARGET + "找不到玩家" = 玩家不在身边',
    classifyFailure('NO_TARGET', '找不到玩家 小明').kind === 'player'
    && classifyFailure('NO_TARGET', '找不到玩家 小明').assistance === true)
  check(tag, 'H6 NO_TARGET + "附近没有目标方块" 不冒充玩家问题',
    classifyFailure('NO_TARGET', '附近没有方块').kind !== 'player')
  check(tag, 'H7 INTERRUPTED 不是求助（是玩家自己按了停）',
    classifyFailure('INTERRUPTED').kind === 'interrupted' && classifyFailure('INTERRUPTED').assistance === false)
  check(tag, 'H8 没有码时按文字兜底（缺工具/寻路/离开）',
    classifyFailure('', '缺工具：先做木镐').kind === 'tool'
    && classifyFailure('', '寻路失败 过不去').kind === 'path'
    && classifyFailure('', '玩家离开了').kind === 'player')
  check(tag, 'H9 两者都没有 → other，且**不**算求助',
    classifyFailure('', '').kind === 'other' && classifyFailure('', '').assistance === false)

  // ── I. 子单视图：卡住那张要能直接画成"请求协助" ──
  const blocked = describeBoardJob(board.find((j) => j.id === 'j-stone'))
  check(tag, 'I1 卡住的子单 assistance=true', blocked.assistance === true)
  check(tag, 'I2 求助文案带步骤名 + 原因', /做石镐/.test(blocked.assistText) && /缺工具/.test(blocked.assistText))
  check(tag, 'I3 原始码不丢（NO_TOOL 可见）', /NO_TOOL/.test(blocked.reason))
  check(tag, 'I4 卡住的子单可以放回 ready 重试', blocked.canRetry === true)
  const doneStep = describeBoardJob(board.find((j) => j.id === 'j-wood'))
  check(tag, 'I5 完成的子单不算求助', doneStep.assistance === false && doneStep.canRetry === false)
  check(tag, 'I6 完成的子单保留采集进度', doneStep.detail === '已采集 8/8')

  // ── M. t9 的 settledBy 取值集合（**没有 reply**）与纯判据函数 ──
  check(tag, 'M1 settledBy 取值集合就是 t9 那七个（无 reply）',
    JSON.stringify(Object.values(SETTLED_BY).sort())
      === JSON.stringify(['action', 'action-missing', 'cancel', 'command', 'error', 'not-executed', 'unexecuted']))
  check(tag, 'M2 集合里不含 reply', !Object.values(SETTLED_BY).includes('reply'))
  check(tag, 'M3 describeSettlement 认 executed=true ⇒ 真执行',
    describeSettlement({ state: 'succeeded', settledBy: 'command', executed: true }).kind === 'executed')
  check(tag, 'M4 describeSettlement 认 unexecuted（即使 state=failed 也要说出原因）',
    describeSettlement({ state: 'failed', settledBy: 'unexecuted' }).kind === 'unexecuted')
  check(tag, 'M5 describeSettlement 认 action-missing 且标 executed=true（她确实动过）',
    describeSettlement({ state: 'failed', settledBy: 'action-missing' }).executed === true)
  check(tag, 'M6 describeSettlement 对 running/accepted 是 pending（不编结算）',
    describeSettlement({ state: 'running' }).kind === 'pending' && describeSettlement({ state: 'accepted' }).kind === 'pending'
    && describeSettlement({ state: 'accepted' }).hint === '')
  check(tag, 'M7 describeStop: stillExecuting=true ⇒ pending 且文案含"还在收尾"',
    describeStop({ stillExecuting: true }).pending === true && /还在收尾/.test(describeStop({ stillExecuting: true }).text))
  check(tag, 'M8 describeStop: 没有回执 ⇒ 空文案（不编）',
    describeStop(null).pending === false && describeStop(null).text === '')

  // ── J. 面板作业视图 ──
  const pAccepted = describePanelJob({ id: 'x', state: 'accepted' })
  check(tag, 'J1 接单态 = 已接单 / info', pAccepted.label === '已接单' && pAccepted.tone === 'info')
  const pFailed = describePanelJob({ id: 'y', state: 'failed', reason: 'NO_PATH: 过不去' })
  check(tag, 'J2 失败态把原因原样带出来', pFailed.tone === 'bad' && /NO_PATH/.test(pFailed.reason))
  check(tag, 'J3 失败原因属于三类 ⇒ 也要说"请求协助"', pFailed.assistance === true)
  const pStop = describePanelJob({ id: 'z', state: 'cancelled', reason: '面板停止' })
  check(tag, 'J4 停止态不冒充求助', pStop.label === '已停止' && pStop.assistance === false)
  // ★ t11：t9 之后 `succeeded` **只表示真执行过**；"只回了一句话" 变成 failed+unexecuted。
  const pDone = describePanelJob({ id: 'w', state: 'succeeded', settledBy: 'action', executed: true, executedLabel: 'action:do:first_night' })
  check(tag, 'J5 真执行完 = 成功 + 说"她真的执行了"（不再有"只回了一句话"的降级文案）',
    pDone.label === '成功' && pDone.settlement.kind === 'executed' && pDone.settlement.executed === true
    && /真的执行/.test(pDone.settlement.hint) && !/回了一句话就结束/.test(pDone.settlement.hint))

  // 三条 t9 新分支（需求 3 的"三种情况"）
  const pUnexec = describePanelJob({
    id: 'u1', state: 'failed', settledBy: 'unexecuted',
    reason: '这条指令没有执行：面板发出去了，但她没有调用对应命令（可能被权限拒绝，或她只回了一句话）',
  })
  check(tag, 'J6 未执行（failed+unexecuted）= 说清"没有真做"并把服务端原因透出',
    pUnexec.settlement.kind === 'unexecuted' && pUnexec.settlement.executed === false
    && /没有真做/.test(pUnexec.settlement.hint) && /没有调用对应命令/.test(pUnexec.reason))
  const pMissing = describePanelJob({
    id: 'u2', state: 'failed', settledBy: 'action-missing',
    reason: '动作已结束但没有报告结果（action:do:first_night），可能异常退出',
  })
  check(tag, 'J7 执行过但动作不在了（failed+action-missing）= 说清"结果不可信"',
    pMissing.settlement.kind === 'action-missing' && pMissing.settlement.executed === true
    && /不可信/.test(pMissing.settlement.hint) && /没有报告结果/.test(pMissing.reason))
  const pNotExec = describePanelJob({ id: 'u3', state: 'failed', settledBy: 'not-executed', reason: '这条指令没有真正执行（未进入任何动作）' })
  check(tag, 'J8 调了命令但没进动作（failed+not-executed）= 不能算成功',
    pNotExec.settlement.kind === 'not-executed' && pNotExec.settlement.executed === false
    && /没有进入任何动作/.test(pNotExec.settlement.hint))

  // ★ t11：`job:stop` 的 stillExecuting —— 绝不能显示成"已停止"
  const pStopping = describePanelJob({ id: 's1', state: 'cancelled', reason: '面板停止' }, { interrupted: true, actionWasRunning: true, stillExecuting: true })
  check(tag, 'J9 stillExecuting ⇒ 徽章是"停止中（还在收尾）"，**不是**"已停止"',
    pStopping.label !== '已停止' && /收尾/.test(pStopping.label) && pStopping.stop.pending === true
    && /停止请求已发出/.test(pStopping.stop.text) && /还在收尾/.test(pStopping.stop.text))
  const pStopped = describePanelJob({ id: 's2', state: 'cancelled', reason: '面板停止' }, { interrupted: true, actionWasRunning: true, stillExecuting: false })
  check(tag, 'J10 真的停稳了 ⇒ 才说"已停止"',
    pStopped.label === '已停止' && pStopped.stop.pending === false && /已停止/.test(pStopped.stop.text))
  const pNoAction = describePanelJob({ id: 's3', state: 'cancelled' }, { interrupted: false, actionWasRunning: false, stillExecuting: false })
  check(tag, 'J11 按下去时没有在跑的动作 ⇒ 如实说"没有可停的"',
    pNoAction.stop.pending === false && /没有在跑的动作/.test(pNoAction.stop.text))
  check(tag, 'J12 没有停止回执时不编停止文案',
    describePanelJob({ id: 's4', state: 'running' }).stop.pending === false
    && describePanelJob({ id: 's4', state: 'running' }).stop.text === '')
  const pProg = describePanelJob({ id: 'v', state: 'running', progress: { done: 2, total: 4, label: 'collectBlocks' } })
  check(tag, 'J6 面板作业自带的进度可显示（2/4）', pProg.progressText === '2/4（collectBlocks）')

  // ── K. 挑"第一夜"那条作业（重试会开新作业，取最新） ──
  const panels = panelFixture()
  check(tag, 'K1 挑最新一条 first_night 作业', pickNightJob(panels)?.id === 'job-c')
  check(tag, 'K2 普通指令不被当成第一夜', pickNightJob([panels[1]]) === null)

  // ── L. 合成视图：进度、求助列表、是否在跑、是否全完成 ──
  const summary = summarizeNight({ panelJobs: panels, boardJobs: board })
  check(tag, 'L1 拿到作业与父单', summary.job?.id === 'job-c' && summary.parent?.id === 'j-parent')
  check(tag, 'L2 进度用子单的真实 2/4', summary.progressText === '2/4')
  check(tag, 'L3 求助列表里有"做石镐"', summary.assistance.some((a) => /做石镐/.test(a)))
  check(tag, 'L4 有作业在飞 ⇒ running', summary.running === true)
  check(tag, 'L5 还没全完成', summary.allDone === false)
  const allDoneBoard = board.map((j) => (j.id === 'j-parent' ? { ...j, state: 'done' } : { ...j, state: 'done' }))
  const allDone = summarizeNight({ panelJobs: [{ id: 'q', message: FIRST_NIGHT_COMMAND, state: 'succeeded', createdAt: 5 }], boardJobs: allDoneBoard })
  check(tag, 'L6 子单全 done ⇒ allDone', allDone.allDone === true && allDone.running === false)
  const empty = summarizeNight({ panelJobs: [], boardJobs: [] })
  check(tag, 'L7 什么都没有时不编数据', empty.job === null && empty.parent === null && empty.progressText === '')
  const withStop = summarizeNight({
    panelJobs: [{ id: 'q2', message: FIRST_NIGHT_COMMAND, state: 'cancelled', createdAt: 7 }],
    boardJobs: board,
    stopAck: { interrupted: true, actionWasRunning: true, stillExecuting: true },
  })
  check(tag, 'L8 合成视图把 stillExecuting 透到徽章（仍不显示"已停止"）',
    withStop.stop.pending === true && withStop.jobView.label !== '已停止')
}

const report = createReporter()
report.setStrict(['real'])

const real = await loadVariant({ entry: ENTRY, tag: 'real' })
run(real, 'real', report.check)
report.requireAll('real')

// 变异体 ①：清空 ASSIST_KINDS ⇒ "请求协助"的三条断言必须红
const noAssist = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-noassist',
  // 把"需要玩家出手的三类"清空 = 回到"所有失败都只是失败"的旧读法
  transform: (src) => src.replace(
    /const ASSIST_KINDS = new Set<string>\(\[[^\]]*\]\);/,
    'const ASSIST_KINDS = new Set<string>();',
  ),
})
run(noAssist, 'mutant-noassist', report.check)
report.requireRed('mutant-noassist', [
  'H1 NO_TOOL = 缺工具，要请求协助',
  'H3 NO_PATH = 路走不通',
  'H5 NO_TARGET + "找不到玩家" = 玩家不在身边',
])
report.requireGreen('mutant-noassist', [
  'H7 INTERRUPTED 不是求助（是玩家自己按了停）',
  'J4 停止态不冒充求助',
])

// 变异体 ②：父单识别不看 skill ⇒ 父单/子单/进度必须红
const noSkill = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-noskill',
  // 父单识别不看 skill = 任何顶层单都可能被当成"第一夜"（旧式的宽松匹配）
  transform: (src) => src.replace('&& j.skill === FIRST_NIGHT_SKILL', ''),
})
run(noSkill, 'mutant-noskill', report.check)
report.requireRed('mutant-noskill', [
  'E1 父单是最新那张 first_night',
])

// ── 源码守卫：那条**死判据**不许回来（`settledBy === 'reply'` 在新契约里永不存在）──
{
  const src = fs.readFileSync(path.join(WEB_ROOT, ENTRY), 'utf8')
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 注释里说明"reply 已被删除"是允许的
    .replace(/^\s*\/\/.*$/gm, '')
  report.check('source', 'S1 代码里没有 settledBy === \'reply\' 这类死判据',
    !/settledBy\s*===?\s*['"]reply['"]/.test(code) && !/settledBy:\s*['"]reply['"]/.test(code))
  report.check('source', 'S2 判定改用 executed / 新取值集合',
    /executed/.test(code) && /UNEXECUTED/.test(code) && /ACTION_MISSING/.test(code))
  report.requireAll('source')
}

// 变异体 ③：删掉 `unexecuted` 分支（回到"failed 只是 failed、说不出为什么"的旧读法）
const noUnexecuted = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-no-unexecuted',
  transform: (src) => src.replace(
    /^\s*if \(by === SETTLED_BY\.UNEXECUTED\)[^\n]*\n/m,
    '',
  ),
})
run(noUnexecuted, 'mutant-no-unexecuted', report.check)
report.requireRed('mutant-no-unexecuted', [
  'J6 未执行（failed+unexecuted）= 说清"没有真做"并把服务端原因透出',
  'M4 describeSettlement 认 unexecuted（即使 state=failed 也要说出原因）',
])
report.requireGreen('mutant-no-unexecuted', [
  'J7 执行过但动作不在了（failed+action-missing）= 说清"结果不可信"',
  'J9 stillExecuting ⇒ 徽章是"停止中（还在收尾）"，**不是**"已停止"',
])

// 变异体 ④：忽略 stillExecuting ⇒ 又会把"还在收尾"说成"已停止"（= 用户抱怨的那个假象）
const ignoreStill = await loadVariant({
  entry: ENTRY,
  tag: 'mutant-ignore-still',
  transform: (src) => src.replace('if (ack.stillExecuting === true) {', 'if (false) {'),
})
run(ignoreStill, 'mutant-ignore-still', report.check)
report.requireRed('mutant-ignore-still', [
  'J9 stillExecuting ⇒ 徽章是"停止中（还在收尾）"，**不是**"已停止"',
  'M7 describeStop: stillExecuting=true ⇒ pending 且文案含"还在收尾"',
])
report.requireGreen('mutant-ignore-still', [
  'J10 真的停稳了 ⇒ 才说"已停止"',
])

report.done('t5 first-night-core')
