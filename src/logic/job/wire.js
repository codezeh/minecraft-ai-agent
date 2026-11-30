/**
 * panel job 的 wire 白名单投影。
 *
 * 只负责把 agent 侧快照裁剪成面板可接收的字段；不判断作业状态，
 * 不缓存任何作业。
 */

export const JOB_WIRE_FIELDS = Object.freeze([
    'id', 'agent', 'command', 'message', 'state', 'attempt', 'retryOf', 'previousFailure',
    'progress', 'reason', 'detail', 'settledBy',
    'executed', 'executedAt', 'executedLabel',
    'createdAt', 'updatedAt', 'startedAt', 'endedAt', 'why',
]);

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 把 agent 推上来的作业快照压成白名单对象；没有 id 返回 null。 */
export function jobWireFrame(view) {
    if (!view || typeof view !== 'object') return null;
    const out = {};
    for (const key of JOB_WIRE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(view, key)) out[key] = view[key];
    }
    if (!str(out.id, 64)) return null;
    return out;
}

export default jobWireFrame;
