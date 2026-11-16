/**
 * 事件注册表（api 层）—— **协议契约的唯一登记处**。
 *
 * ★ 这解决什么问题：现在 socket 事件的"形状"散落在 `mindserver.js` 的
 *   `sock.on('x', (payload) => {...})` 里 —— 想回答「`task:added` 到底带哪些字段」
 *   只能去读处理函数，而处理函数里还混着业务。事件注册表把"形状"提出来，
 *   让 controller 只做「按登记表校验 → 调 service → 组装返回」。
 *
 * ★ 边界（务必读完再往里加东西）：
 *   · 这里只放 **名字 + payload schema + 一句话说明**；
 *   · 不放处理逻辑（那是 controller）、不放业务判断（那是 logic）、不放 SQL（那是 dao）；
 *   · 名字必须与真实协议**逐字一致**（大小写、冒号都算）。骨架期没有接线，
 *     所以本文件只登记了少量示例事件并在注释里标明「示例，接线时对齐 mindserver.js」——
 *     宁可少登记，也不要编一个协议里不存在的名字（那会让后来的人按假契约开发）。
 */

import { z } from 'zod';

/**
 * @typedef {Object} EventContract
 * @property {string} name 事件名（与协议逐字一致）
 * @property {import('zod').ZodTypeAny} payload 负载 schema
 * @property {string} summary 一句话说明（给面板/文档/日志看）
 * @property {boolean} [exampleOnly] true = 骨架期示例，接线时需与 mindserver.js 对齐
 */

/** @type {Map<string, EventContract>} */
const registry = new Map();

/**
 * 登记一个事件契约。
 *
 * @param {string} name 事件名
 * @param {import('zod').ZodTypeAny} payload zod schema
 * @param {{summary: string, exampleOnly?: boolean}} meta
 * @returns {EventContract} 登记结果（便于本文件里 `export const` 出去）
 * @throws {Error} 名字或 schema 不合法、或重名登记
 */
export function defineEvent(name, payload, meta) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('defineEvent: name 必须是非空字符串');
    if (!payload || typeof payload.safeParse !== 'function') throw new Error(`defineEvent(${name}): payload 必须是 zod schema`);
    if (!meta || typeof meta.summary !== 'string' || meta.summary === '') throw new Error(`defineEvent(${name}): 必须给 summary`);
    if (registry.has(name)) throw new Error(`defineEvent(${name}): 事件已登记（重复登记会让"以谁为准"变成运气问题）`);
    const contract = { name, payload, summary: meta.summary, exampleOnly: meta.exampleOnly === true };
    registry.set(name, contract);
    return contract;
}

/**
 * 取一个事件的契约。
 * @param {string} name
 * @returns {EventContract|undefined}
 */
export function getEvent(name) {
    return registry.get(name);
}

/** @returns {string[]} 已登记的事件名（排序后，便于文档/诊断稳定输出） */
export function listEvents() {
    return [...registry.keys()].sort();
}

/**
 * 按契约校验一次入站负载。
 *
 * ★ 为什么返回 `{ok, data|issues}` 而不直接抛：controller 要把校验失败**映射成协议错误**
 *   回给客户端（而不是让异常冒到 socket 层变成"连接莫名断开"）。是否抛由调用方决定。
 *
 * @param {string} name 事件名
 * @param {unknown} raw 客户端发来的原始负载
 * @returns {{ok: true, data: unknown, contract: EventContract}
 *          | {ok: false, issues: {path: string, message: string}[], contract: EventContract|null}}
 * @throws {Error} 事件未登记（这是**编程错误**，不是客户端错误，所以抛）
 */
export function parseEventPayload(name, raw) {
    const contract = registry.get(name);
    if (!contract) {
        throw new Error(`事件 ${name} 未在 api/events.js 登记 —— 先 defineEvent 再加处理函数（否则形状没有单一真相）`);
    }
    const parsed = contract.payload.safeParse(raw);
    if (parsed.success) return { ok: true, data: parsed.data, contract };
    return {
        ok: false,
        contract,
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
}

/**
 * 清空登记表 —— **只给自测用**。
 * 生产代码不许调用（清空会让已接线的事件失去契约校验而静默放行，比没有注册表更危险）。
 */
export function __resetEventsForTests() {
    registry.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// 骨架期登记的示例事件
// ★ exampleOnly: true = 名字/形状**尚未**与 mindserver.js 对齐。接线时必须逐个核对
//   （grep `sock.on('` 找真实名字），对不上的改这里而不是在 controller 里悄悄放宽。
// ─────────────────────────────────────────────────────────────────────────────

export const EV_BOARD_TASKS_REQUEST = defineEvent(
    'board:tasks:request',
    z.object({ boardId: z.string().min(1).optional() }),
    { summary: '面板请求任务列表（示例；接线时对齐 mindserver.js 的真实事件名）', exampleOnly: true }
);

export const EV_CONNECTION_DESCRIBE_REQUEST = defineEvent(
    'connection:describe:request',
    z.object({}).strict(),
    { summary: '请求当前部署形态的自描述（示例；本骨架里 connection.describeDeployment 已有真实实现）', exampleOnly: true }
);
