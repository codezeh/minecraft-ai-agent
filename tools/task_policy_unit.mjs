/**
 * W5.0 task policy 纯判定基线。
 *
 * 只覆盖 task_end_policy / wait_for_teammates / task_chat 的现有可离线语义；
 * 不启动 bot、不碰进程、不安装真实 bot.chat（guard 用最小 fake sink 验证）。
 */
import {
    TASK_END, TASK_END_ACTION, TEAMMATE_STATE, SELF_DETACH_EXIT_CODE,
    decideTaskEnd, applyTaskEnd, teammateState,
} from '../src/agent/tasks/task_end_policy.js';
import {
    DEFAULT_WAIT_TIMEOUT_MS, DEFAULT_POLL_INTERVAL_MS, TEAMMATE_WAIT_EXIT_CODE,
    waitForAgents, describeWaitResult,
} from '../src/agent/tasks/wait_for_teammates.js';
import { classifyTaskChat, installTaskChatGuard, uninstallTaskChatGuard } from '../src/agent/tasks/task_chat.js';
import { ok as actionOk, fail as actionFail, isResult, assertResult } from '../src/agent/library/contract.js';

let pass = 0;
let fail = 0;
const ok = (name, evidence = '') => { pass++; console.log('PASS ' + name + ' ' + evidence); };
const bad = (name, actual) => { fail++; console.log('FAIL ' + name + ' ' + actual); };
const check = (name, condition, evidence = '', actual = null) => {
    if (condition) ok(name, evidence);
    else bad(name, actual ?? evidence);
};
const deep = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function makeAgent({ cleanKillThrows = false } = {}) {
    const calls = { killAll: 0, cleanKill: [] };
    return {
        calls,
        killAll() { calls.killAll += 1; },
        cleanKill(message, code) {
            calls.cleanKill.push({ message, code });
            if (cleanKillThrows) throw new Error('fake cleanKill failure');
        },
    };
}

check('常量 TASK_END', deep(TASK_END, { SUCCESS: 'success', TEAMMATES_MISSING: 'teammates_missing', TIMEOUT: 'timeout' }));
check('常量 TASK_END_ACTION', deep(TASK_END_ACTION, { CONTINUE: 'continue', SHUTDOWN_ALL: 'shutdown_all', DETACH_SELF: 'detach_self' }));
check('常量自摘退出码 = 4', SELF_DETACH_EXIT_CODE === 4, 'SELF_DETACH_EXIT_CODE=' + SELF_DETACH_EXIT_CODE);
check('wait 默认超时 = 60000ms', DEFAULT_WAIT_TIMEOUT_MS === 60000, '默认 ' + DEFAULT_WAIT_TIMEOUT_MS);
check('wait 默认轮询 = 500ms', DEFAULT_POLL_INTERVAL_MS === 500, '默认 ' + DEFAULT_POLL_INTERVAL_MS);
check('wait 同伙退出码 = 4', TEAMMATE_WAIT_EXIT_CODE === 4, 'TEAMMATE_WAIT_EXIT_CODE=' + TEAMMATE_WAIT_EXIT_CODE);
{
    const good = actionOk({ count: 1 });
    const badResult = actionFail('NO_TARGET', 'no target', { reason: 'fixture' });
    check('ActionResult ok 形状', deep(good, { ok: true, code: 'OK', message: '', data: { count: 1 } }) && isResult(good) && assertResult(good) === good && Object.isFrozen(good), JSON.stringify(good));
    check('ActionResult fail 形状', deep(badResult, { ok: false, code: 'NO_TARGET', message: 'no target', data: { reason: 'fixture' } }) && isResult(badResult) && assertResult(badResult) === badResult && Object.isFrozen(badResult), JSON.stringify(badResult));
}

