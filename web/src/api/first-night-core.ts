/**
 * 「和 AI 队友一起过第一夜」的**纯逻辑叶子** —— 零依赖、零 socket、零 Vue。
 *
 * ── 为什么单独一个文件（和 `api/render-loop.ts` / `api/humanize.ts` 同一个定位）──
 *   组件只负责摆 DOM；"这一张算失败吗 / 这算请求协助吗 / 进度到底几比几 / 哪一条是父单"
 *   这类判断全在这里，于是可以被 `web/scripts/first-night-core-unit.mjs` 离线钉住
 *   （M9 的老教训：判据散在模板里，等于没有判据）。
 *
 * ── 数据来源（**不改后端契约**，只读已有字段）────────────────────────────
 *   ① 面板作业（t4 的 `job:*`）：`{id, state, attempt, progress, reason, detail, settledBy}`。
 *      状态只有五个（`panel_job_protocol.js` 的 JOB_STATE）：accepted → running →
 *      succeeded / failed / cancelled。它回答"接单了吗、在跑吗、停了没有"。
 *   ② 任务板单（`board:list` 的真实返回）：`strat_first_night` 的父单（`skill='first_night'`）
 *      + 每张子单（`parentId` 指向父单，带 `why` / `progress{count,want}` / `result{code,message}`）。
 *      它回答"她按顺序做到哪一步、卡在哪、为什么卡"。
 *
 *   为什么两个都要看：`!do("first_night", "")` 只是**开单**，一段段动作是任务板调度器跑的；
 *   面板作业给的是"接单/在跑/回话"的外壳，**进度与失败原因只有子单里有**。
 *   所以这里把两者合成一个视图，而不是在界面上编造进度。
 *
 * ── 红色警戒线 ────────────────────────────────────────────────────────────
 *   下面每个码集合都是"漏一个就红"的判据（`first-night-core-unit.mjs` 有断言）。
 *   宁可把未知码归到 `other`（界面照样显示原始 code/message），也不要把"缺工具"
 *   悄悄归成"没做成" —— 那会让玩家看不出队友在等他出手（需求 3）。
 */

/** 一键开局的**唯一**命令串。`!do` 的参数只认双引号（`commands/index.js` 的 argRegex）。 */
export const FIRST_NIGHT_COMMAND = '!do("first_night", "")';

/** 策略名（`strat_first_night.js` 的 `manifest.name`）—— 父单的 `skill` 就是它。 */
export const FIRST_NIGHT_SKILL = 'first_night';

