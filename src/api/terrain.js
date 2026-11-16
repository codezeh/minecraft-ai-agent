/**
 * terrain 域的入参/出参契约（zod）。
 *
 * 这一域对应 `bots/<bot>/worlds/<worldId>/overworld/map/terrain3d.db`（3D 地形库）。
 * 骨架期只声明"要问什么、答什么形状"，**不声明 SQL 与算法**。
 */

import { z } from 'zod';

/** 查询某个 bot 在某个存档下的地形库概况。 */
export const TerrainStatQuery = z.object({
    /** bot 名（对应 bots/<name>/ 目录名，也是 terrain3d.db 的归属者） */
    bot: z.string().min(1),
    /** 存档 id（例如 w-20261115-45c8e2a9）；不传则由实现取当前存档 */
    worldId: z.string().min(1).optional(),
}).strict();

/** 地形库概况出参。 */
export const TerrainStat = z.object({
    bot: z.string().min(1),
    worldId: z.string().nullable(),
    /** 已记录的区块数（0 也可能是"还没扫过"，所以下面另有 scannedAt 区分） */
    chunks: z.number().int().min(0),
    /** 最近一次扫描/写入时刻（epoch ms）；null = 从未扫描 —— 与 chunks=0 是两件事 */
    scannedAt: z.number().int().nullable(),
});

// ══════════════════════════════════════════════════════════════════════════
// 真实协议：地形拉取（`request-terrain` → `get-terrain`）
//
// ★ 事实来源（**照着代码抄的，不是照着报告/印象写的**）：
//   · 面板侧发：`web/src/stores/agents.ts` 的 `refreshTerrain()`
//     → `socket.emit('request-terrain', owner, { mode, radius, lod }, ack)`
//   · 控制面转发：`mindserver.js` 的 `socket.on('request-terrain', (agentName, opts, cb)`
//     → `agent.socket.emit('get-terrain', opts, cb)`
//   · agent 侧应答：`agent/mindserver_proxy.js` 的 `get-terrain` 处理器
//     （`ok/mode/lod/lodEscalated/bbox/origin/dtype/count/pos/types/fails/ms`）
//
// ★ 与报告措辞的差异（**如实记录，不迁就**）：
//   任务书里写的是"请求（`mode`/`bbox`/`name`）、响应（`cells`/`columns`/`stats`/base64）"。
//   实际协议里：请求是 `{ mode, radius, lod }`（`name` 是**独立的位置参数**，不在 opts 里；
//   `bbox` 由服务端算完回传，客户端**不发**）；响应里没有 `cells`/`columns`/`stats`
//   —— 那三个是 `scanSphere()` 的返回字段（3D 扫描），地形拉取回的是
//   `count` + base64 的 `pos`/`types` + `bbox`/`origin`/`dtype`。
//   契约按**代码**登记（本仓纪律：宁可少登记，也不编协议里没有的名字/字段），
//   差异在这里写明，免得下一个人按错的那份去改前端。
// ══════════════════════════════════════════════════════════════════════════

/**
 * 地形拉取请求（opts 部分；`agentName` 是独立参数，见 `minecraft` 的 relay）。
 *
 * 取值范围以**服务端实现**为准（`mindserver_proxy.js` 里 `get-terrain` 的夹取逻辑）：
 *   radius 8..256（默认 48）、lod 1..8（默认 1）。这里允许它们缺省 ——
 *   "谁填默认值"是**实现**的事（服务端夹取），契约只表达"客户端可以给什么"。
 *   `mode` 缺省等价 `'around'`。
 */
export const TerrainRequest = z.looseObject({
    /** `around` = 以她为中心取半径；`full` = 全库（服务端有硬上限，可能自动抬 LOD） */
    mode: z.enum(['around', 'full']).optional(),
    radius: z.number().int().min(8).max(256).optional(),
    lod: z.number().int().min(1).max(8).optional(),
});

/** 六面 bbox（**世界坐标**，不是相对坐标；相对量在 `pos` 里）。 */
export const TerrainBBox = z.object({
    x0: z.number(), x1: z.number(),
    z0: z.number(), z1: z.number(),
    y0: z.number(), y1: z.number(),
});

