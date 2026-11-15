<script setup lang="ts">
import { computed, ref } from 'vue'
import { say, currentState, currentAgent, store, setError } from '../stores/agents'

/**
 * 快捷指令条：后端已有 60+ 个 !命令，这里只放最常用的几个。
 *
 * ★ 参数语法：命令解析器的正则只认 数字 / true / false / "双引号字符串"
 *   （`src/agent/commands/index.js:commandRegex`），单引号会被整段丢弃 →
 *   报 "missing param 'type'"，实测踩过。
 *
 * ★★ WEB-10（低）：**不许把用户输入直接拼进命令串**。
 *
 * 缺陷原貌：`cmd: \`!goToPlayer("${targetPlayer.value}")\`` —— 玩家名输入框的内容原样拼进去。
 *   不构成越权（面板本来就只能发她自己的指令），但可以**带出多条命令**：
 *   输入 `ab"); !stop; ("` 就会破坏参数结构，甚至把 `!stop` 拼成一条独立命令发出去。
 *   表现是"我没让她停啊"这种难以复现的怪行为。
 *
 * 修法：
 *   1. `targetPlayer` 必须匹配 `^[A-Za-z0-9_]{1,16}$`（Minecraft 玩家名规则）；
 *      不匹配就**禁用按钮**并说明原因，而不是照发；
 *   2. 命令改成 `{cmd, args}` 结构，由**唯一一个** `buildCommand()` 拼装，
 *      参数按类型做白名单转义（数字直接写、字符串一律 `"` + 去掉引号/反斜杠 + `"`）；
 *   3. 拼装结果再过一次"里面不许出现 `;`/换行"的兜底断言。
 */

const player = ref('')

const nearbyPlayer = computed(() => {
  const list = currentState.value?.nearby?.humanPlayers || []
  return list[0] || ''
})

const targetPlayer = computed(() => player.value.trim() || nearbyPlayer.value)

/**
 * ★ WEB-10：玩家名合法性（Minecraft 规则：3–16 位字母/数字/下划线，这里放宽到 1 位也接受，
 * 但**字符集严格**）。不合法的输入不进命令串。
 */
const PLAYER_RE = /^[A-Za-z0-9_]{1,16}$/
const playerValid = computed(() => PLAYER_RE.test(targetPlayer.value))
const playerReason = computed(() => {
  if (!targetPlayer.value) return '需要玩家名（下面输入，或用"附近玩家"）'
  if (!playerValid.value) return `玩家名不合法（只允许字母/数字/下划线，≤16 位）：${targetPlayer.value.slice(0, 24)}`
  return ''
})

/** 参数类型白名单：只有数字与"已净化字符串"能进命令串。 */
type Arg = number | string

