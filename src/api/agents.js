/**
 * agents 域的契约（zod）—— `state-update` 与面板控制事件入参。
 *
 * ★ 为什么先做这两个（而不是把 40 多个事件都登记一遍）：
 *   · `state-update` 是**字段最全**、也是唯一每秒都在跑的载荷；
 *   · `WEB-01/WEB-002`「一条脏行整页白屏」的根因就是它的形状没有单一真相
 *     （服务端在首次取状态超时后会发 `{error}`，前端把它当 FullState 用 ⇒ `gameplay.health` 取到 undefined）。
 *     契约立起来后，"什么算合法状态"只有这一处答案。
 *   · `start-agent` / `stop-agent` 是 SEC-07 幂等键（`{requestId}` meta）的落点，
 *     它的参数位置（meta 在倒数第二、ack 永远最后）必须是**写下来的**，不能靠每个人记得。
 *
 * 事实来源（不是猜的）：
 *   · `src/agent/library/full_state.js`（服务端**生产** FullState 的那 60 行）
 *   · `src/mindcraft/mindserver.js` 的 `broadcastStates()`（追加 `sampledAt` / `sampleStale`，
 *     失败时该 agent 的条目变成 `{error}`）
 *   · `web/src/api/types.ts` 的 `FullState`（手抄版，用于核对"客户端到底读哪些字段"）
 *   · `web/src/stores/agents.ts` 的 `isFullState()`（客户端现有判据，本契约必须**不弱于**它）
 */

import { z } from 'zod';

// ─────────────────────────────────────────────────────────────────────────────
// state-update
// ─────────────────────────────────────────────────────────────────────────────

/** 世界坐标（`getPosition` 已经 `toFixed(2)`，所以是普通 number，不是 int）。 */
export const Vec3 = z.object({
    x: z.number(),
    y: z.number(),
    z: z.number(),
});

/**
 * 一只 bot 的完整状态。
 *
 * 严格程度的选择：**loose（允许未知字段）**。
 *   理由：这是"服务端 → 前端"的出站广播，服务端每加一个诊断字段（`sampledAt` 就是后来加的）
 *   都不该让整包校验红掉 —— 那会训练人"看到告警就忽略"。
 *   反过来，**必需字段**一个都不能少：少一个正是白屏的原因。
 *   所以：必填 = 生产端一定给且前端一定要读的字段；额外字段放行。
 */
export const FullState = z.looseObject({
    name: z.string().min(1),
    gameplay: z.looseObject({
        position: Vec3,
        dimension: z.string(),
        gamemode: z.string(),
        health: z.number(),
        hunger: z.number(),
        biome: z.string(),
        weather: z.string(),
        timeOfDay: z.number(),
        timeLabel: z.string(),
    }),
    action: z.looseObject({
        current: z.string(),
        kind: z.string(),
        isIdle: z.boolean(),
    }),
    surroundings: z.looseObject({
        below: z.string(),
        legs: z.string(),
        head: z.string(),
        /** 头上 32 格内第一个非空气方块名；没有则 undefined（生产端可能不写这个键） */
        firstBlockAboveHead: z.string().optional(),
    }),
    inventory: z.looseObject({
        /** 物品名 → 数量。**这是 WEB-01 白屏的直接触发点之一**（取 `counts.xxx` 时 counts 缺失就崩） */
        counts: z.record(z.string(), z.number()),
        stacksUsed: z.number().int().min(0),
        totalSlots: z.number().int().min(0),
        equipment: z.looseObject({
            helmet: z.string().nullable(),
            chestplate: z.string().nullable(),
            leggings: z.string().nullable(),
            boots: z.string().nullable(),
            mainHand: z.string().nullable(),
        }),
    }),
    nearby: z.looseObject({
        humanPlayers: z.array(z.string()),
        botPlayers: z.array(z.string()),
        entityTypes: z.array(z.string()),
    }),
    modes: z.looseObject({ summary: z.string() }).optional(),
    /** 朝向；拿不到时生产端给 `null`（不是省略） */
    facing: z.object({ name: z.string(), text: z.string() }).nullable(),
    /** 最近一次动作失败；生产端给 `{}`/任意结构或 null，契约只管"是 null 还是别的" */
    lastFailure: z.unknown().nullable(),
    /** ★ 由 `mindserver.broadcastStates()` 追加：最后一次**成功采样**的时刻（前端用它算数据年龄） */
    sampledAt: z.number().int().min(0).optional(),
    /** ★ 同上：这一帧是不是"沿用上次的旧帧" */
    sampleStale: z.boolean().optional(),
});

/**
 * 单只 bot 在 `state-update` 里的一格。
 *
 * 失败时服务端发 `{error: "..."}`（**不是** FullState）——把它显式建模成联合的第二个分支，
 * 而不是让前端用 `(v as any).gameplay.health` 去撞运气。
 */
export const AgentStateEntry = z.union([
    FullState,
    z.looseObject({ error: z.string().min(1) }),
]);

