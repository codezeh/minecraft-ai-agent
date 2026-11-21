<script setup lang="ts">
/**
 * t5：「和 AI 队友一起过第一夜」—— 首页**一键玩法**。
 *
 * ── 这一块刻意不是"通用任务编辑器" ─────────────────────────────────────────
 *   按钮只做一件事：发**已经存在**的 `!do("first_night", "")`（后端 `strat_first_night`
 *   会自己拆成 木头→工作台→木镐→石镐→遮蔽/睡→吃饱 的子单，已满足的自动跳过）。
 *   前端不建单、不改 post 参数、不新造事件 —— 玩家点一下，剩下的交给策略。
 *
 * ── 为什么"接单 → 执行中 → 结果"能在这里看到 ─────────────────────────────
 *   ① 作业外壳来自 t4 的 `job:*`（accepted → running → succeeded/failed/cancelled，
 *      `job:changed` 推送）；停止/重试用 `job:stop` / `job:retry`（重试开**新作业**）。
 *   ② 进度与失败原因来自**板上子单**（`strat_first_night` 的真实拆单）：
 *      进度只数 `done` 的子单；卡住/失败的那一步把 `result.code` 原样显示出来。
 *   两者合一的判据全在 `api/first-night-core.ts`（有离线单测），本组件只渲染，
 *   不再自己判断"这算不算失败"。
 *
 * ── 设计语言 ──────────────────────────────────────────────────────────────
 *   只用既有 token（`--bg-panel/--bg-elev/--bg-hover/--border/--fg-dim/--fg-faint/
 *   --accent/--ok/--bad/--warn/--radius/--gap`）与既有全局类（`.panel` `.panel-title`
 *   `.badge` `.mini` `.num` `.faint` `.dim` `.spread`）。**不新增任何硬编码颜色**；
 *   尺寸沿用仓里既有刻度（1/2/4/6/8/10px 与 10–12px 字号）。
 */
import { computed, onMounted, onUnmounted, watch } from 'vue'
import { store, currentAgent } from '../stores/agents'
import {
  night, nightView, initNight, refreshNight,
  startFirstNight, stopNightJob, retryNightJob, retryNightStep, recheckStop,
  FIRST_NIGHT_COMMAND,
} from '../stores/board'
import { isPanelTerminal } from '../api/first-night-core'

/** 与 QuickCommands 同一条口径：断线 / 列表失效 / 不在游戏里 ⇒ 按钮不可点。 */
const offline = computed(() => !store.connected || store.agentsStale || !currentAgent.value?.in_game)

const view = nightView
const job = computed(() => view.value.job)
const jobView = computed(() => view.value.jobView)
const steps = computed(() => view.value.steps)
const running = computed(() => view.value.running)
const progressText = computed(() => view.value.progressText)

const canStart = computed(() => !offline.value && !night.busy && !running.value)
const canStop = computed(() => !!job.value && !isPanelTerminal(job.value.state) && !night.busy)
const canRetry = computed(() => !!job.value && isPanelTerminal(job.value.state) && !night.busy)

/** 第几次（重试会 +1）。 */
const attempt = computed(() => Number(job.value?.attempt ?? 1))

/** 上一次为什么失败（重试后仍然保留，`job:retry` 的语义）。 */
const previousFailure = computed(() => {
  const p: any = job.value?.previousFailure
  if (!p) return ''
  if (typeof p === 'string') return p
  const reason = String(p.reason ?? p.detail ?? p.message ?? '').trim()
  const state = String(p.state ?? '').trim()
  return reason || (state ? `上次结果是 ${state}` : '')
})

/**
 * 结算口径的色调：只映射到已有的 `.settle.ok/.bad/.warn/.plain`（值域来自既有 token），
 * 不新增颜色。`executed` 是好的；`unexecuted` / `action-missing` 必须显眼（红）；
 * `not-executed` 用黄（命令进了但没动作，是"这次没成"而非"她的错"）。
 */
/**
 * 什么时候需要单独一行"结算口径"：
 *   · `pending` 不写（还没结算，别编）；
 *   · `cancelled` 不写（徽章 + 停止行 + 结果行已经说清了，再写一行是噪音）。
 */
const showSettlement = computed(() => {
  const kind = view.value.jobView?.settlement.kind ?? 'pending'
  return kind !== 'pending' && kind !== 'cancelled'
})

const settleTone = computed(() => {
  const kind = view.value.jobView?.settlement.kind ?? 'pending'
  if (kind === 'executed') return 'ok'
  if (kind === 'unexecuted' || kind === 'action-missing' || kind === 'error') return 'bad'
  if (kind === 'not-executed') return 'warn'
  return 'plain'
})

