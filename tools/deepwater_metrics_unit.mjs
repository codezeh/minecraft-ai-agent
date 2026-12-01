import { classifySwimStepEvent, summarizeDeepwaterSwim, deepwaterSwimPasses } from './deepwater_metrics.mjs';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name} ${detail}`); }
    else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

// 事件分类：ok=false、缺 ok、非 OK code 都不能算成功。
{
    check('failed swim event 分类为 failed',
        classifySwimStepEvent({ type: 'swim-step', ok: false, code: 'TIMEOUT' }) === 'failed');
    check('missing-ok swim event 分类为 failed',
        classifySwimStepEvent({ type: 'swim-step', code: 'OK' }) === 'failed');
    check('non-OK code swim event 分类为 failed',
        classifySwimStepEvent({ type: 'swim-step', ok: true, code: 'INTERRUPTED' }) === 'failed');
    check('ok+OK swim event 分类为 ok',
        classifySwimStepEvent({ type: 'swim-step', ok: true, code: 'OK' }) === 'ok');
    check('非 swim event 不参与 swim 统计',
        classifySwimStepEvent({ type: 'walk-step', ok: true, code: 'OK' }) === null);
}

// 只有失败 swim-step：总事件数 > 0，但成功轮数必须为 0，合同必须失败。
{
    const rows = [{ swimSteps: 2, swimOkSteps: 0, swimFailedSteps: 2 }];
    const s = summarizeDeepwaterSwim(rows);
    check('failed-only swim events 不计入成功轮',
        s.totalSwimEvents === 2 && s.withSuccessfulSwim === 0 && s.withFailedSwim === 1 && s.failedSwimEvents === 2,
        JSON.stringify(s));
    check('failed-only swim events 不能满足 swim 合同', deepwaterSwimPasses(rows, 1) === false, JSON.stringify(s));
}

// 同轮里成功一次、失败一次：成功轮可以出现，但全局失败事件仍让合同失败。
{
    const rows = [{ swimSteps: 2, swimOkSteps: 1, swimFailedSteps: 1 }];
    const s = summarizeDeepwaterSwim(rows);
    check('mixed swim events 仍计入失败事件', s.withSuccessfulSwim === 1 && s.withFailedSwim === 1 && s.failedSwimEvents === 1,
        JSON.stringify(s));
    check('存在失败 swim-step 时合同失败', deepwaterSwimPasses(rows, 1) === false, JSON.stringify(s));
}

// 干净的成功事件：达到门槛且零失败才通过。
{
    const rows = [
        { swimSteps: 6, swimOkSteps: 6, swimFailedSteps: 0 },
        { swimSteps: 0, swimOkSteps: 0, swimFailedSteps: 0 },
    ];
    const s = summarizeDeepwaterSwim(rows);
    check('clean swim events 达到门槛', s.withSuccessfulSwim === 1 && s.failedSwimEvents === 0, JSON.stringify(s));
    check('clean swim events 通过合同', deepwaterSwimPasses(rows, 1) === true, JSON.stringify(s));
}

// 旧行只有总数、没有 ok/failed 字段：不能被当成成功。
{
    const rows = [{ swimSteps: 3 }];
    const s = summarizeDeepwaterSwim(rows);
    check('legacy total-only swim 字段不算成功', s.withSuccessfulSwim === 0 && deepwaterSwimPasses(rows, 1) === false, JSON.stringify(s));
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
process.exit(fail === 0 ? 0 : 1);