const endCases = [
    [null, TASK_END_ACTION.CONTINUE, 'running'],
    [false, TASK_END_ACTION.CONTINUE, 'running'],
    [{ message: 'ok', endReason: TASK_END.SUCCESS }, TASK_END_ACTION.SHUTDOWN_ALL, TASK_END.SUCCESS],
    [{ message: 'missing', endReason: TASK_END.TEAMMATES_MISSING }, TASK_END_ACTION.DETACH_SELF, TASK_END.TEAMMATES_MISSING],
    [{ message: 'timeout', endReason: TASK_END.TIMEOUT }, TASK_END_ACTION.DETACH_SELF, TASK_END.TIMEOUT],
    [{ message: 'legacy truthy', score: 1 }, TASK_END_ACTION.DETACH_SELF, 'unsuccessful'],
];
for (const [input, action, reason] of endCases) {
    const got = decideTaskEnd(input);
    check('decideTaskEnd ' + JSON.stringify(input), got.action === action && got.reason === reason, JSON.stringify(got));
}
{
    const agent = makeAgent();
    const out = applyTaskEnd(agent, { message: 'missing', endReason: TASK_END.TEAMMATES_MISSING });
    check('applyTaskEnd 缺同伙：killAll=0', agent.calls.killAll === 0, 'killAll=' + agent.calls.killAll);
    check('applyTaskEnd 缺同伙：cleanKill(msg, 4)', agent.calls.cleanKill.length === 1 && agent.calls.cleanKill[0].code === SELF_DETACH_EXIT_CODE, JSON.stringify(agent.calls.cleanKill));
    check('applyTaskEnd 缺同伙：明确不关整机', /不关整机/.test(agent.calls.cleanKill[0]?.message ?? ''), agent.calls.cleanKill[0]?.message);
    check('applyTaskEnd 缺同伙：detached=true', out.detached === true, JSON.stringify(out));
}
{
    const agent = makeAgent();
    applyTaskEnd(agent, { message: 'ok', endReason: TASK_END.SUCCESS });
    check('applyTaskEnd 成功：killAll=1、cleanKill=0', agent.calls.killAll === 1 && agent.calls.cleanKill.length === 0, JSON.stringify(agent.calls));
}
{
    const agent = makeAgent();
    applyTaskEnd(agent, null);
    check('applyTaskEnd 未结束：零副作用', agent.calls.killAll === 0 && agent.calls.cleanKill.length === 0, JSON.stringify(agent.calls));
}
{
    const agent = makeAgent({ cleanKillThrows: true });
    let threw = false;
    try { applyTaskEnd(agent, { endReason: TASK_END.TIMEOUT }); } catch { threw = true; }
    check('applyTaskEnd cleanKill 抛错被兜住', threw === false);
}

{
    const t0 = 1000000;
    const present = teammateState({ now: t0, elapsedSec: 40, present: 2, required: 2, graceMs: 1000 });
    check('teammateState 人够 => present', present.state === TEAMMATE_STATE.PRESENT && present.missingSince === null, JSON.stringify(present));
    const early = teammateState({ now: t0, elapsedSec: 5, present: 0, required: 2, missingSince: null, graceMs: 1000 });
    check('teammateState 开局期内 => waiting', early.state === TEAMMATE_STATE.WAITING && early.missingSince === null, JSON.stringify(early));
    const first = teammateState({ now: t0, elapsedSec: 40, present: 1, required: 2, missingSince: null, graceMs: 1000 });
    check('teammateState 首次不齐记录 missingSince', first.state === TEAMMATE_STATE.WAITING && first.missingSince === t0, JSON.stringify(first));
    const mid = teammateState({ now: t0 + 999, elapsedSec: 40, present: 1, required: 2, missingSince: first.missingSince, graceMs: 1000 });
    check('teammateState 宽限内 => waiting', mid.state === TEAMMATE_STATE.WAITING, JSON.stringify(mid));
    const late = teammateState({ now: t0 + 1000, elapsedSec: 40, present: 1, required: 2, missingSince: first.missingSince, graceMs: 1000 });
    check('teammateState 宽限到点 => missing', late.state === TEAMMATE_STATE.MISSING, JSON.stringify(late));
    const arrived = teammateState({ now: t0 + 500, elapsedSec: 40, present: 2, required: 2, missingSince: first.missingSince, graceMs: 1000 });
    check('teammateState 晚到 => present 且清计时', arrived.state === TEAMMATE_STATE.PRESENT && arrived.missingSince === null, JSON.stringify(arrived));
}

