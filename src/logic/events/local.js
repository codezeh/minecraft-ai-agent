/**
 * event-log 只读查询的本地实现壳。
 *
 * 依赖由装配点注入（sinceEvents/statsByKind），所以本文件不 import 历史
 * mindcraft 目录，也不接触数据库句柄。每次查询都强制 readOnly:true。
 */

import { EVENT_LOG_LIMITS } from '../../api/event-log.js';

/** 与原 readEventsSince 相同的 limit 归一规则。 */
export function normalizeEventsLimit(raw) {
    if (raw === undefined || raw === null || raw === '') {
        return { ok: true, limit: EVENT_LOG_LIMITS.DEFAULT };
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return { ok: false, reason: 'limit-invalid' };
    return { ok: true, limit: Math.min(Math.floor(n), EVENT_LOG_LIMITS.MAX) };
}

/** 只保留面板契约字段；sourceIp / payloadOk 留在内部。 */
export function projectEventRow(row) {
    return {
        id: row.id,
        worldId: row.worldId ?? null,
        avatarId: row.avatarId ?? null,
        kind: row.kind,
        payload: row.payload ?? null,
        at: row.at,
    };
}

function readersOf(deps) {
    return deps.readers && typeof deps.readers === 'object' ? deps.readers : deps;
}

function requireReader(deps, name) {
    const fn = readersOf(deps)[name];
    if (typeof fn !== 'function') throw new Error(`events/local 需要注入 ${name}()`);
    return fn;
}

/**
 * @param {{readers?: {sinceEvents: Function, statsByKind: Function}}} deps
 */
export function createLocalEventsImpl(deps = {}) {
    const sinceEvents = requireReader(deps, 'sinceEvents');
    const statsByKind = requireReader(deps, 'statsByKind');

    return {
        /**
         * 面板时间线。错误码沿用旧 readEventsSince：
         * since-invalid / kind-invalid / limit-invalid / internal。
         */
        since(input = {}) {
            const p = input && typeof input === 'object' ? input : {};
            const lim = normalizeEventsLimit(p.limit);
            if (!lim.ok) return { ok: false, reason: lim.reason };

            let rows;
            try {
                rows = sinceEvents(p.since ?? 0, {
                    kind: p.kind ?? undefined,
                    worldId: p.worldId ?? undefined,
                    limit: lim.limit,
                    readOnly: true,
                });
            } catch (e) {
                const reason = e?.code === 'SINCE_INVALID' ? 'since-invalid'
                    : e?.code === 'KIND_INVALID' ? 'kind-invalid' : 'internal';
                return { ok: false, reason };
            }

            const events = (rows ?? []).map(projectEventRow);
            return { ok: true, events, count: events.length, limit: lim.limit };
        },

        /** kind 统计；同样只读，失败不把异常抛进 socket 回调。 */
        stats(input = {}) {
            const p = input && typeof input === 'object' ? input : {};
            try {
                const kinds = statsByKind({ worldId: p.worldId ?? undefined, readOnly: true }) ?? [];
                return {
                    ok: true,
                    kinds: kinds.map((k) => ({
                        kind: k.kind,
                        count: k.count,
                        firstAt: k.firstAt,
                        lastAt: k.lastAt,
                    })),
                };
            } catch {
                return { ok: false, reason: 'internal' };
            }
        },
    };
}

export default createLocalEventsImpl;