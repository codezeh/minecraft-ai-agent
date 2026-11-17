<script setup lang="ts">
/**
 * 面板侧「玩家身份绑定」入口（R4 t24）。
 *
 * ★ 为什么需要这个组件：mindserver 从 t13 起就有 `identity-issue-code` / `identity-status` /
 *   `identity-unbind` 三个事件，但**面板一个都没调用**（web/src 里 identity/绑定/claim 命中 0）。
 *   后果是玩家永远拿不到码 ⇒ 游戏里 `!claim` 永远失败 ⇒ owner 永远不可达
 *   （叠加 t20 的 `offline_owner_mode=deny` 默认，等于彻底锁死）。
 *   所以这里不是"锦上添花的 UI"，而是那条链路的**唯一入口**。
 *
 * 三条提示必须同时出现（少一条都会让人误判这套机制能干什么）：
 *   ① 下一步动作：游戏里 `!claim <码>`；
 *   ② 码的边界：5 分钟、只能用一次、面板断开即作废；
 *   ③ 离线服的限制：它只证明"此刻你能拿到面板"，**不能**证明游戏里那个同名的人是本人。
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import {
  currentAgent, currentState, issueIdentityCode, identityStatus, unbindIdentity,
  bindIdentityPlayer,
  issueRecoveryCode, revokeRecoveryCode, relinkAvatar,
  type IdentityBindingRow, type IdentityMode, type IdentityPersonRow, type IdentityRecoveryRow,
} from '../stores/agents'
import { humanize } from '../api/humanize'
import { createReceiptGuard, applyIfFresh } from '../stores/identity-receipt'
import { clock, ensureClock } from '../stores/clock'
// ★ WEB-01：行级 normalize（缺字段给显式默认值、数组兜底为空数组）
import {
  normalizeIdentityBindings, normalizeIdentityPeople, normalizeIdentityRecoveries,
  normalizePendingCodes, normalizeThisBotPerson,
} from '../stores/world'

const busy = ref(false)
/**
 * ★ P2-9：身份状态与绑定码各自一份"在途请求"状态。
 *
 * 为什么拆开：`busy` 是"这些人表/恢复码按钮共用的锁"，而身份回执与绑定码回执
 * 是两条**并行**在飞的请求；共用一个 loading 会让 A 的回执去清 B 的按钮状态。
 * 这两条正是"迟到的回执会覆盖当前 bot"的现场，所以各自一个 loading。
 */
const identityLoading = ref(false)
const codeLoading = ref(false)

const err = ref('')
const code = ref('')
const expiresAt = ref(0)
/**
 * ★ PERF-12（低）：**不再自建 1 Hz 定时器**，改用全站共享的 `stores/clock`。
 *
 * 缺陷原貌：本组件 `setInterval(…, 1000)` 自己维护 `now`，与 `agents.ts:300`、
 *   `world.ts:470` 三份时钟并存 ⇒ 同一秒里 3 次互不相关的响应式变更 = 三批重渲染，
 *   而且三份时钟有相位差，倒计时会互相错开。
 *   现在读共享时钟（同一个值、同一刻变更 ⇒ Vue 合并 flush）。
 */
const now = computed(() => clock.now)
const bindings = ref<IdentityBindingRow[]>([])
// ★ t27：当前"离线 / 正版验证 + owner 策略"——用户在面板上就能看到自己处在哪种状态
const mode = ref<IdentityMode | null>(null)
const pending = ref<{ expiresAt: number; sessionId: string | null }[]>([])
// R6 #69/#74：身份表损坏（已 fail-closed 按空表处理）与"读不到模式"的原因
const corrupt = ref(false)
const backupPath = ref<string | null>(null)
const codesCorrupt = ref(false)
const codesBackupPath = ref<string | null>(null)
const modeError = ref<string | null>(null)
// ★ 决策 A：人表（people 权威）+ 恢复码
const people = ref<IdentityPersonRow[]>([])
const recoveries = ref<IdentityRecoveryRow[]>([])
const thisBotPerson = ref<{ id: string; name: string; state: string } | null>(null)
const peopleCorrupt = ref(false)
const peopleBackup = ref<string | null>(null)
const recCode = ref('')
const recExpiresAt = ref(0)


