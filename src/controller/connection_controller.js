/**
 * connection 的 controller（协议适配层）。
 *
 * ★ 这一层**只做解析/校验/回调/组装**。特别地：
 *   · `host:port` 的拆分在这里做（协议给的常是合串），但 host/port 的**合法性**由
 *     `api/connection.js` 的 schema 判 —— 不要在 controller 里写 `if (port > 1024)` 这类规则。
 *   · 形态（local/remote）**不是**这一层能决定的：它由装配期 `logic/assemble.js` 定，
 *     controller 只是问 service "你是谁"。
 */

import { ConnectionTarget, DescribeDeploymentQuery } from '../api/connection.js';
import { BAD_REQUEST } from '../api/protocol_codes.js';
import { connection } from '../service/connection.js';
import { toErrorResult } from './board_controller.js';

/**
 * 从 `host:port` 合串解析出目标（IPv6 需写成 `[::1]:25565`）。
 *
 * ★ 为什么放在 controller：这是**协议习惯**（面板/命令行都爱传合串），不是业务规则；
 *   换一种传输（HTTP query 分开传）时，只有这一层要改，契约与 logic 不动。
 *
 * @param {unknown} raw 可能是 `{host,port}`，也可能是 `"host:port"` 字符串
 * @returns {{host: string, port: number, label?: string} | null} 解析失败返回 null（由调用方映射成 BAD_REQUEST）
 */
export function parseTarget(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = /** @type {{host?: unknown, port?: unknown, label?: unknown}} */ (raw);
        const port = typeof obj.port === 'string' ? Number(obj.port) : obj.port;
        if (typeof obj.host !== 'string' || typeof port !== 'number' || Number.isNaN(port)) return null;
        return { host: obj.host, port, ...(typeof obj.label === 'string' ? { label: obj.label } : {}) };
    }
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    // IPv6 字面量：[::1]:25565
    const ipv6 = /^\[([^\]]+)]:(\d+)$/.exec(text);
    if (ipv6) return { host: ipv6[1], port: Number(ipv6[2]) };
    const lastColon = text.lastIndexOf(':');
    if (lastColon <= 0 || lastColon === text.length - 1) return null;
    const host = text.slice(0, lastColon);
    const port = Number(text.slice(lastColon + 1));
    if (!host || Number.isNaN(port)) return null;
    // 未加方括号但含多个冒号 ⇒ 多半是 IPv6 漏了方括号；明确拒绝，别猜
    if (host.includes(':')) return null;
    return { host, port };
}

/**
 * 处理「当前形态自描述」。
 *
 * @param {unknown} raw
 * @returns {{ok: true, data: import('../model/dto/connection_dto.js').DeploymentInfoDto}
 *          | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}}
 */
export function handleDescribeDeployment(raw) {
    const parsed = DescribeDeploymentQuery.safeParse(raw ?? {});
    if (!parsed.success) {
        return {
            ok: false,
            code: BAD_REQUEST,
            detail: '入参不符合契约',
            issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        };
    }
    try {
        // describeDeployment 是同步的（纯读装配期状态），这里不必 await，也避免给它加 async 噪声
        const data = connection.describeDeployment();
        return { ok: true, data };
    } catch (err) {
        return toErrorResult(err);
    }
}

/**
 * 处理「发起连接」。
 *
 * @param {unknown} raw 合串或对象（见 parseTarget）
 * @returns {Promise<{ok: true, data: import('../model/dto/connection_dto.js').ConnectionResultDto}
 *                 | {ok: false, code: string, detail: string, issues?: {path: string, message: string}[]}>}
 */
export async function handleConnect(raw) {
    const target = parseTarget(raw);
    if (!target) {
        return { ok: false, code: BAD_REQUEST, detail: '目标格式无法解析（要 host:port，IPv6 写成 [::1]:25565）' };
    }
    const parsed = ConnectionTarget.safeParse(target);
    if (!parsed.success) {
        return {
            ok: false,
            code: BAD_REQUEST,
            detail: '目标不符合契约',
            issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        };
    }
    try {
        const data = await connection.connect(parsed.data);
        return { ok: true, data };
    } catch (err) {
        return toErrorResult(err);
    }
}
