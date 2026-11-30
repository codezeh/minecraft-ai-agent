/**
 * 把一次 panel job 请求转发给 agent socket。
 *
 * 只返回语义 kind，不生成 CONTROL_CODE；controller 负责把 kind 映射成 wire ack。
 */

export function forwardJobRequest({ target, event, payload, timeoutMs = 5000 }) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };
        const timer = setTimeout(() => {
            done({ kind: 'timeout', event, timeoutMs });
        }, Math.max(1, Number(timeoutMs) || 5000));
        try { timer?.unref?.(); } catch { /* ignore */ }

        try {
            target?.socket?.emit(event, payload, (ack) => {
                clearTimeout(timer);
                if (!ack || typeof ack !== 'object' || Array.isArray(ack)) {
                    done({ kind: 'bad_ack', event });
                    return;
                }
                done({ kind: 'ack', ack });
            });
        } catch (e) {
            clearTimeout(timer);
            done({ kind: 'emit_error', event, detail: String(e?.message ?? e) });
        }
    });
}

export default forwardJobRequest;