/** 剩余秒数（≤0 表示已过期）。 */
const remainSec = computed(() => {
  if (!expiresAt.value) return 0
  return Math.max(0, Math.ceil((expiresAt.value - now.value) / 1000))
})

const hasCode = computed(() => code.value !== '' && remainSec.value > 0)

const agentName = computed(() => currentAgent.value?.name || '')

// ★ 2026-11-17（用户决策 ①）：在线玩家一键设为身份，不用让玩家进游戏输 !claim。
//   数据源是已有的 state.nearby.humanPlayers（QuickCommands 也用它做补全），不新增任何数据通道。
const onlinePlayers = computed<string[]>(() => {
  const st: any = currentState.value
  const list = st?.nearby?.humanPlayers
  return Array.isArray(list) ? list.filter((x: unknown) => typeof x === 'string' && x) : []
})
const bindBusy = ref<string | null>(null)
const bindMsg = ref<{ kind: 'ok' | 'bad'; text: string } | null>(null)

async function bindPlayer(playerName: string) {
  if (!agentName.value || bindBusy.value) return
  bindBusy.value = playerName
  bindMsg.value = null
  try {
    const r = await bindIdentityPlayer(playerName, 'owner')
    if (r?.ok) {
      bindMsg.value = {
        kind: 'ok',
        text: `已把「${playerName}」设为主人`
          + (r.weak ? '（注意：离线服下这是弱绑定，同名可冒用）' : ''),
      }
      await refresh()
    } else {
      bindMsg.value = { kind: 'bad', text: '绑定失败：' + humanize(r?.reason ?? 'unknown') }
    }
  } catch (e: any) {
    bindMsg.value = { kind: 'bad', text: '绑定失败：' + (e?.message ?? String(e)) }
  } finally {
    bindBusy.value = null
  }
}

/**
 * ★ P2-9：两个**独立**的回执守卫（身份状态 / 绑定码）。
 *
 * 为什么是独立的两份：它们各自是一串同类请求，混用一个序号会让
 * "刷新身份"把"生成绑定码"的在途回执误杀（反之亦然）。
 * 为什么 currentBot 传函数而不是当前名字：判定发生在 `await` 之后，
 * 名字必须**当场读取** —— 缓存下来的名字正是"回执写错 bot"的来源。
 */
const identityGuard = createReceiptGuard(() => agentName.value)
const codeGuard = createReceiptGuard(() => agentName.value)

/** 恢复码剩余秒数（一次性码，过期就要重新生成）。 */
const recRemain = computed(() => {
  if (!recExpiresAt.value) return 0
  return Math.max(0, Math.ceil((recExpiresAt.value - now.value) / 1000))
})

/** 这个人手上还有几个未用的恢复码。 */
function recoveryCount(personId: string): number {
  return recoveries.value.filter((x) => x.person_id === personId).length
}

/** 面板「生成恢复码」：person 级一次性码，明文只在这一刻出现。 */
async function generateRecovery(p: IdentityPersonRow) {
  if (busy.value) return
  busy.value = true
  err.value = ''
  try {
    const r = await issueRecoveryCode(p.id)
    if (r?.ok && r.code) {
      recCode.value = r.code
      recExpiresAt.value = r.expiresAt || (Date.now() + (r.ttlMs || 0))
      await refresh()
    } else {
      recCode.value = ''
      err.value = humanize(r?.reason)
    }
  } catch (e: any) {
    err.value = String(e?.message || e)
  } finally {
    busy.value = false
  }
}

