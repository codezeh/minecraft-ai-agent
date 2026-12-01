/** 单个 trace 事件分类：只有 ok=true 且 code=OK 的 swim-step 才算成功。 */
export function classifySwimStepEvent(event) {
    if (event?.type !== 'swim-step') return null;
    return event.ok === true && (event.code ?? 'OK') === 'OK' ? 'ok' : 'failed';
}

/** 深水 bench 的纯指标：只有成功的 swim-step 才能证明“真的游了”。 */
export function summarizeDeepwaterSwim(rows = []) {
    let withSuccessfulSwim = 0;
    let withFailedSwim = 0;
    let failedSwimEvents = 0;
    let totalSwimEvents = 0;

    for (const row of rows) {
        const total = Math.max(0, Number(row?.swimSteps) || 0);
        const ok = Math.max(0, Number(row?.swimOkSteps) || 0);
        const failed = Math.max(0, Number(row?.swimFailedSteps) || 0);
        totalSwimEvents += total;
        failedSwimEvents += failed;
        if (ok > 0) withSuccessfulSwim++;
        if (failed > 0) withFailedSwim++;
    }
    return { withSuccessfulSwim, withFailedSwim, failedSwimEvents, totalSwimEvents };
}

/** 深水 swim 合同：至少 wantPass 轮有成功 swim-step，且全局没有失败 swim-step。 */
export function deepwaterSwimPasses(rows = [], wantPass = 9) {
    const s = summarizeDeepwaterSwim(rows);
    return s.withSuccessfulSwim >= wantPass && s.failedSwimEvents === 0;
}
