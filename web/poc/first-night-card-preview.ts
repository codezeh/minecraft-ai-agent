/**
 * t5 截图夹具：挂**真实**的 `components/FirstNightCard.vue`，喂 t4/t5 形状的假数据。
 *
 * 为什么要有它：没有 mindserver + 真 bot 的离线环境里，也要能证明
 *   ① 接单 → 执行中 → 结果 三种状态**真的画得出来**；
 *   ② 失败原因（缺工具/寻路/玩家不在）显示成「队友在请求协助」；
 *   ③ 停止 / 重试 按钮在同一处、状态联动正确。
 * 数据形状照抄后端：`panel_job_server.js` 的 WIRE_FIELDS 与 `board:list` 的返回。
 *
 * 用法：`npm run dev` 后打开 /poc/first-night-card-preview.html?state=running|failed|stopped|done
 */
import { createApp, h } from 'vue'
import '../src/styles/tokens.css'
import FirstNightCard from '../src/components/FirstNightCard.vue'
import { store } from '../src/stores/agents'
import { night, initNight } from '../src/stores/board'

const AGENT = '小沐'
const q = new URLSearchParams(location.search)
const mode = q.get('state') || 'running'

// ── 假装"面板连着、她在游戏里"（组件据此决定按钮可不可点）──
store.connected = true
store.agentsStale = false
store.agents = [{ name: AGENT, in_game: true, index: 0 } as any]
store.current = AGENT

// ── 面板作业（t4）：state 决定"接单/执行中/结果" ──
const PANEL: Record<string, any[]> = {
  // 「已接单」：ack 刚回来、调度器还没领到第一张子单（这是"接单"那一格）
  accepted: [{
    id: 'job-m3k9-0d11aa', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'accepted', attempt: 1, createdAt: Date.now() - 900,
  }],
  running: [{
    id: 'job-m3k9-8f2a1c', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'running', attempt: 1, createdAt: Date.now() - 40_000, startedAt: Date.now() - 39_000,
  }],
  failed: [{
    id: 'job-m3k9-5b7d20', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'failed', attempt: 1, createdAt: Date.now() - 180_000,
    reason: 'NO_PATH: 到不了那棵树，绕了三圈还在原地',
    endedAt: Date.now() - 20_000,
  }],
  stopped: [{
    id: 'job-m3k9-7c1b33', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'cancelled', attempt: 2, createdAt: Date.now() - 90_000,
    reason: '面板停止', endedAt: Date.now() - 60_000,
    previousFailure: { state: 'failed', reason: 'NO_TOOL: 需要木镐才能挖石头' },
  }],
  // ★ t11：t9 之后 succeeded 只表示"真执行过"，settledBy 是 action/command（**没有 reply**）
  done: [{
    id: 'job-m3k9-2a4e55', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'succeeded', attempt: 1, createdAt: Date.now() - 600_000,
    detail: '执行完成', settledBy: 'action', executed: true,
    executedAt: Date.now() - 600_000 + 800, executedLabel: 'action:do:first_night',
    endedAt: Date.now() - 120_000,
  }],
  // ★ t11 三种新情况 ①：面板发出去了，但她没调用命令（failed + unexecuted）
  unexecuted: [{
    id: 'job-m3k9-4e77b1', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'failed', attempt: 1, createdAt: Date.now() - 30_000, endedAt: Date.now() - 25_000,
    settledBy: 'unexecuted', executed: false,
    reason: '这条指令没有执行：面板发出去了，但她没有调用对应命令（可能被权限拒绝，或她只回了一句话）',
  }],
  // ★ t11 三种新情况 ②：执行过，但动作不在了却没人报结果（failed + action-missing）
  'action-missing': [{
    id: 'job-m3k9-9a03fd', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'failed', attempt: 1, createdAt: Date.now() - 200_000, endedAt: Date.now() - 170_000,
    settledBy: 'action-missing', executed: true,
    executedAt: Date.now() - 190_000, executedLabel: 'action:do:first_night',
    reason: '动作已结束但没有报告结果（action:do:first_night），可能异常退出',
  }],
  // ★ t11 第三种：按了停止，但服务端说 stillExecuting=true（她还在收尾）
  stopping: [{
    id: 'job-m3k9-1f4c6d', agent: AGENT, command: '!do', message: '!do("first_night", "")',
    state: 'cancelled', attempt: 1, createdAt: Date.now() - 120_000,
    settledBy: 'cancel', executed: true, executedLabel: 'action:do:first_night',
    reason: '面板停止', endedAt: Date.now() - 2_000,
  }],
}