async function revokeRecovery(p: IdentityPersonRow) {
  busy.value = true
  err.value = ''
  try {
    const r = await revokeRecoveryCode(p.id)
    if (!r?.ok) err.value = humanize(r?.reason)
    await refresh()
  } catch (e: any) {
    err.value = String(e?.message || e)
  } finally {
    busy.value = false
  }
}

/** 改挂：把当前 bot 挂到这个人名下（旧 avatar 记录退役）。 */
async function relink(p: IdentityPersonRow) {
  const owner = agentName.value
  if (!owner) return
  busy.value = true
  err.value = ''
  try {
    const r = await relinkAvatar(p.id, owner)
    if (currentAgent.value?.name !== owner) return
    if (!r?.ok) err.value = humanize(r?.reason)
    await refresh()
  } catch (e: any) {
    err.value = String(e?.message || e)
  } finally {
    busy.value = false
  }
}

function fmtTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

async function refresh() {
  const bot = agentName.value
  if (!bot) return
  // ★ P2-9：发请求时记下"这次是为谁、第几号"；回执写回前要同时校验这两样。
  const ticket = identityGuard.issue(bot)
  identityLoading.value = true
  try {
    const r = await identityStatus(bot)
    // 迟到的回执（已经切到别的 bot，或又发出了更新的一次）一律丢弃：
    // 不写列表、不写模式、不写错误 —— 否则 B 先回 A 后回时，界面会显示 owner-A。
    applyIfFresh(identityGuard, ticket, r, (resp) => {
      if (resp?.ok) {
        // ★ WEB-01：回执行**逐行 normalize** 后再进模板 —— 旧服务端/迁移中间态缺
        //   `aliases/avatars/retired_avatars` 时，`p.aliases.length` 会让整个身份面板白屏。
        //   四个数组一律兜底为 `[]`（不是 undefined），模板可以直接 `.length`/`v-for`。
        bindings.value = normalizeIdentityBindings(resp.bindings) as IdentityBindingRow[]
        pending.value = normalizePendingCodes(resp.pendingCodes)
        mode.value = resp.mode || null
        // 字段缺失一律当"正常"（旧服务端不发这两个字段，不能被当成损坏/异常）
        corrupt.value = resp.corrupt === true
        backupPath.value = resp.corrupt === true ? (resp.backup ?? null) : null
        codesCorrupt.value = resp.codesCorrupt === true
        codesBackupPath.value = resp.codesCorrupt === true ? (resp.codesBackup ?? null) : null
        modeError.value = resp.modeError ?? null
        // 人表（旧服务端没有这些字段 ⇒ 一律当"空/正常"，不能误报损坏）
        people.value = normalizeIdentityPeople(resp.people) as IdentityPersonRow[]
        recoveries.value = normalizeIdentityRecoveries(resp.recoveries) as IdentityRecoveryRow[]
        thisBotPerson.value = normalizeThisBotPerson(resp.thisBotPerson)
        peopleCorrupt.value = resp.peopleCorrupt === true
        peopleBackup.value = resp.peopleCorrupt === true ? (resp.peopleBackup ?? null) : null
        err.value = ''
      } else {
        err.value = humanize(resp?.reason)
      }
    })
  } catch (e: any) {
    // 异常同样要过守卫：A 的失败提示不许出现在 B 的错误条上
    applyIfFresh(identityGuard, ticket, String(e?.message || e), (msg) => { err.value = msg })
  } finally {
    // 只有"仍然是这次请求"才允许关掉 loading；被作废的请求不能去清别人的按钮状态
    if (identityGuard.isFresh(ticket)) identityLoading.value = false
  }
}