/** 字符串参数净化：去掉引号/反斜杠/分号/换行，再把长度掐到 64。 */
function sanitizeText(v: string): string {
  const cleaned = v.replace(/["'\\;`\r\n\t]/g, '').trim().slice(0, 64)
  // 兜底：净化后还残留可疑字符（理论不可达）就直接判失败，不拼
  if (/["'\\;`\r\n\t]/.test(cleaned)) throw new Error('参数里含有无法安全转义的字符')
  return cleaned
}

/**
 * ★ WEB-10：**唯一的**命令拼装函数。所有快捷指令都必须走这里，不许再手写模板串。
 */
function buildCommand(cmd: string, args: Arg[] = []): string {
  if (!/^![A-Za-z][A-Za-z0-9]*$/.test(cmd)) throw new Error(`命令名不合法：${cmd}`)
  const parts = args.map((a) => {
    if (typeof a === 'number') {
      if (!Number.isFinite(a)) throw new Error('数字参数不是有限数')
      return String(a)
    }
    const text = sanitizeText(a)
    if (!text) throw new Error('字符串参数净化后为空')
    return `"${text}"`   // 解析器只认双引号字符串
  })
  const out = `${cmd}(${parts.join(', ')})`
  // 最后一道闸：拼出来的串里不许有分号/换行（否则会被当成多条命令）
  if (/[;\r\n]/.test(out)) throw new Error('拼装结果里含分号/换行，已拒绝发送')
  return out
}

// #58：断线/列表失效时快捷指令一律不可点（点了也发不出去，只会静默失败）
const offline = computed(() => !store.connected || store.agentsStale || !currentAgent.value?.in_game)

function fire(cmd: string, args: Arg[] = []) {
  let text: string
  try {
    text = buildCommand(cmd, args)
  } catch (e: any) {
    // 拼装失败 = 这条指令**没有**发出去（别静默吞掉）。走 setError：唯一允许写错误的入口（WEB-03）
    setError(`快捷指令未发送：${e?.message || e}`)
    return
  }
  // say() 现在等 ack 才返回；失败原因已经由 store.setError 显示，这里不吞掉 Promise
  void say(text)
}

/** 快捷指令定义：`{cmd, args}` 结构（合法性与拼装都由 buildCommand 兜底）。 */
const quick = computed(() => [
  { label: '停下', cmd: '!stop', args: [] as Arg[], hint: '立刻中止所有动作' },
  { label: '就地待命', cmd: '!stay', args: [-1] as Arg[], hint: '原地不动直到解除' },
  {
    label: '过来',
    cmd: '!goToPlayer',
    args: [targetPlayer.value] as Arg[],
    hint: '走到指定玩家身边（需要合法玩家名）',
    disabled: !playerValid.value,
  },
  {
    label: '跟着我',
    cmd: '!followPlayer',
    args: [targetPlayer.value, 3] as Arg[],
    hint: '持续跟随（陪伴核心）',
    disabled: !playerValid.value,
  },
  { label: '砍木头 ×4', cmd: '!collectBlocks', args: ['木头', 4] as Arg[], hint: '采集最近的木头（类别=所有原木）' },
  { label: '砍橡木 ×8', cmd: '!collectBlocks', args: ['oak_log', 8] as Arg[], hint: 'S2 验收目标' },
  { label: '看地图', cmd: '!map', args: [] as Arg[], hint: '让她报一次地形（输出走对话流）' },
  { label: '现场侦察', cmd: '!survey', args: [] as Arg[], hint: '扫球看周围长什么样' },
])
</script>

<template>
  <div class="quick">
    <div class="head">
      <span class="label">快捷指令</span>
      <div class="who">
        <span class="faint">玩家</span>
        <input
          v-model="player"
          type="text"
          :placeholder="nearbyPlayer || '玩家名'"
          spellcheck="false"
          :aria-invalid="!playerValid"
          aria-label="目标玩家名"
        />
      </div>
    </div>
    <div class="btns">
      <button
        v-for="q in quick"
        :key="q.label"
        :title="q.hint"
        :disabled="q.disabled || offline"
        @click="fire(q.cmd, q.args)"
      >{{ q.label }}</button>
    </div>
    <div class="tip faint">
      <span v-if="offline" class="warn">未连接或 agent 不在游戏里：快捷指令已禁用。</span>
      <span v-else-if="playerReason && !playerValid" class="warn">{{ playerReason }}（需要玩家名的按钮已禁用）</span>
      <span v-else>点一下等于发送对应命令；玩家名只接受字母/数字/下划线（参数由统一拼装函数生成，不直接拼输入）。</span>
    </div>
  </div>
</template>

<style scoped>
.quick { border-top: 1px solid var(--border-soft); padding: 8px 10px 10px; flex: none; background: var(--bg-panel); }
.head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 7px; }
.label { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--fg-dim); }
.who { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.who input { width: 110px; padding: 2px 6px; }
.btns { display: flex; flex-wrap: wrap; gap: 6px; }
.tip { font-size: 10px; margin-top: 6px; }
</style>