/** 板上单：父单 + 六步子单（顺序 = planFirstNight 的顺序）。 */
function board(mode: string): any[] {
  const t0 = Date.now() - 40_000
  const parent = {
    id: 'j-parent-01', kind: 'personal', title: '第一夜生存', skill: 'first_night',
    args: { maxJobs: 12 }, why: '天黑前要能安全过夜', priority: 5, assignee: AGENT,
    state: mode === 'done' ? 'done' : 'running', createdAt: t0,
  }
  const step = (id: string, skill: string, item: string | null, state: string, extra: any = {}, i = 0) => ({
    id, parentId: 'j-parent-01', kind: 'personal', skill, args: item ? { item, count: 1 } : {},
    state, priority: 1, assignee: AGENT, createdAt: t0 + 10 + i,
    title: item ? `${skill} ${JSON.stringify({ item })}` : skill, ...extra,
  })
  if (mode === 'accepted') {
    // 刚接单：父单已建、六步都还在排队（她还没开始做）
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'ready', {}, 1),
      step('j-table', 'obtain', 'crafting_table', 'ready', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'ready', {}, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
      step('j-shelter', 'shelter', null, 'ready', {}, 5),
      step('j-eat', 'eat', null, 'ready', {}, 6),
    ]
  }
  if (mode === 'unexecuted') {
    // 她压根没开始：父单在、六步全排队（真实情况就是"什么都没发生"）
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'ready', {}, 1),
      step('j-table', 'obtain', 'crafting_table', 'ready', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'ready', {}, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
      step('j-shelter', 'shelter', null, 'ready', {}, 5),
      step('j-eat', 'eat', null, 'ready', {}, 6),
    ]
  }
  if (mode === 'action-missing') {
    // 动作层丢了结果：有些步骤做完了、有一张还在跑，后面几部还排着 —— 与"结果不可信"自洽
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'done', { progress: { count: 8, want: 8 } }, 1),
      step('j-table', 'obtain', 'crafting_table', 'done', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'running', { progress: { count: 2, want: 3 } }, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
      step('j-shelter', 'shelter', null, 'ready', {}, 5),
      step('j-eat', 'eat', null, 'ready', {}, 6),
    ]
  }
  if (mode === 'stopping') {
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'done', { progress: { count: 8, want: 8 } }, 1),
      step('j-table', 'obtain', 'crafting_table', 'done', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'running', { progress: { count: 2, want: 3 } }, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
    ]
  }
  if (mode === 'running') {
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'done', { progress: { count: 8, want: 8 } }, 1),
      step('j-table', 'obtain', 'crafting_table', 'done', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'running', { progress: { count: 1, want: 3 } }, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
      step('j-shelter', 'shelter', null, 'ready', {}, 5),
      step('j-eat', 'eat', null, 'ready', {}, 6),
    ]
  }
  if (mode === 'failed') {
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'failed', {
        progress: { count: 3, want: 8 },
        result: { ok: false, code: 'NO_PATH', message: '附近这棵树在河对岸，走不过去' },
      }, 1),
      step('j-table', 'obtain', 'crafting_table', 'blocked', { result: { ok: false, code: 'NO_ITEM', message: '缺 4 个木板' } }, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'blocked', {}, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'blocked', { result: { ok: false, code: 'NO_TOOL', message: '没有木镐就挖不了石头' } }, 4),
      step('j-shelter', 'shelter', null, 'blocked', {}, 5),
    ]
  }
  if (mode === 'stopped') {
    return [parent,
      step('j-wood', 'obtain', 'oak_log', 'done', { progress: { count: 8, want: 8 } }, 1),
      step('j-table', 'obtain', 'crafting_table', 'done', {}, 2),
      step('j-pick', 'obtain', 'wooden_pickaxe', 'paused', { result: { code: 'INTERRUPTED', message: '被面板停止' } }, 3),
      step('j-stone', 'obtain', 'stone_pickaxe', 'ready', {}, 4),
    ]
  }
  // done：六步全部完成
  return [parent,
    step('j-wood', 'obtain', 'oak_log', 'done', { progress: { count: 8, want: 8 } }, 1),
    step('j-table', 'obtain', 'crafting_table', 'done', {}, 2),
    step('j-pick', 'obtain', 'wooden_pickaxe', 'done', {}, 3),
    step('j-stone', 'obtain', 'stone_pickaxe', 'done', {}, 4),
    step('j-shelter', 'shelter', null, 'done', {}, 5),
    step('j-eat', 'eat', null, 'done', {}, 6),
  ]
}