async function generate() {
  const bot = agentName.value
  if (!bot || codeLoading.value) return
  // ★ P2-9：绑定码走同一条口径 —— 记 bot 名 + 序号，回执写回前同时校验。
  const ticket = codeGuard.issue(bot)
  codeLoading.value = true
  err.value = ''
  try {
    const r = await issueIdentityCode(bot)
    applyIfFresh(codeGuard, ticket, r, (resp) => {
      if (resp?.ok && resp.code) {
        code.value = resp.code
        expiresAt.value = resp.expiresAt || (Date.now() + (resp.ttlMs || 300000))
        } else {
        code.value = ''
        expiresAt.value = 0
        err.value = humanize(resp?.reason)
      }
    })
    // 码已经落屏才去刷新身份；被作废的请求连刷新都不必发（那只会给下一个人添乱）
    if (codeGuard.isFresh(ticket)) await refresh()
  } catch (e: any) {
    applyIfFresh(codeGuard, ticket, String(e?.message || e), (msg) => { err.value = msg })
  } finally {
    if (codeGuard.isFresh(ticket)) codeLoading.value = false
  }
}

async function unbind(row: IdentityBindingRow) {
  if (!agentName.value) return
  // #61：把"这次解绑属于谁"钉住；期间切了人就丢弃结果，别把 A 的结果写进 B 的视图
  const owner = agentName.value
  err.value = ''
  try {
    const r = await unbindIdentity({ uuid: row.uuid, name: row.name }, owner)
    if (currentAgent.value?.name !== owner) return
    if (!r?.ok) err.value = humanize(r?.reason)
    else if (!r.removed) err.value = '服务端没有删除任何记录（这个玩家可能本来就不在名单里）'
    await refresh()
  } catch (e: any) {
    err.value = String(e?.message || e)
  }
}

/** 当前模式的**人话**（含 owner 可达性）。 */
const modeText = computed(() => {
  const m = mode.value
  if (!m) return ''
  if (m.effective === 'persistent') return 'uuid 可信 ⇒ 绑定持久有效（owner 可达）'
  if (m.effective === 'session') return `uuid 由名字派生 ⇒ owner 仅在 !claim 后 ${m.sessionMinutes} 分钟内有效`
  return 'uuid 由名字派生 ⇒ 离线时 owner 不可达（只聊天）'
})

function copyCode() {
  if (!code.value) return
  try { void navigator.clipboard?.writeText(code.value) } catch { /* 剪贴板不可用就算了，码就在眼前 */ }
}

// #61：切 agent 时必须清空并重拉 —— 否则显示的是上一个 bot 的绑定/模式，
// 「解绑」还会把 A 的行发给 B（服务端 removed:0，界面却像成功了）。
watch(agentName, (name, prev) => {
  if (name === prev) return
  // ★ P2-9：先把两个守卫作废，再清显示状态。
  //   作废是"在途请求一律不许写回"的唯一保证：切换瞬间可能各有一次 A 的
  //   身份请求与绑定码请求还在飞，它们回来时既不是当前 bot、序号也不再是最新。
  identityGuard.invalidate()
  codeGuard.invalidate()
  identityLoading.value = false
  codeLoading.value = false
  bindings.value = []
  pending.value = []
  mode.value = null
  corrupt.value = false
  backupPath.value = null
  codesCorrupt.value = false
  codesBackupPath.value = null
  modeError.value = null
  people.value = []
  recoveries.value = []
  thisBotPerson.value = null
  peopleCorrupt.value = false
  peopleBackup.value = null
  recCode.value = ''
  recExpiresAt.value = 0
  code.value = ''
  expiresAt.value = 0
  err.value = ''
  if (name) void refresh()
})

onMounted(() => {
  ensureClock()   // ★ PERF-12：用共享时钟（幂等），不再自建 interval
  void refresh()
})
// ★ PERF-12：共享时钟不需要本组件清理（没有本地定时器了）—— 保留 onUnmounted 的语义占位
onUnmounted(() => { /* 无本地定时器需要清理（PERF-12） */ })
</script>