/** 一个失败记忆点（寻路走过、走不通的位置；面板用来画红点）。 */
export const TerrainFailPoint = z.object({
    x: z.number(), y: z.number(), z: z.number(),
    hits: z.number().int().min(1),
});

/**
 * 成功应答。
 *
 * `pos`/`types` 是 **base64 字符串**（socket.io 的 JSON 通道传不了裸 ArrayBuffer）：
 *   · `pos`：`count * 3` 个整数（相对 `origin` 的 x,y,z），宽度由 `dtype` 决定；
 *   · `types`：`count` 个字节（表面类型码，见 `terrain3d.js` 的 `T`）。
 * ★ 前端解码时**必须**先按 `dtype`/`count` 校验长度（`WEB-09` 已经这么做了）；
 *   契约把三者放在同一个对象里，就是为了"要么全有、要么明确失败"。
 */
export const TerrainSuccess = z.looseObject({
    ok: z.literal(true),
    mode: z.enum(['around', 'full']),
    /** **实际生效**的 LOD（可能因为行数超上限被服务端自动抬高，见 `lodEscalated`） */
    lod: z.number().int().min(1).max(8),
    lodEscalated: z.boolean().optional(),
    bbox: TerrainBBox,
    origin: z.tuple([z.number(), z.number(), z.number()]),
    dtype: z.enum(['int16', 'int32']),
    count: z.number().int().min(0),
    pos: z.string(),
    types: z.string(),
    fails: z.array(TerrainFailPoint).optional(),
    ms: z.number().int().min(0).optional(),
});

/**
 * 失败应答。
 *
 * `reason` 是**人读**原因（`bot_not_spawned` / `no_terrain_data` / `地形数据过大：…` 等）；
 * `code` 是可选的协议码（`CONTROL_CODE.BAD_REQUEST` 这类），入参校验失败时会带上。
 */
export const TerrainFailure = z.looseObject({
    ok: z.literal(false),
    reason: z.string().min(1),
    code: z.string().optional(),
});

/** `get-terrain`/`request-terrain` 的完整应答（成功或失败，二者必居其一）。 */
export const TerrainResponse = z.union([TerrainSuccess, TerrainFailure]);

/**
 * 校验地形请求（**入站**）。
 *
 * @param {unknown} payload `opts` 对象（可能 undefined —— 面板可以只传 ack）
 * @returns {{ok: true, data: object} | {ok: false, reason: string}}
 */
export function parseTerrainRequest(payload) {
    if (payload === undefined || payload === null) return { ok: true, data: {} };
    const parsed = TerrainRequest.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    const issues = (parsed.error.issues ?? []).slice(0, 5)
        .map((i) => `${i.path.length ? i.path.join('.') : '(根)'}: ${i.message}`)
        .join('；');
    return { ok: false, reason: `地形请求参数非法：${issues}` };
}

/**
 * 校验地形应答（**出站**；默认只在开发模式/开关打开时调用）。
 *
 * @param {unknown} payload
 * @returns {{ok: true, data: object} | {ok: false, reason: string}}
 */
export function parseTerrainResponse(payload) {
    const parsed = TerrainResponse.safeParse(payload);
    if (parsed.success) return { ok: true, data: parsed.data };
    // ★ 联合失败时 zod 只报"两个分支都不匹配"（`(根): Invalid input`）—— 对排障等于没说。
    //   这里按"先看 ok 是真是假"给出**具体**原因：真 ⇒ 按成功形状报；假 ⇒ 按失败形状报。
    const wantSuccess = payload && typeof payload === 'object' && payload.ok === true;
    const branch = wantSuccess ? TerrainSuccess : TerrainFailure;
    const inner = branch.safeParse(payload);
    const issues = (!inner.success ? inner.error.issues : parsed.error.issues ?? []).slice(0, 5)
        .map((i) => `${i.path.length ? i.path.join('.') : '(根)'}: ${i.message}`)
        .join('；');
    return { ok: false, reason: `地形应答形状非法（按 ${wantSuccess ? '成功' : '失败'}形状校验）：${issues}` };
}

export default {
    TerrainStatQuery, TerrainStat,
    TerrainRequest, TerrainBBox, TerrainFailPoint, TerrainSuccess, TerrainFailure, TerrainResponse,
    parseTerrainRequest, parseTerrainResponse,
};
