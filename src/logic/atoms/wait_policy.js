/**
 * Pure wait policy: plain predicate/clock/sleep/interrupt in, plain decisions out.
 * Real timers, bot state, and ActionResult mapping belong to the agent adapter.
 */

export const DEFAULT_INTERVAL_MS = 80;

/**
 * Poll until the predicate returns a value other than undefined/null.
 *
 * @param {object} input
 * @param {() => any} input.predicate
 * @param {number} input.deadline absolute clock deadline in milliseconds
 * @param {number} [input.intervalMs]
 * @param {() => number} [input.now]
 * @param {(ms: number) => Promise<void>} input.sleep
 * @param {() => boolean} [input.isInterrupted]
 * @returns {Promise<{ok:true,value:any,waitedMs:number}
 *                  | {ok:false,code:string,message:string,waitedMs:number}>}
 */
export async function waitUntilPolicy({
    predicate,
    deadline,
    intervalMs = DEFAULT_INTERVAL_MS,
    now = Date.now,
    sleep,
    isInterrupted = () => false,
} = {}) {
    if (typeof predicate !== 'function') {
        return { ok: false, code: 'INTERNAL', message: 'waitUntil 需要一个谓词函数', waitedMs: 0 };
    }
    if (!Number.isFinite(deadline)) {
        return { ok: false, code: 'INTERNAL', message: 'waitUntil 的 deadline 非法', waitedMs: 0 };
    }

    const startedAt = now();
    while (now() < deadline) {
        if (isInterrupted()) {
            return { ok: false, code: 'INTERRUPTED', message: '被取消了', waitedMs: now() - startedAt };
        }

        let value;
        try {
            value = predicate();
        } catch (error) {
            return {
                ok: false,
                code: 'INTERNAL',
                message: `谓词抛错：${String(error?.message ?? error)}`,
                waitedMs: now() - startedAt,
            };
        }

        if (value !== undefined && value !== null) {
            return { ok: true, value, waitedMs: now() - startedAt };
        }
        await sleep(intervalMs);
    }

    const waitedMs = now() - startedAt;
    return { ok: false, code: 'TIMEOUT', message: `等了 ${waitedMs}ms 条件没成立`, waitedMs };
}

/** Boolean view over waitUntilPolicy; timeout and other failures return false. */
export async function waitBoolPolicy(input = {}) {
    const result = await waitUntilPolicy(input);
    return result.ok === true;
}
