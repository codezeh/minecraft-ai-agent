/**
 * agent 的 300ms 心跳循环（报告第 32 条）。
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 缺陷原貌（`agent.js` 的 `setTimeout(async () => { while (true) { await this.update(..) } })`）：
 *   整段**没有 try/catch**。`update()` 里随便一处抛一次（modes.update 里一个
 *   ReferenceError 就够了），`while(true)` 就被**彻底打死**：
 *     · 没有任何人重启这个循环（它不在任何 supervisor 里）
 *     · 而聊天走的是 `handleMessage`，**不依赖**这个循环
 *   ⇒ bot 进入"只会聊天、不会做事"的半死状态 —— 最难查的一种：进程活着、连接正常、
 *     面板显示在线，但她再也不动。日志里只有一条未处理的 rejection。
 *
 * 为什么单独抽成一个文件：**这样"异常之后循环还在跑"能被离线证明**
 * （`tools/agent_heartbeat_unit.mjs` 直接驱动它，不用起 mineflayer）。
 * 抽出来之前这条只能靠"读一遍代码觉得没问题"。
 * ══════════════════════════════════════════════════════════════════════════
 */

/** 默认节拍（原实现就是 300ms）。 */
export const HEARTBEAT_INTERVAL_MS = 300;

/**
 * 跑心跳循环。
 *
 * @param {object} opts
 * @param {(deltaMs:number)=>Promise<void>} opts.update 每拍要做的事（原来就是 agent.update）
 * @param {number} [opts.intervalMs] 节拍，默认 300
 * @param {(ms:number)=>Promise<void>} [opts.sleep] 可注入（用例里换成不真睡的）
 * @param {(line:string)=>void} [opts.warn] 异常告警的出口（用例里换成收集器）
 * @param {number} [opts.maxIterations] 跑多少拍后返回（默认无限；用例用有限值）
 * @param {()=>number} [opts.now] 时钟（可注入）
 * @param {()=>boolean} [opts.shouldStop] 外部停止条件（用例用；生产不传 = 永不主动停）
 * @param {number} [opts.maxConsecutiveFailures] 连续失败多少拍后**主动停**（默认 0 = 不停）
 * @param {number} [opts.warnRepeatMs] 同一错误消息的告警最小间隔（默认 0 = 不去重）
 * @returns {Promise<number>} 实际跑了多少拍
 */
export async function runHeartbeatLoop({
    update,
    intervalMs = HEARTBEAT_INTERVAL_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    warn = (line) => console.warn(line),
    maxIterations = Infinity,
    now = () => Date.now(),
    shouldStop = () => false,
    maxConsecutiveFailures = 0,
    warnRepeatMs = 0,
} = {}) {
    if (typeof update !== 'function') throw new Error('runHeartbeatLoop 需要 update 函数');

    let last = now();
    let iterations = 0;
    /** ★ R11 PERF-07：连续失败计数（成功一拍就归零）。 */
    let consecutiveFailures = 0;
    /** ★ R11 PERF-07：告警去重（同一句话在 `warnRepeatMs` 内只打一次）。 */
    let lastWarnMsg = null;
    let lastWarnAt = 0;

    while (iterations < maxIterations && !shouldStop()) {
        iterations += 1;
        const start = now();
        try {
            await update(start - last);
            consecutiveFailures = 0;
        } catch (e) {
            // ★★★ 第32条：**一次异常不许停掉心跳。**
            //   隔离这一轮、打一行告警、继续下一拍。注意这里**不 rethrow**：
            //   抛出去只会变成 unhandled rejection，而没有任何人会重启这个循环。
            consecutiveFailures += 1;
            // ★★★ R11 PERF-07（2026-11-15）：**告警必须去重/限流。**
            //   原样每拍打一行 ⇒ 断线后稳定 3.3 行/秒 ≈ **1.2 万行/小时**，
            //   既刷爆 stdout 也把面板的 bot-output 环形缓冲冲掉（真线索全被挤走）。
            const msg = `[心跳] update() 抛异常，本轮已隔离、循环继续：${String(e?.message ?? e)}`;
            const t = now();
            const sameAsLast = msg === lastWarnMsg;
            if (!sameAsLast || warnRepeatMs <= 0 || (t - lastWarnAt) >= warnRepeatMs) {
                try {
                    warn(sameAsLast && (t - lastWarnAt) < warnRepeatMs
                        ? `${msg}（同一错误已连续 ${consecutiveFailures} 拍，后续同消息按 ${warnRepeatMs}ms 限流）`
                        : msg);
                } catch { /* 告警本身失败也不许弄垮心跳 */ }
                lastWarnMsg = msg;
                lastWarnAt = t;
            }
            // ★★★ R11 PERF-07：连续失败到阈值 ⇒ **主动停**（而不是无限 300ms 重试）。
            //   断线/`bot.quit()` 之后 `update()` 会一直抛，进程却因为这条循环不退出，
            //   于是"每 300ms 空转"可以持续到有人手动杀进程。停掉循环不杀进程（收场由
            //   cleanKill/断线处理负责），只是不再空转。
            if (maxConsecutiveFailures > 0 && consecutiveFailures >= maxConsecutiveFailures) {
                try {
                    warn(`[心跳] 已连续 ${consecutiveFailures} 拍失败 ⇒ 停止心跳循环（不再空转刷日志；`
                        + '进程收场由断线处理/cleanKill 负责）');
                } catch { /* ignore */ }
                break;
            }
        }
        last = start;
        const remaining = intervalMs - (now() - start);
        if (remaining > 0) {
            try {
                await sleep(remaining);
            } catch { /* 睡失败也不许停循环 */ }
        }
    }

    return iterations;
}