function start() { void startFirstNight(currentAgent.value?.name || night.agent) }
function stop() { void stopNightJob() }
/** ★ t11：`stillExecuting` 的"停止中"可能持续几秒（动作层最长 10 秒僵尸窗口），给一个手动复核。 */
function recheck() { void recheckStop() }
function retry() { void retryNightJob() }
/** 单张子单"再来一次"：拿**真实的**板上单去 `board:set-state`（不是面板作业重试）。 */
function retryStep(id: string) {
  const j = night.boardJobs.find((x) => x.id === id)
  if (j) void retryNightStep(j)
}

onMounted(() => {
  initNight()
  night.agent = currentAgent.value?.name || ''
  night.watching = true
  void refreshNight()
})
onUnmounted(() => { night.watching = false })

// 顶部切换 bot：卡片要跟着换（旧 bot 的单/作业不能混进来）
watch(() => currentAgent.value?.name, (name) => {
  if (!name || name === night.agent) return
  night.agent = name
  night.parentId = ''
  night.boardJobs = []
  night.panelJobs = []
  night.notice = ''
  night.error = ''
  void refreshNight(name)
})
</script>

<template>
  <section class="night panel">
    <div class="head">
      <div class="titles">
        <div class="panel-title">一起过第一夜</div>
        <div class="sub faint">
          点一下，她会自己按顺序做：找木头 → 工作台 → 木镐 → 石镐 → 庇护所/睡觉 → 吃饱
          （已经满足的会跳过）
        </div>
      </div>
      <button class="primary go" :disabled="!canStart" :title="offline ? '未连接或她不在游戏里' : FIRST_NIGHT_COMMAND"
              @click="start()">
        {{ running ? '她正在过第一夜…' : '和 AI 队友一起过第一夜' }}
      </button>
    </div>

    <!-- 作业外壳：已接单 → 执行中 → 结果（t4/t9 的 job:*） -->
    <div v-if="job" class="job">
      <span class="tag" :class="jobView?.tone">{{ jobView?.label }}</span>
      <span class="faint small">
        作业 {{ job.id }}<template v-if="attempt > 1"> · 第 {{ attempt }} 次</template>
      </span>
      <span v-if="progressText && !steps.length" class="num prog">进度 {{ progressText }}</span>
      <span class="spacer" />
      <button class="mini" :disabled="!canStop" title="先落「已取消」再打断她；回执里会如实说有没有停稳"
              @click="stop()">停止</button>
      <button v-if="jobView?.stop.pending" class="mini" :disabled="night.busy"
              title="再问一次她停稳了没有（她还在收尾时用）"
              @click="recheck()">再确认</button>
      <button class="mini" :disabled="!canRetry" title="开一张新作业重跑同一条指令（保留上次失败原因）"
              @click="retry()">重试</button>
    </div>

    <!-- ★ t11：结算口径。t9 之后 succeeded 只表示"真执行过"；
         未执行(failed+unexecuted) / 动作不在了(failed+action-missing) 必须各说各的原因 -->
    <div v-if="jobView && showSettlement" class="settle" :class="settleTone">
      {{ jobView.settlement.hint }}
    </div>

    <!-- ★ t11：停止请求已发出、但她还在收尾 ⇒ 绝不显示成"已停止" -->
    <div v-if="jobView?.stop.text" class="settle" :class="jobView.stop.pending ? 'warn' : 'plain'">
      {{ jobView.stop.text }}
    </div>

    <div v-if="jobView?.reason" class="reason" :class="jobView.tone">
      结果：{{ jobView.reason }}
    </div>
    <div v-if="previousFailure" class="faint small">上次为什么没成：{{ previousFailure }}</div>

    <div v-if="night.error" class="msg bad">{{ night.error }}</div>
    <div v-if="night.notice" class="msg ok">{{ night.notice }}</div>

    <!-- 步骤：板上的真实子单（顺序就是她做事的顺序） -->
    <div v-if="steps.length" class="steps">
      <div class="steps-head faint small">
        <span>她的步骤</span>
        <span class="num">进度 {{ progressText }}</span>
      </div>
      <ol class="list">
        <li v-for="s in steps" :key="s.id" class="step">
          <span class="tag" :class="s.tone">{{ s.label }}</span>
          <b class="name">{{ s.title }}</b>
          <span class="detail faint">{{ s.reason || s.detail }}</span>
          <button v-if="s.canRetry" class="mini" :disabled="night.busy"
                  title="把这一步放回 ready，让调度器再试一次"
                  @click="retryStep(s.id)">再来一次</button>
        </li>
      </ol>
    </div>

    <!-- 需求 3：三类失败要说明成「队友在请求协助」，而不是静默停住 -->
    <div v-if="view.assistance.length" class="assist">
      <b>队友在请求协助</b>
      <ul>
        <li v-for="(a, i) in view.assistance" :key="i">{{ a }}</li>
      </ul>
      <div class="faint small">
        她不是"坏了"：这三类（缺工具 / 路走不通 / 你不在身边）她自己解不开，需要你出手。
      </div>
    </div>

    <p v-if="!job && !steps.length" class="faint small empty">
      还没开始。点右上角那个按钮就够了 —— 需要的木头、工作台、镐和庇护所她会自己拆成步骤。
    </p>

    <p class="hint faint">
      「停止」= 这一单立刻置为已停止（不可撤销，可重试）；「重试」= 开一次新的尝试，上一次的原因仍会显示。
      下面每一步的「再来一次」只影响那一张子单（缺的工具补上后用）。
    </p>
  </section>