night.agent = AGENT
night.panelJobs = PANEL[mode] ?? PANEL.running
// ★ t11：`stopping` 这一格要模拟 `job:stop` 回执 stillExecuting=true（她还在收尾）
night.stopAck = mode === 'stopping'
  ? { jobId: PANEL.stopping[0].id, interrupted: true, actionWasRunning: true, stillExecuting: true }
  : null
night.boardJobs = board(mode)
night.parentId = 'j-parent-01'
// 夹具不发请求：`refreshNight` 看到 loading 直接返回（否则会去连 8080 并把错误画出来）
night.loading = true
initNight()

// 单卡夹具（默认）；`?view=home` 时改为渲染真首页布局，见文件末尾
if (q.get('view') !== 'home') {
  createApp({
    render: () => h('div', [
      h('p', { class: 'poc-note' }, `离线夹具（没有真 bot）：state=${mode} —— 数据形状照抄 t4 的 job:* 与 board:list`),
      h(FirstNightCard),
    ]),
  }).mount('#app')
}

/* ── 可选：连**真首页布局**一起渲染（`?view=home`）─────────────────────────
 * 交付要求"首页一键玩法"，所以除了单卡夹具，还要能看见它在 `ConsoleView`
 * 真实布局里的位置（对话区与快捷指令之间）。同样只是喂假状态，组件一行没改。
 */
if (q.get('view') === 'home') {
  // 一份"她刚进服"的假全量状态（只为让 StatusCard / InventoryGrid 不是空的）
  store.states = {
    [AGENT]: {
      gameplay: {
        health: 20, hunger: 18, biome: 'plains', dimension: 'overworld',
        position: { x: 128.5, y: 71, z: -302.5 },
        timeOfDay: 11800,
      },
      action: { kind: 'idle' },
      inventory: { items: [{ name: 'oak_log', count: 8 }, { name: 'crafting_table', count: 1 }] },
      nearby: { humanPlayers: ['Steve'] },
      modes: '',
      task: null,
      store: null,
      lastFailure: null,
      sampledAt: Date.now(),
      sampleStale: false,
    } as any,
  }
  store.statesAt = Date.now()
  store.subscribed = true

  const mount = document.getElementById('app')
  if (mount) {
    mount.innerHTML = ''
    // 首页在 `.content` 里是 100% 高度；夹具给个固定高度，截图才不会被压成 0
    mount.style.height = '760px'
    mount.style.maxWidth = 'none'
    mount.style.padding = '0'
  }
  const ConsoleView = (await import('../src/views/ConsoleView.vue')).default
  createApp({ render: () => h(ConsoleView) }).mount('#app')
  document.title = '首页布局夹具（含「一起过第一夜」卡）'
}