<template>
  <div class="identity">
    <div class="head">
      <span class="label">玩家身份</span>
      <span v-if="identityLoading" class="small faint">加载身份…</span>
      <button class="tiny" :disabled="!agentName || codeLoading" :title="'生成一个一次性绑定码，让玩家在游戏里 !claim'" @click="generate">
        {{ codeLoading ? '生成中…' : '生成绑定码' }}
      </button>
    </div>

    <!-- ★ 2026-11-17（用户反馈「又要进游戏绑定，很麻烦」）：把边界说在最上面。
         面板消息走 token 鉴权，**已直接按主人级执行命令** —— 不需要绑定。
         绑定只影响「游戏里的玩家」：他们在游戏内输入命令时，靠绑定表定等级。 -->
    <div class="small" style="background:#f6f8fa;border-left:3px solid #2da44e;padding:6px 8px;margin:6px 0;line-height:1.5">
      <b>你用面板就不用绑定</b>：面板已经按主人级限认可（靠 token），
      直接就能让她做任何事。
      <b>绑定只为了游戏内玩家</b>：他们在游戏里发指令时，靠这张表定等级。不给他们开权就不用管。
    </div>

    <!-- ★ 2026-11-17：一键绑定在线玩家（替代「生成码 → 进游戏输 !claim」） -->
    <div class="small" style="margin:6px 0;padding:6px 8px;background:#f6f8fa;border-radius:4px">
      <template v-if="onlinePlayers.length">
        <div><b>在线玩家</b>：点一下就设为主人（不用让他输码）</div>
        <div style="margin-top:4px">
          <button v-for="p in onlinePlayers" :key="p" class="tiny" style="margin-right:6px"
                  :disabled="bindBusy !== null" @click="bindPlayer(p)">
            {{ bindBusy === p ? '绑定中…' : '把「' + p + '」设为主人' }}
          </button>
        </div>
      </template>
      <div v-else class="faint">现在没人在线。玩家进入游戏后，这里会出现他的名字。</div>
      <div v-if="bindMsg" :class="bindMsg.kind === 'ok' ? 'ok' : 'bad'" style="margin-top:4px">{{ bindMsg.text }}</div>
    </div>

    <!-- ★ t27：当前模式（离线 / 正版验证）+ 生效的 owner 策略 -->
    <div v-if="mode" class="mode" :class="mode.onlineMode === true ? 'premium' : 'offline'">
      <span class="badge">{{ mode.onlineMode === true ? '正版验证' : '离线模式' }}</span>
      <span class="mode-text">{{ modeText }}</span>
    </div>
    <div v-if="mode && mode.onlineMode !== true" class="switch-hint">
      想切成正版验证（owner 持久、不可被同名冒用）：改
      <code>config/network.json</code> 的 <code>servers.main.onlineMode = true</code>
      → 跑 <code>node tools/server-net.mjs apply</code> → 重启 Minecraft 服务器。
    </div>

    <!-- R6 #69：身份表损坏必须说清"已按空表处理"，否则下面"0 个绑定"会被读成"没人绑过" -->
    <div v-if="codesCorrupt" class="corrupt small">
      <b>⚠ 绑定码表损坏</b>：已按<strong>空表</strong>处理，待用的绑定码全部不可用。
      <div v-if="codesBackupPath" class="bk">原文件已改名留证：<code>{{ codesBackupPath }}</code></div>
    </div>
    <div v-if="corrupt" class="corrupt small">
      <b>⚠ 身份表损坏</b>：已按<strong>空表</strong>处理（fail-closed，不会误授权）。
      <div v-if="backupPath" class="bk">原文件已改名留证：<code>{{ backupPath }}</code></div>
      <div class="bk">此时"0 个绑定"<b>不代表</b>没人绑定过，别据此判断权限。</div>
    </div>

    <!-- R6 #74：读不到身份策略时，别只留一个空白 -->
    <div v-if="modeError && !mode" class="bad small">
      读不到身份策略（离线/正版无法判断）：{{ modeError }}
    </div>

    <div v-if="err" class="bad small">{{ err }}</div>

    <!-- 码 + 倒计时 -->
    <div v-if="code" class="codebox" :class="{ dead: !hasCode }">
      <div class="code">{{ code }}</div>
      <div class="meta">
        <span v-if="hasCode">剩余 <b>{{ remainSec }}</b> 秒（{{ fmtTime(expiresAt) }} 失效）</span>
        <span v-else class="bad">已失效 —— 重新点「生成绑定码」</span>
        <button class="tiny ghost" @click="copyCode">复制</button>
      </div>
    </div>

    <!-- ★ 三条提示（缺一条就会让人误判这套机制的边界） -->
    <ol v-if="hasCode" class="hints">
      <li>在游戏里输入 <code>!claim {{ code }}</code>（大小写、连字符都无所谓）。</li>
      <li><b>5 分钟</b>内有效、<b>只能用一次</b>；这个面板连接一断，未用的码立刻作废。</li>
      <li class="warn">
        <b>离线服提醒</b>：码只能证明「此刻你能拿到这个面板」，<b>不能</b>证明游戏里那个同名的人是本人
        （离线服 uuid 由名字派生，同名即可冒充）。要真正防冒名，请开正版验证或装登录插件（如 AuthMe）。
      </li>
    </ol>

    <!-- 已绑定的人 -->
    <div class="bindings">
      <div class="sub">已绑定 {{ bindings.length }} 人<span v-if="pending.length" class="faint"> · {{ pending.length }} 个码待使用</span></div>
      <ul v-if="bindings.length">
        <li v-for="(b, i) in bindings" :key="b.uuid || b.name || i">
          <span class="who">{{ b.name || b.uuid }}</span>
          <span class="tag" :class="b.level">{{ b.level }}</span>
          <span v-if="b.weak" class="tag weak" title="离线服：uuid 由名字派生，同名者可冒充">弱绑定</span>
          <span v-if="b.expired" class="tag expired">已过期</span>
          <button class="tiny ghost" @click="unbind(b)">解绑</button>
        </li>
      </ul>
      <div v-else-if="corrupt" class="faint small">
        绑定表不可读（见上方"身份表损坏"）—— 这不是"没有绑定"，别据此判断权限。
      </div>
      <div v-else class="faint small">还没有人绑定。玩家拿到码后在游戏里 <code>!claim</code> 即可。</div>
    </div>

    <!-- ★ 决策 A：人表（people 是权威 —— 这只 bot 归谁、谁邀请了谁、恢复码都在这里） -->
    <div class="people">
      <div class="sub">
        人表 {{ people.length }} 人
        <span v-if="thisBotPerson" class="faint"> · 这只分身归「{{ thisBotPerson.name }}」</span>
        <span v-else class="warn-tag"> · 这只分身还没挂到人 ⇒ 缓存里的权限不生效</span>
      </div>
      <div v-if="peopleCorrupt" class="corrupt small">
        <b>⚠ 人表（people）损坏</b>：已按空表 fail-closed 处理（不会误授权）。
        <div v-if="peopleBackup" class="bk">原文件已留证：<code>{{ peopleBackup }}</code></div>
      </div>
      <ul v-if="people.length">
        <li v-for="p in people" :key="p.id" class="person">
          <div class="prow">
            <span class="who">{{ p.name }}</span>
            <span class="tag" :class="p.state === 'active' ? 'owner' : 'expired'">
              {{ p.state === 'active' ? '已启用' : '已撤销' }}
            </span>
            <!-- ★ WEB-01：这三个数组字段一律兜底 `?? []`，缺字段不再让整块白屏 -->
            <span v-if="(p.aliases ?? []).length" class="faint">别名 {{ (p.aliases ?? []).join(' / ') }}</span>
            <span v-if="p.invited_by" class="faint">· 邀请人 {{ p.invited_by }}</span>
          </div>
          <div class="prow faint">
            <span>分身：{{ (p.avatars ?? []).length ? (p.avatars ?? []).join('、') : '（无）' }}</span>
            <span v-if="(p.retired_avatars ?? []).length">· 退役：{{ (p.retired_avatars ?? []).join('、') }}</span>
          </div>
          <div class="prow">
            <button class="tiny ghost" :disabled="busy || p.state !== 'active'" @click="generateRecovery(p)">
              生成恢复码
            </button>
            <button class="tiny ghost" :disabled="busy || !recoveryCount(p.id)" @click="revokeRecovery(p)">
              作废恢复码
            </button>
            <button class="tiny ghost" :disabled="busy || p.state !== 'active'" @click="relink(p)">
              改挂到这只 bot
            </button>
            <span class="faint">{{ recoveryCount(p.id) }} 个恢复码未用</span>
          </div>
        </li>
      </ul>
      <div v-else class="faint small">人表还是空的：玩家 <code>!claim</code> 或你 <code>!invite</code> 之后这里会出现「人」。</div>
      <div v-if="recCode" class="codebox" :class="{ dead: recRemain <= 0 }">
        <div class="code">{{ recCode }}</div>
        <div class="meta">
          <span v-if="recRemain > 0">一次性恢复码，剩余 <b>{{ recRemain }}</b> 秒</span>
          <span v-else class="bad">已过期 —— 重新生成</span>
          <span class="faint">游戏里：<code>!recover {{ recCode }}</code></span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.identity { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.label { font-size: 12px; color: var(--fg-dim); letter-spacing: .04em; }

.codebox { border: 1px solid var(--border-soft); border-radius: 6px; padding: 8px 10px; background: var(--bg-hover); }
.codebox.dead { opacity: .6; }
.code { font: 600 18px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; }
.meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; font-size: 11px; color: var(--fg-dim); }

