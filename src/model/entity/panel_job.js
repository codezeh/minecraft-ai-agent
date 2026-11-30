/**
 * 面板作业**协议**（词法判据 + 状态名 + id 生成）—— 纯叶子，零依赖。
 *
 * 为什么把它和 `panel_jobs.js`（作业登记处）分开：
 *   **服务端进程**也要判一次"这条消息是不是有副作用的快捷指令"（它要在 ack 里带回 jobId），
 *   而服务端**不该**持有一份作业登记处 —— 作业的真相在**执行它的那个 agent 子进程**里
 *   （`mindserver_proxy._onSendMessage` 才是真正跑指令的地方）。
 *   所以把"判据"抽成叶子给两边共用，把"状态"留在 agent 侧。
 *   这样"服务端有一个永远空的作业表"这种鬼东西不会出现。
 *
 * 本文件只允许纯数据与纯函数：不许 import 任何东西，不许碰 socket / 文件 / mineflayer。
 * 判据表被 `tools/panel_job_unit.mjs` 钉在真实命令表上（新增命令必须表态）。
 */

/**
 * 作业状态（**唯一**定义处；`job:changed` / `job:list` / ack 里的字符串只能是这五个）。
 */
export const JOB_STATE = Object.freeze({
    ACCEPTED: 'accepted',
    RUNNING: 'running',
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
});
/** 五个合法状态的数组形式（API/契约生成器使用）。 */
export const JOB_STATES = Object.freeze(Object.values(JOB_STATE));



/** 终态集合（不可再迁移；重试是**新作业**，不是把终态改回 running）。 */
export const TERMINAL_STATES = Object.freeze([
    JOB_STATE.SUCCEEDED, JOB_STATE.FAILED, JOB_STATE.CANCELLED,
]);

/** 作业 id 的形状（由 `newJobId()` 生成；接收方只做形状校验，不对内容做业务假设）。 */
export const JOB_ID_RE = /^job-[0-9a-z][0-9a-z-]{3,47}$/;

/** 每只 bot 保留多少条作业（超上限时最旧的终态先淘汰）。 */
export const MAX_JOBS = 200;

/**
 * **有副作用**的快捷指令：会让 bot 改变游戏状态（方块 / 物品 / 容器 / 实体）
 * 或**占用她一段可观的执行时间**。只有这些进状态机；普通聊天与查询指令保持原样。
 */
export const SIDE_EFFECT_COMMANDS = Object.freeze([
    '!newAction',           // 生成并执行代码（最危险的一条，必须能看到结果）
    '!followEntity', '!goToPlayer', '!followPlayer', '!goToCoordinates', '!walkTo',
    '!moveAway', '!goToRememberedPlace',
    '!givePlayer', '!consume', '!equip', '!putInChest', '!takeFromChest', '!discard',
    '!collectBlocks',       // ← 需求里点名的「砍木头」
    '!craftRecipe', '!smeltItem', '!clearFurnace', '!placeHere', '!buildPlatform',
    '!attack', '!attackPlayer', '!goToBed', '!digDown', '!goToSurface', '!useOn',
    '!tradeWithVillager', '!startConversation', '!endConversation', '!stay',
    '!do',                  // 复合技能（first_night / shelter …）也是"干一件有副作用的事"
]);

/**
 * **不进**状态机的命令（每条都要有理由；与 SIDE_EFFECT 一起必须**恰好覆盖**真实命令表，
 * `tools/panel_job_unit.mjs` 会红着提醒你：新增命令必须表态）。
 *
 * 三类：
 *   · 控制类：`!stop` 是"停"本身（给它开作业会变成"停止的停止"）；
 *     `!stfu` / `!restart` / `!clearChat` 只动输出与进程，不动世界。
 *   · 查询类：`!searchForBlock` / `!searchForEntity` / `!viewChest` / `!showVillagerTrades`
 *     只读世界；"重试一个查询"对玩家没有意义。
 *   · 记忆 / 模式 / 板务 / 视线：瞬时、幂等、无世界副作用。
 */
export const NOT_SIDE_EFFECT_COMMANDS = Object.freeze([
    '!stop', '!stfu', '!restart', '!clearChat',
    '!searchForBlock', '!searchForEntity', '!viewChest', '!showVillagerTrades',
    '!rememberHere', '!setMode', '!goal', '!endGoal', '!addJob', '!jobs', '!cancelJob',
    '!lookAtPlayer', '!lookAtPosition',
    // ★ 查询类**全部**（`queries.js` 的 queryList）：只读世界/读配置，没有世界副作用。
    //   列全而不是"默认放行"：这条判据的失败方向必须是"漏一个就红"（tools/panel_job_unit.mjs），
    //   不是"没写就当只读"——把写世界的命令漏成只读，比多给一条查询加状态危险得多。
    '!stats', '!inventory', '!nearbyBlocks', '!craftable', '!entities', '!modes',
    '!savedPlaces', '!checkBlueprintLevel', '!checkBlueprint', '!getBlueprint',
    '!getBlueprintLevel', '!getCraftingPlan', '!searchWiki', '!skillDoc', '!checkTask',
    '!survey', '!hazards', '!forgetHazards', '!plan', '!map', '!listSkills',
]);

const SIDE_EFFECT = new Set(SIDE_EFFECT_COMMANDS);

/** 命令行的**词法**识别（`!cmd(...)` / `!cmd 参数`），与 `command_core.js` 同一条口径。 */
const LEADING_COMMAND_RE = /^\s*(!\w+)/;

/**
 * 这条面板消息是不是"有副作用的快捷指令"？
 *
 * 只认**以 `!命令` 开头**的消息。普通聊天（"帮我砍点木头"）走模型自由选择，不产生作业 ——
 * 那种情况连"要执行什么"都还不知道，给它挂状态等于编造语义。
 *
 * @param {any} message
 * @returns {{sideEffect:boolean, command:(string|null), text:string}}
 */
export function classifyPanelMessage(message) {
    const text = typeof message === 'string' ? message : '';
    const m = LEADING_COMMAND_RE.exec(text);
    const command = m ? m[1] : null;
    return {
        sideEffect: command != null && SIDE_EFFECT.has(command),
        command,
        text,
    };
}

/** 生成作业 id（服务端接单时用；agent 侧重试时用同一个生成器，形状因此一致）。 */
export function newJobId(now = Date.now()) {
    const t = Math.max(0, Number(now) || 0).toString(36);
    const r = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    return `job-${t}-${r}`;
}