{
    let sleepCalls = 0;
    const r = await waitForAgents({ required: 1, present: () => 0, sleep: () => { sleepCalls += 1; return Promise.resolve(); } });
    check('waitForAgents required<=1 立即通过', r.ok && r.polls === 0 && sleepCalls === 0, JSON.stringify(r));
}
{
    let now = 0;
    let reads = 0;
    const r = await waitForAgents({
        required: 2,
        present: () => (++reads === 1 ? 1 : 2),
        timeoutMs: 1000,
        intervalMs: 100,
        now: () => now,
        sleep: (ms) => { now += ms; return Promise.resolve(); },
    });
    check('waitForAgents 轮询到齐后立即返回', r.ok && r.polls === 1 && r.waitedMs === 100 && reads === 2, JSON.stringify({ r, reads }));
}
{
    let now = 0;
    const r = await waitForAgents({
        required: 2,
        present: () => 0,
        timeoutMs: 250,
        intervalMs: 100,
        now: () => now,
        sleep: (ms) => { now += ms; return Promise.resolve(); },
    });
    check('waitForAgents 超时结果与轮询次数稳定', !r.ok && r.required === 2 && r.present === 0 && r.waitedMs === 250 && r.polls === 3, JSON.stringify(r));
}
{
    const text = describeWaitResult({ required: 2, present: 1, waitedMs: 250 });
    const expected = '等 2 只 bot 到齐超时：250ms 内只到了 1 只（缺 1 只）⇒ 只摘掉自己，不影响其它 bot / 面板 / 任务板';
    check('describeWaitResult 文案稳定', text === expected, text);
}

{
    const plain = classifyTaskChat('hello', { allowCheats: false });
    check('classifyTaskChat 普通聊天放行', plain.ok === true && plain.command === null, JSON.stringify(plain));
    const blocked = classifyTaskChat('/definitely-not-whitelisted', { allowCheats: true });
    check('classifyTaskChat 未知斜杠拒绝', blocked.ok === false && blocked.command === 'definitely-not-whitelisted', JSON.stringify(blocked));
    const cheatDenied = classifyTaskChat('/fill 0 0 0 1 1 1 stone', { allowCheats: false });
    check('classifyTaskChat 作弊命令默认拒绝', cheatDenied.ok === false && /ALLOW_TASK_CHEATS/.test(cheatDenied.reason), JSON.stringify(cheatDenied));
    const cheatAllowed = classifyTaskChat('/fill 0 0 0 1 1 1 stone', { allowCheats: true });
    check('classifyTaskChat 显式允许作弊命令', cheatAllowed.ok === true && cheatAllowed.cheat === true, JSON.stringify(cheatAllowed));
}
{
    const sent = [];
    const bot = { chat(message) { sent.push(message); } };
    check('task chat guard 安装成功', installTaskChatGuard(bot) === true);
    bot.chat('/op someone');
    bot.chat('hello');
    check('task chat guard 拦截未知斜杠、放行普通聊天', sent.length === 1 && sent[0] === 'hello', JSON.stringify(sent));
    check('task chat guard 卸载成功', uninstallTaskChatGuard(bot) === true);
    bot.chat('/op someone');
    check('task chat guard 卸载后恢复原 sink', sent.length === 2, JSON.stringify(sent));
}

console.log('============================================');
console.log(fail === 0 ? 'ALL PASS: ' + pass + ' passed' : pass + ' passed, ' + fail + ' FAILED');
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