.hints { margin: 0; padding-left: 18px; font-size: 11px; line-height: 1.7; color: var(--fg-dim); }
.hints code { background: var(--bg-hover); padding: 1px 4px; border-radius: 3px; }
.hints .warn { color: var(--warn, #c9a227); }

.bindings { display: flex; flex-direction: column; gap: 4px; }
.sub { font-size: 11px; color: var(--fg-dim); }
.bindings ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.bindings li { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.who { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag { font-size: 10px; padding: 0 5px; border-radius: 3px; border: 1px solid var(--border-soft); }
.tag.owner { color: var(--ok, #4ade80); }
.tag.weak { color: var(--warn, #c9a227); }
.tag.expired { color: var(--bad, #f87171); }

/* t27：模式徽标 */
.mode { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.badge { font-size: 10px; padding: 1px 6px; border-radius: 3px; border: 1px solid var(--border-soft); white-space: nowrap; }
.mode.premium .badge { color: var(--ok, #4ade80); }
.mode.offline .badge { color: var(--warn, #c9a227); }
.mode-text { color: var(--fg-dim); line-height: 1.5; }
.switch-hint { font-size: 10px; line-height: 1.6; color: var(--fg-dim); opacity: .85; }
.switch-hint code { background: var(--bg-hover); padding: 0 3px; border-radius: 2px; }

/* R6 #69：身份表损坏告警（比"错误"更重，要显眼且不误导） */
.corrupt {
  color: #ffd18a; background: #2a2110; border: 1px solid #4a3f1f;
  border-radius: 6px; padding: 6px 8px; line-height: 1.6;
}
.corrupt .bk { font-size: 10px; color: var(--fg-dim); margin-top: 3px; }
.corrupt code, .corrupt strong { color: #ffd18a; }

/* ★ 决策 A：人表（people 权威）—— 每行一个人，动作都是 person 级的 */
.people { display: flex; flex-direction: column; gap: 4px; }
.people ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.people li.person { display: flex; flex-direction: column; gap: 2px; font-size: 11px; }
.prow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.warn-tag { color: var(--warn, #c9a227); }

button.tiny { font-size: 11px; padding: 2px 8px; }
button.tiny.ghost { background: transparent; border: 1px solid var(--border-soft); }
</style>