/**
 * `state-update` 的完整载荷：`Record<agentName, FullState | {error}>`。
 *
 * ★ 为什么是 record 而不是 array：协议就是"以 bot 名为键的对象"（`mindserver.js:208`
 *   `listener.emit('state-update', states)`，`states` 由 `states[name] = ...` 累出来的）。
 *   把这一点写进契约，前端就不必再猜 `Object.entries` 之外还能不能拿到名字。
 */
export const StateUpdatePayload = z.record(z.string(), AgentStateEntry);

// ─────────────────────────────────────────────────────────────────────────────
// 面板控制事件入参（start-agent / stop-agent / restart-agent / destroy-agent）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SEC-07 的幂等 meta。
 *
 * 协议形状（`docs/audit-r11/fix-web-rest.md` §3.1，与 `web/src/api/socket.ts` 逐字一致）：
 *   `emit(event, ...args, { requestId }, ackCallback)` —— meta 在**倒数第二**，ack 永远**最后一位**。
 * 服务端只当**不透明字符串**键，不解析格式（UUIDv4 或 `rid-<ts36>-...` 都可能）。
 */
export const RequestMeta = z.looseObject({
    requestId: z.string().min(1),
});

/**
 * 控制事件的参数元组（**不含**最后的 ack 回调 —— 函数没法进 JSON 契约，
 * 也不能让"少传一个参数"变成"ack 被当成 meta"）。
 *
 * `[agentName]`（老客户端，无 meta）或 `[agentName, {requestId}]`（SEC-07 客户端）。
 */
export const AgentControlArgs = z.tuple([
    z.string().min(1),
    RequestMeta.optional(),
]);

// ─────────────────────────────────────────────────────────────────────────────
// 薄封装：`{ok:true,data}` / `{ok:false,reason}`（失败给**人读**原因，不抛）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 zod 的 issues 压成一句人读的原因（**带字段路径**，否则等于没说）。
 * 最多列 5 条：脏数据可能是整页，读日志的人只需要知道"哪里、为什么、还有多少"。
 *
 * @param {import('zod').ZodError} error
 * @returns {string}
 */
export function describeIssues(error) {
    const issues = (error?.issues ?? []).slice(0, 5).map((i) => {
        const path = i.path.length ? i.path.join('.') : '(根)';
        return `${path}: ${i.message}`;
    });
    const more = (error?.issues?.length ?? 0) > 5 ? ` …另有 ${error.issues.length - 5} 处` : '';
    return issues.join('；') + more;
}

/**
 * 校验一次 `state-update` 载荷（服务端 → 前端）。
 *
 * @param {unknown} payload
 * @returns {{ok: true, data: Record<string, any>} | {ok: false, reason: string, badKeys: string[]}}
 */
export function parseStateUpdate(payload) {
    const parsed = StateUpdatePayload.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    // ★ 逐条定位，并给出**具体哪个字段坏了**。
    //   为什么不能只回 union 的 "Invalid input"：`AgentStateEntry` 是联合，
    //   联合失败时 zod 只报"两个分支都不匹配"——对排障等于没说。
    //   所以这里对每个坏条目再单独跑一次 FullState，拿到真正的字段路径
    //   （这正是 WEB-01「一条脏行整页白屏」最需要的那句提示）。
    const badKeys = [];
    const details = [];
    if (payload && typeof payload === 'object') {
        for (const [name, entry] of Object.entries(payload)) {
            if (AgentStateEntry.safeParse(entry).success) continue;
            badKeys.push(name);
            if (details.length >= 3) continue;          // 最多解释 3 条，别把一行日志刷成十行
            const asState = FullState.safeParse(entry);
            const why = asState.success
                ? '未知条目形状'
                : describeIssues(asState.error);
            details.push(`${name} → ${why}`);
        }
    }
    const detail = details.length ? details.join('；') : describeIssues(parsed.error);
    return { ok: false, reason: `state-update 形状非法：${detail}`, badKeys };
}

/**
 * 校验一次控制事件的**参数列表**（含 SEC-07 的 meta）。
 *
 * ★ 特别处理"老客户端不带 meta"：`['bot']` 这种一元组是**合法**的（向后兼容），
 *   绝不能因为少一个 meta 就拒掉 —— 那会把兼容性 bug 伪装成安全问题。
 *
 * @param {unknown[]|unknown} args socket 收到的参数（不含 ack）
 * @returns {{ok: true, data: {name: string, requestId: (string|null)}}
 *          | {ok: false, reason: string}}
 */
export function parseAgentControlArgs(args) {
    const list = Array.isArray(args) ? args : [args];
    const parsed = AgentControlArgs.safeParse(list);
    if (!parsed.success) {
        return { ok: false, reason: `控制事件参数非法：${describeIssues(parsed.error)}` };
    }
    const [name, meta] = parsed.data;
    return { ok: true, data: { name, requestId: meta?.requestId ?? null } };
}

export default {
    Vec3,
    FullState,
    AgentStateEntry,
    StateUpdatePayload,
    RequestMeta,
    AgentControlArgs,
    parseStateUpdate,
    parseAgentControlArgs,
    describeIssues,
};