/** 面板作业的五个状态（只做显示，**不新增**状态；定义处仍是 `panel_job_protocol.js`）。 */
export const PANEL_STATE = {
  ACCEPTED: 'accepted',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const;

/** 终态（不可再迁移；重试是**新作业**，见 t4 的 `panel_jobs.js`）。 */
export const PANEL_TERMINAL: readonly string[] = [
  PANEL_STATE.SUCCEEDED, PANEL_STATE.FAILED, PANEL_STATE.CANCELLED,
];

/** 面板作业状态 → 中文（玩家只认这五个词）。 */
const PANEL_LABEL: Record<string, string> = {
  accepted: '已接单',
  running: '执行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已停止',
};

/**
 * 状态 → 色调。值域刻意与**已有的** `.badge.ok/.bad/.warn` 与 `.tag.*` 对齐：
 * 组件里不再发明颜色（设计语言要求：只用既有 token / 既有类）。
 */
const PANEL_TONE: Record<string, string> = {
  accepted: 'info',
  running: 'act',
  succeeded: 'ok',
  failed: 'bad',
  cancelled: 'plain',
};

/** 板上单的状态 → 中文（`board_store.js` 的 JOB_STATE 子集；未知码原样显示）。 */
const BOARD_LABEL: Record<string, string> = {
  pending: '待安排',
  ready: '排队中',
  claimed: '已领到',
  running: '在做',
  paused: '已暂停',
  blocked: '卡住了',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

const BOARD_TONE: Record<string, string> = {
  pending: 'info',
  ready: 'info',
  claimed: 'act',
  running: 'act',
  paused: 'warn',
  blocked: 'bad',
  done: 'ok',
  failed: 'bad',
  cancelled: 'plain',
};

export function panelStateLabel(state?: string | null): string {
  const s = String(state ?? '');
  return PANEL_LABEL[s] ?? (s || '未知');
}

export function panelStateTone(state?: string | null): string {
  return PANEL_TONE[String(state ?? '')] ?? 'plain';
}

export function isPanelTerminal(state?: string | null): boolean {
  return PANEL_TERMINAL.includes(String(state ?? ''));
}

export function boardStateLabel(state?: string | null): string {
  const s = String(state ?? '');
  return BOARD_LABEL[s] ?? (s || '未知');
}

export function boardStateTone(state?: string | null): string {
  return BOARD_TONE[String(state ?? '')] ?? 'plain';
}

/** 任务板单（`board:list` 的返回形状的**用到的**子集）。 */
export interface BoardJobLike {
  id?: string;
  parentId?: string | null;
  skill?: string | null;
  title?: string | null;
  args?: any;
  state?: string;
  why?: string | null;
  createdAt?: number;
  progress?: { count?: number | null; want?: number | null; item?: string | null } | null;
  result?: { code?: string | null; message?: string | null } | null;
  interrupted?: { code?: string | null; message?: string | null } | null;
}

/** 面板作业（`job:list` / `job:changed` 的返回形状的**用到的**子集）。 */
export interface PanelJobLike {
  id?: string;
  agent?: string | null;
  command?: string | null;
  message?: string | null;
  state?: string;
  attempt?: number;
  retryOf?: string | null;
  /** 重试时保留的上一次失败（`job:retry` 的语义：新作业带 `previousFailure`）。 */
  previousFailure?: { state?: string | null; reason?: string | null; detail?: string | null } | string | null;
  progress?: { done?: number | null; total?: number | null; label?: string | null } | null;
  reason?: string | null;
  detail?: string | null;
  settledBy?: string | null;
  createdAt?: number;
}

/**
 * 子单的**人话标题**：`obtain {item:'oak_log'}` → 「找木头」。
 *
 * 只做展示映射：认不出来就退回 item / skill 原名（不猜、不隐藏）。
 * 顺序与 `planFirstNight()` 的六个 step 一一对应（木头 → 工作台 → 木镐 → 石镐 → 遮蔽/睡 → 吃饱）。
 */
const ITEM_LABEL: Record<string, string> = {
  oak_log: '找木头',
  crafting_table: '做工作台',
  wooden_pickaxe: '做木镐',
  stone_pickaxe: '做石镐',
  cobblestone: '挖石头',
  stick: '做木棍',
  oak_planks: '做木板',
};

const SKILL_LABEL: Record<string, string> = {
  shelter: '搭庇护所',
  sleep: '睡一觉',
  eat: '吃饱',
  obtain: '去弄到',
  craft: '合成',
  mine: '挖矿',
};

/** 一张子单的标题（`job.skill` + `job.args.item`）。 */
export function stepTitle(job?: BoardJobLike | null): string {
  if (!job) return '（未知步骤）';
  const item = job.args?.item;
  if (typeof item === 'string' && ITEM_LABEL[item]) return ITEM_LABEL[item];
  const skill = String(job.skill ?? '');
  if (typeof item === 'string' && item) return `${SKILL_LABEL[skill] ?? (skill || '干活')}：${item}`;
  if (SKILL_LABEL[skill]) return SKILL_LABEL[skill];
  if (job.title) return String(job.title);
  return skill || '（未知步骤）';
}

function createdMs(job?: BoardJobLike | null): number {
  const n = Number(job?.createdAt ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 在任务板里找「第一夜」的**父单**：`skill === 'first_night'` 且没有 `parentId`。
 *
 * 为什么要判 `parentId`：子单的 skill 是 `obtain`/`sleep`/`eat`，不会撞名；但父单会被
 * `rollupParent` 推来推去，所以取"最新的那张"才跟得上玩家刚点的那一次
 * （同一局连开几夜/历史父单会同时存在）。
 */
export function findNightParent(jobs?: BoardJobLike[] | null): BoardJobLike | null {
  const list = Array.isArray(jobs) ? jobs : [];
  const parents = list.filter((j) => !!j
    && j.skill === FIRST_NIGHT_SKILL
    && (j.parentId == null || j.parentId === ''));
  if (!parents.length) return null;
  return parents.reduce((best, j) => (createdMs(j) >= createdMs(best) ? j : best), parents[0]);
}

/** 父单下的**直接**子单（按创建顺序 = 她做事的顺序）。孙子单（`obtain` 自己拆的）不算步骤。 */
export function nightSteps(jobs?: BoardJobLike[] | null, parentId?: string | null): BoardJobLike[] {
  const list = Array.isArray(jobs) ? jobs : [];
  if (parentId == null || parentId === '') return [];
  return list
    .filter((j) => !!j && j.parentId != null && String(j.parentId) === String(parentId))
    .slice()
    .sort((a, b) => (createdMs(a) - createdMs(b)) || String(a.id ?? '').localeCompare(String(b.id ?? '')));
}

/** 子单的进度（`board_store` 的 `progress:{count,want}`；没有就不编）。 */
export function stepProgressText(job?: BoardJobLike | null): string {
  const p = job?.progress;
  if (!p) return '';
  const done = Number(p.count);
  const total = Number(p.want);
  if (!Number.isFinite(done) && !Number.isFinite(total)) return '';
  const label = typeof p.item === 'string' && p.item ? `（${p.item}）` : '';
  return `已采集 ${Number.isFinite(done) ? done : 0}/${Number.isFinite(total) ? total : '?'}${label}`;
}

/**
 * 整体进度：`{done,total,text}`。
 *
 * `done` 只数**已终结为完成**的子单 —— 卡住的、取消的、失败的一律不进分子（进度不许虚高）。
 */
export function progressOf(steps?: BoardJobLike[] | null): { done: number; total: number; text: string } {
  const list = Array.isArray(steps) ? steps : [];
  const total = list.length;
  const done = list.filter((j) => String(j?.state ?? '') === 'done').length;
  return { done, total, text: total ? `${done}/${total}` : '' };
}

/**
 * 失败码 → 「谁该出手」。
 *
 * 三类**必须**被说成"队友在请求协助"（需求 3）：缺工具/材料、寻路卡住、玩家不在身边。
 * 其余码照实说"没做成"，不假装她在求助，也不假装成功。
 */
const TOOL_CODES = new Set(['NO_TOOL', 'NO_ITEM', 'NO_RECIPE', 'NO_WORKSTATION', 'INVENTORY_FULL']);
const PATH_CODES = new Set([
  'NO_PATH', 'STUCK', 'NO_REACH', 'OUT_OF_REACH', 'TIMEOUT',
  'NO_MOVE', 'HEIGHT_MISS', 'NOT_CLIMBABLE', 'NO_FLOOR', 'UNSAFE', 'LIQUID_RISK',
]);
const PLAYER_CODES = new Set(['NO_PLAYER', 'PLAYER_LEFT', 'PLAYER_GONE', 'NO_TARGET']);
const INTERRUPT_CODES = new Set(['INTERRUPTED', 'PREEMPTED', 'LEASE_LOST']);

/**
 * 需要玩家出手的三类（缺工具 / 路走不通 / 你不在身边）。
 *
 * 这个集合就是需求 3 的落点：**在里面 ⇒ 界面说"队友在请求协助"**；
 * 不在里面（被打断 / 未知码）就照实说 —— 不把"她被打断"包装成"她在求你"。
 */
const ASSIST_KINDS = new Set<string>(['tool', 'path', 'player']);

/** 中文说明（`label` 为什么会这样 / `ask` 玩家该做什么）。 */
const KIND_TEXT: Record<string, { label: string; ask: string }> = {
  tool: { label: '缺工具或材料', ask: '把工具/材料补上（或把箱子里的料给她），再点一次「重试」' },
  path: { label: '路走不通（寻路卡住）', ask: '把她带到开阔处，或换一片林子/山脚再试' },
  player: { label: '你不在她身边', ask: '回到她附近（或告诉她你在哪），她会接着做' },
  interrupted: { label: '被打断了（不是失败）', ask: '这是正常的 —— 想继续就点「重试」' },
  other: { label: '没做成', ask: '看一眼下面的原始原因；需要的话点「重试」' },
};

export interface FailureClass {
  kind: string;
  label: string;
  ask: string;
  assistance: boolean;
}

/**
 * 判一次失败属于哪一类，并给出**她能听懂、玩家能照做**的一句话。
 *
 * @param code 失败码（子单的 `result.code`；也可传 null 让它按文字兜底）
 * @param message 原始 message（只在没有码时参与判断，避免"猜错还盖住真原因"）
 */
export function classifyFailure(code?: string | null, message?: string | null): FailureClass {
  const c = String(code ?? '').trim().toUpperCase();
  const text = String(message ?? '');
  const kind = TOOL_CODES.has(c) ? 'tool'
    : PATH_CODES.has(c) ? 'path'
      : PLAYER_CODES.has(c) ? (isPlayerish(c, text) ? 'player' : 'other')
        : INTERRUPT_CODES.has(c) ? 'interrupted'
          : sniff(text);
  const words = KIND_TEXT[kind] ?? KIND_TEXT.other;
  return { kind, label: words.label, ask: words.ask, assistance: ASSIST_KINDS.has(kind) };
}

/** `NO_TARGET` 既可能是"附近没有目标方块"，也可能是"找不到玩家" —— 靠文字分辨。 */
function isPlayerish(code: string, text: string): boolean {
  if (code !== 'NO_TARGET') return true;
  return /玩家|player|你不在|离开|离线|找不到/.test(text);
}

/** 没有码时的文字兜底（只在真的没有 code 时才用）。 */
function sniff(text?: string | null): string {
  const t = String(text ?? '');
  if (!t) return 'other';
  if (/NO_TOOL|缺工具|没有镐|NO_ITEM|缺材料|料不够|材料不够/.test(t)) return 'tool';
  if (/NO_PATH|寻路|过不去|走不通|卡住|STUCK|超时/.test(t)) return 'path';
  if (/玩家|player.*(left|offline|not found)|你不在|离开/.test(t)) return 'player';
  if (/INTERRUPTED|被打断|取消/.test(t)) return 'interrupted';
  return 'other';
}

/** 子单（板上单）的展示视图。 */
export interface BoardStepView {
  id: string;
  title: string;
  label: string;
  tone: string;
  detail: string;
  reason: string;
  assistance: boolean;
  assistText: string;
  canRetry: boolean;
}

export function describeBoardJob(job?: BoardJobLike | null): BoardStepView {
  const state = String(job?.state ?? '');
  const code = job?.result?.code ?? job?.interrupted?.code ?? '';
  const message = job?.result?.message ?? job?.interrupted?.message ?? '';
  const cls = classifyFailure(code, message);
  const prog = stepProgressText(job);
  const title = stepTitle(job);
  const reason = code ? `${code}${message ? `：${message}` : ''}` : String(message ?? '');
  const stuck = state === 'blocked' || state === 'failed' || state === 'paused';
  return {
    id: String(job?.id ?? ''),
    title,
    label: boardStateLabel(state),
    tone: boardStateTone(state),
    detail: prog || (typeof job?.why === 'string' ? job.why : ''),
    reason,
    assistance: cls.assistance && stuck,
    assistText: cls.assistance && stuck ? `「${title}」${cls.label} —— ${cls.ask}` : '',
    // 卡住/失败/暂停的子单可以放回 ready（复用 `board:set-state`；与"作业重试"是两件事）
    canRetry: stuck,
  };
}

/** 面板作业（t4 的 `job:*`）的展示视图。 */
export interface PanelJobView {
  id: string;
  label: string;
  tone: string;
  reason: string;
  progressText: string;
  assistance: boolean;
  assistText: string;
  settleHint: string;
}

/**
 * 一条**面板作业**的展示视图。
 *
 * ★ 一个诚实的细节：`!do("first_night","")` 走"命令直接执行"这条路，成功/失败都是**一行回复**
 *   （`formatActionOutcome`），于是面板作业会被 `mindserver_proxy._succeedJob` 记成
 *   `succeeded`（`settledBy:'reply'`）。所以这里**不把 `succeeded` 当成"策略成功了"**：
 *   真正的成败在子单上（见 `summarizeNight`）。作业视图只说"接单/在跑/已回话/被停止"。
 */
export function describePanelJob(job?: PanelJobLike | null): PanelJobView {
  const state = String(job?.state ?? '');
  const cls = classifyFailure(null, job?.reason ?? job?.detail ?? '');
  const p = job?.progress;
  const hasP = !!p && (Number.isFinite(Number(p.done)) || Number.isFinite(Number(p.total)));
  const progressText = hasP
    ? `${Number.isFinite(Number(p?.done)) ? Number(p?.done) : 0}/${Number.isFinite(Number(p?.total)) ? Number(p?.total) : '?'}${p?.label ? `（${p.label}）` : ''}`
    : '';
  const failed = state === PANEL_STATE.FAILED;
  return {
    id: String(job?.id ?? ''),
    label: panelStateLabel(state),
    tone: panelStateTone(state),
    reason: String(job?.reason ?? '').trim(),
    progressText,
    assistance: cls.assistance && failed,
    assistText: cls.assistance && failed ? `${cls.label} —— ${cls.ask}` : '',
    settleHint: job?.settledBy === 'reply' ? '（她是"回了一句话"就结束的，不是结构化结果）' : '',
  };
}

/** 在面板作业列表里挑出"第一夜"那一条（新的在前；重试会开**新作业**）。 */
export function pickNightJob(panelJobs?: PanelJobLike[] | null): PanelJobLike | null {
  const list = Array.isArray(panelJobs) ? panelJobs : [];
  const hits = list.filter((j) => !!j && typeof j.message === 'string' && j.message.includes(FIRST_NIGHT_SKILL));
  if (!hits.length) return null;
  return hits.reduce((best, j) => (Number(j.createdAt ?? 0) >= Number(best.createdAt ?? 0) ? j : best), hits[0]);
}

/** `summarizeNight` 的返回（组件只渲染它，不再自己算）。 */
export interface NightView {
  job: PanelJobLike | null;
  jobView: PanelJobView | null;
  parent: BoardJobLike | null;
  steps: BoardStepView[];
  progress: { done: number; total: number; text: string };
  progressText: string;
  assistance: string[];
  allDone: boolean;
  running: boolean;
}

/**
 * 把"面板作业 + 板上父单/子单"合成一个**可以直接画**的视图。
 *
 * 进度优先用面板作业自带的（`progress:{done,total}`，如 `!collectBlocks` 的 2/4）；
 * 没有就用子单的真实进度兜底（第一夜就是这么拿到 2/4 的）—— 两者都没有就留空，不写 0/0。
 */
export function summarizeNight(input?: { panelJobs?: PanelJobLike[] | null; boardJobs?: BoardJobLike[] | null } | null): NightView {
  const panelJobs = input?.panelJobs ?? [];
  const boardJobs = input?.boardJobs ?? [];
  const job = pickNightJob(panelJobs);
  const jobView = job ? describePanelJob(job) : null;
  const parent = findNightParent(boardJobs);
  const rawSteps = parent ? nightSteps(boardJobs, parent.id) : [];
  const progress = progressOf(rawSteps);
  const steps = rawSteps.map((s) => describeBoardJob(s));
  const assistance = steps.filter((s) => s.assistance).map((s) => s.assistText).filter(Boolean);
  const allDone = progress.total > 0 && progress.done === progress.total;
  const jobState = String(job?.state ?? '');
  const running = jobState === PANEL_STATE.RUNNING
    || jobState === PANEL_STATE.ACCEPTED
    || rawSteps.some((s) => ['claimed', 'running'].includes(String(s.state ?? '')));
  return {
    job,
    jobView,
    parent,
    steps,
    progress,
    progressText: jobView?.progressText || progress.text || '',
    assistance,
    allDone,
    running,
  };
}