</template>

<style scoped>
/* 只用既有 token；尺寸沿用仓里既有刻度（与 BoardView / QuickCommands 同一套） */
.night { padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 6px; flex: none; }

.head { display: flex; align-items: flex-start; gap: 8px; }
.titles { flex: 1; min-width: 0; }
.titles .panel-title { padding: 0; border-bottom: none; }
.sub { font-size: 11px; line-height: 1.5; }
.go { flex: none; }
.small { font-size: 11px; }

.job { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.spacer { flex: 1; }
.prog { color: var(--accent); }

.reason { font-size: 11px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 6px;
          background: var(--bg); color: var(--fg-dim); }
.reason.bad { color: var(--bad); border-color: var(--bad); }
.reason.warn { color: var(--warn); border-color: var(--warn); }
.reason.ok { color: var(--ok); border-color: var(--ok); }

/* ★ t11：结算/停止的如实说明（只用既有 token，无新增颜色） */
.settle { font-size: 11px; line-height: 1.55; padding: 4px 8px; border-radius: 6px;
          border: 1px solid var(--border); background: var(--bg); color: var(--fg-dim); }
.settle.ok { color: var(--ok); border-color: var(--ok); }
.settle.bad { color: var(--bad); border-color: var(--bad); }
.settle.warn { color: var(--warn); border-color: var(--warn); }
.settle.plain { color: var(--fg-dim); }

.msg { font-size: 11px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); }
.msg.bad { color: var(--bad); border-color: var(--bad); background: var(--bg); }
.msg.ok { color: var(--ok); border-color: var(--ok); background: var(--bg); }

.steps { border: 1px solid var(--border-soft); border-radius: var(--radius); overflow: hidden; }
.steps-head { display: flex; justify-content: space-between; padding: 4px 8px;
              background: var(--bg); border-bottom: 1px solid var(--border-soft); }
.list { margin: 0; padding: 0; list-style: none; }
.step { display: flex; align-items: center; gap: 6px; padding: 4px 8px; font-size: 12px;
        border-bottom: 1px solid var(--border-soft); }
.step:last-child { border-bottom: none; }
.name { flex: none; }
.detail { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }

.assist { border: 1px solid var(--warn); border-radius: var(--radius); padding: 5px 8px;
          background: var(--bg); display: flex; flex-direction: column; gap: 3px; }
.assist b { font-size: 12px; color: var(--warn); }
.assist ul { margin: 0; padding-left: 16px; font-size: 11px; line-height: 1.6; color: var(--fg-dim); }

.empty { margin: 0; }
.hint { font-size: 10px; line-height: 1.6; margin: 0; }

/* 状态色块：值与 BoardView 的 .tag 同源，但这里只用 token，不写死颜色 */
.tag { font-size: 10px; padding: 1px 6px; border-radius: 9px; border: 1px solid var(--border);
       color: var(--fg-dim); background: var(--bg-elev); flex: none; }
.tag.ok { color: var(--ok); border-color: var(--ok); }
.tag.bad { color: var(--bad); border-color: var(--bad); }
.tag.warn { color: var(--warn); border-color: var(--warn); }
.tag.info, .tag.act { color: var(--accent); border-color: var(--accent); }
.tag.plain { color: var(--fg-faint); }
.mini { font-size: 11px; padding: 1px 7px; }
</style>
