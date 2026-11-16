/**
 * api 层总入口：**事件名 → 契约** 的注册表 + 生成器用的 schema 清单。
 *
 * ★ 两个消费者，一份真相：
 *   1. 服务端（`mindserver.js`）在**入站**处按事件名查 schema 校验参数；
 *      `tools/gen_api_types.mjs` 读 `SCHEMAS` 生成 `web/src/api/types.gen.ts`。
 *   2. 二者都只 import 本文件 —— 不存在"生成器的清单"和"运行时的清单"两份，
 *      所以**不会出现"类型生成了但没校验"或"校验了但类型没生成"的漂移**。
 *
 * ★ 与 `events.js` 的分工：
 *   `events.js` 是骨架期的通用登记表（`defineEvent` / `parseEventPayload`，含示例事件）。
 *   本文件是**已接线**事件的清单：名字与 `mindserver.js` / `mindserver_proxy.js` 里的
 *   真实 `socket.on(...)` / `socket.emit(...)` **逐字一致**（每条都写了出处行）。
 *   两者不合并，是因为 `events.js` 的示例条目带 `exampleOnly: true`，
 *   合并会让"哪些已经接上真线"这件事重新变模糊。
 */

import * as agentsApi from './agents.js';
import * as terrainApi from './terrain.js';

/**
 * 已接线事件的契约登记表：`事件名 → { schema, direction, summary, source }`。
 *
 * `direction`：
 *   · `'out'` 服务端 → 客户端（目前只有 `state-update`）；
 *   · `'in'`  客户端 → 服务端（入站，必须校验）。
 *
 * `source` 写**出处**（文件 + 函数），因为事件名最容易在这里写错一个字符。
 */
export const EVENT_SCHEMAS = new Map([
    ['state-update', {
        schema: agentsApi.StateUpdatePayload,
        direction: 'out',
        summary: '服务端每秒（内容变化时 + 10s 心跳）广播的所有 bot 全量状态',
        source: 'mindserver.js broadcastStates() → listener.emit(\'state-update\', states)',
    }],
    ['request-terrain', {
        schema: terrainApi.TerrainRequest,
        direction: 'in',
        summary: '面板拉取某只 bot 的 3D 地形（opts 部分；agentName 是独立参数）',
        source: 'mindserver.js socket.on(\'request-terrain\', (agentName, opts, cb))',
    }],
    ['get-terrain', {
        schema: terrainApi.TerrainRequest,
        direction: 'in',
        summary: '控制面转发给 agent 的地形拉取请求（与 request-terrain 同一份 opts 契约）',
        source: 'mindserver_proxy.js socket.on(\'get-terrain\', (opts, callback))',
    }],
    ['start-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '启动一只 bot（参数元组 [agentName, {requestId}?]；ack 不计入契约）',
        source: 'mindserver.js socket.on(\'start-agent\', …)（SEC-07 幂等）',
    }],
    ['stop-agent', {
        schema: agentsApi.AgentControlArgs,
        direction: 'in',
        summary: '停止一只 bot（参数元组 [agentName, {requestId}?]；ack 不计入契约）',
        source: 'mindserver.js socket.on(\'stop-agent\', …)（SEC-07 幂等）',
    }],
]);

/**
 * 生成器（`tools/gen_api_types.mjs`）要 emit 的 schema 清单。
 *
 * ★ 为什么单独列一份（而不是扫 `export`）：不是所有导出都是 schema
 *   （`describeIssues` 是函数、`TerrainBBox` 是内部结构）。清单里的每一条都会变成
 *   `types.gen.ts` 里的一个具名类型，**名字即契约名**，所以名字要稳（改名就是破坏性变更）。
 */
export const SCHEMAS = Object.freeze({
    // agents 域
    Vec3: agentsApi.Vec3,
    FullState: agentsApi.FullState,
    AgentStateEntry: agentsApi.AgentStateEntry,
    StateUpdatePayload: agentsApi.StateUpdatePayload,
    RequestMeta: agentsApi.RequestMeta,
    AgentControlArgs: agentsApi.AgentControlArgs,
    // terrain 域
    TerrainRequest: terrainApi.TerrainRequest,
    TerrainBBox: terrainApi.TerrainBBox,
    TerrainFailPoint: terrainApi.TerrainFailPoint,
    TerrainSuccess: terrainApi.TerrainSuccess,
    TerrainFailure: terrainApi.TerrainFailure,
    TerrainResponse: terrainApi.TerrainResponse,
});

/**
 * 按事件名校验一次载荷，返回 `{ok:true,data}` 或 `{ok:false,reason}`。
 *
 * ★ 失败**不抛**：调用方要把"客户端发了脏参数"映射成**协议错误回执**
 *   （`get-terrain` 就是 `{ok:false, reason}`），而不是让异常冒到 socket 层
 *   —— 那种表现是"连接莫名断开"，排障时完全看不出是参数问题。
 * ★ 事件未登记**要抛**：那是**编程错误**（谁加了个 handler 忘了登记契约），
 *   静默放过等于让契约变成摆设。
 *
 * @param {string} event
 * @param {unknown} payload
 * @returns {{ok: true, data: unknown} | {ok: false, reason: string}}
 */
export function parseEvent(event, payload) {
    const entry = EVENT_SCHEMAS.get(event);
    if (!entry) {
        throw new Error(`事件 ${event} 未在 src/api/index.js 登记（先登记契约，再接 handler）`);
    }
    const parsed = entry.schema.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    const issues = (parsed.error.issues ?? []).slice(0, 5)
        .map((i) => `${i.path.length ? i.path.join('.') : '(根)'}: ${i.message}`)
        .join('；');
    return { ok: false, reason: `${event} 载荷非法：${issues}` };
}

/** 已登记的事件名（排序，便于文档/诊断稳定输出）。 */
export function listEventSchemas() {
    return [...EVENT_SCHEMAS.keys()].sort();
}

export { agentsApi, terrainApi };
export * from './agents.js';
export * from './terrain.js';
