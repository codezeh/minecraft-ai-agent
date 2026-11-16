/**
 * JSON Schema 导出（替代 GoFrame 的 `gf gen` —— 见 ADR-0002 §「借鉴了什么 / 没抄什么」）。
 *
 * ★ 为什么用 zod 的 `toJSONSchema` 而不是代码生成：
 *   gf gen 的价值是"契约 → 多语言结构体/文档"，代价是**生成物入库**、需要重新生成才知道契约变了、
 *   生成器与运行时是两套真相。本仓是单语言（Node），且 zod 4 自带 `z.toJSONSchema()`，
 *   于是"契约"与"可导出文档"是**同一份东西**：schema 改了，导出的 JSON Schema 自动跟着变，
 *   不存在忘记重新生成的问题。
 *
 * ★ 用途（骨架期先接上，后续谁要谁用）：
 *   · 面板/前端拿契约做表单校验；
 *   · 给未来的远程联机协议做线格式文档（双形态共用同一份契约是这个设计的前提）。
 *
 * ★ 纪律：**不要**把导出的 JSON 存进仓里当"快照"再拿去校验 —— 那会重新引入"两份真相"，
 *   正是 gf gen 的缺点。要就现算。
 */

/**
 * 把一个 zod schema 转成 JSON Schema（draft 2020-12）。
 *
 * @param {import('zod').ZodTypeAny} schema
 * @param {{name?: string}} [opts] name 会写进 `title`，方便文档里辨识
 * @returns {Record<string, unknown>} 纯 JSON 可序列化对象
 * @throws {Error} schema 不是 zod（提前给出人读消息，别让 toJSONSchema 抛它自己的内部错）
 */
export function toJsonSchema(schema, opts = {}) {
    if (!schema || typeof schema.safeParse !== 'function' || typeof schema.toJSONSchema !== 'function') {
        throw new Error('toJsonSchema: 需要 zod 4 的 schema（zod 3 没有 z.toJSONSchema 实例方法）');
    }
    const json = schema.toJSONSchema({ target: 'draft-2020-12' });
    if (opts.name) json.title = opts.name;
    return json;
}

export default toJsonSchema;
