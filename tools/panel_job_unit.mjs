/**
 * t4「有副作用的指令/任务要有真实状态」—— 离线回归（**不需要 Minecraft 服务器**）。
 *
 * 要守住的六件事：
 *   1. 判据表 = 真实命令表：每条命令都必须表态（进 SIDE_EFFECT 还是 NOT_SIDE_EFFECT），
 *      新增命令忘了表态 ⇒ 这里红（防"两套判据漂移"）。
 *   2. 状态机：accepted → running → succeeded / failed / cancelled；终态不可变；
 *      失败**必须**带可读原因；进度会夹紧。
 *   3. 四态都真的能驱动：**成功 / 中途失败 / 取消 / 重试**（重试保留上次失败原因）。
 *   4. 失败落到状态而不是只进日志：`_onSendMessage` 的 catch 与 rejection。
 *   5. 真命令链（`executeCommand` → runAsAction）里的 NO_TARGET 会被记成 failed + 人话原因。
 *   6. 面板侧协议：`job:list/stop/retry` 面板专用、转发+超时、`job:state` 只认 agent 连接。
 *
 * 输出：PASS / FAIL，全过退出码 0。
 */
import {
    JOB_STATE, TERMINAL_STATES, JOB_ID_RE,
    SIDE_EFFECT_COMMANDS, NOT_SIDE_EFFECT_COMMANDS,
    classifyPanelMessage, newJobId,
} from '../src/agent/library/panel_job_protocol.js';
import {
    createJobRegistry, outcomeOfActionResult, reasonOfError,
    markJobExecuted, reportCommandOutcome, panelJobs,
} from '../src/agent/library/panel_jobs.js';
import { attachPanelJobServer, jobWireFrame } from '../src/agent/library/panel_job_server.js';
import { actionsList } from '../src/agent/commands/actions.js';
import { queryList } from '../src/agent/commands/queries.js';
import { executeCommand } from '../src/agent/commands/index.js';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name} ${detail}`); }
    else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ══════════════════════════════════════════════════════════════════════════
// ① 判据表必须**恰好覆盖**真实命令表（新增命令必须表态）
// ══════════════════════════════════════════════════════════════════════════
{
    const real = [...actionsList.map((a) => a.name), ...queryList.map((a) => a.name)];
    const side = new Set(SIDE_EFFECT_COMMANDS);
    const notSide = new Set(NOT_SIDE_EFFECT_COMMANDS);

    const overlap = [...side].filter((n) => notSide.has(n));
    const unclassified = real.filter((n) => !side.has(n) && !notSide.has(n));
    const phantom = [...side, ...notSide].filter((n) => !real.includes(n));

    check('★ ① 判据表与真实命令表一一对应（无重叠/无漏判/无幽灵）',
        overlap.length === 0 && unclassified.length === 0 && phantom.length === 0,
        `重叠=${JSON.stringify(overlap)} 漏判=${JSON.stringify(unclassified)} 幽灵=${JSON.stringify(phantom)}`);

    // 需求点名的两条：砍木头有状态，普通聊天/查询没有
    check('① 砍木头（!collectBlocks）进状态机', side.has('!collectBlocks'));
    check('① 查询类不进状态机（!stats / !inventory / !map / !searchForBlock）',
        ['!stats', '!inventory', '!map', '!searchForBlock'].every((n) => notSide.has(n)));
    check('① !stop 不进状态机（它是"停"本身，不能套娃）', notSide.has('!stop'));
    check('① 分类：!collectBlocks("木头",4) → sideEffect=true',
        classifyPanelMessage('!collectBlocks("木头",4)').sideEffect === true);
    check('① 分类：普通聊天 / !stats / 空串 → 不开作业',
        classifyPanelMessage('帮我砍点木头').sideEffect === false
        && classifyPanelMessage('!stats').sideEffect === false
        && classifyPanelMessage('').sideEffect === false
        && classifyPanelMessage(null).sideEffect === false);
    check('① 生成的作业 id 形状符合协议', JOB_ID_RE.test(newJobId(1730000000000)),
        newJobId(1730000000000));
}

// ══════════════════════════════════════════════════════════════════════════
// ② 状态机（干净登记处 + 可注入时钟）
// ══════════════════════════════════════════════════════════════════════════
{
    let t = 1000;
    let seq = 0;
    const reg = createJobRegistry({ now: () => t, idFactory: () => `job-test-${String(++seq).padStart(4, '0')}` });
    const a = reg.accept({ agent: 'botA', message: '!collectBlocks("木头",4)', command: '!collectBlocks' });
    check('② 接单 = accepted（带 id / attempt=1）',
        a.ok && a.job.state === JOB_STATE.ACCEPTED && a.job.attempt === 1 && JOB_ID_RE.test(a.job.id),
        JSON.stringify(a.job?.state));
    check('② 接单幂等：同一 id 再来一次不重置状态',
        (() => {
            reg.start(a.job.id);
            const again = reg.accept({ id: a.job.id, agent: 'botA', message: 'x' });
            return again.duplicate === true && again.job.state === JOB_STATE.RUNNING;
        })());

    t = 2000;
    reg.progress(a.job.id, { done: 2, total: 4, label: '木头' });
    const withProgress = reg.get(a.job.id);
    check('② 执行中可带进度「已采集 2/4（木头）」',
        withProgress.state === JOB_STATE.RUNNING
        && withProgress.progress.done === 2 && withProgress.progress.total === 4
        && withProgress.progress.label === '木头',
        JSON.stringify(withProgress.progress));
    reg.progress(a.job.id, { done: 9, total: 4 });
    check('② 进度会夹紧（done 不许超过 total）', reg.get(a.job.id).progress.done === 4);

    t = 3000;
    // ★ t9：`succeed()` 的前置条件是"执行过"（否则真机上的"收到但从未执行"会被冒充成成功）
    reg.markExecuted(a.job.id, { label: 'collectBlocks' });
    const done = reg.succeed(a.job.id, { detail: '完成 4/4' });
    check('② 执行过之后才允许 succeeded，且 endedAt 落在成功那一刻',
        done.ok && done.job.state === JOB_STATE.SUCCEEDED && done.job.endedAt === 3000 && done.job.detail === '完成 4/4');

    const late = reg.fail(a.job.id, '晚到的失败');
    check('★ ② 终态不可变（成功之后再报失败被拒，不能把结论改掉）',
        late.ok === false && late.reason === 'job_terminal' && reg.get(a.job.id).state === JOB_STATE.SUCCEEDED);

    // ★ t9 新增：没执行过 → succeed() 必须拒绝，并**如实**记成 failed（不许冒充成功）
    {
        const n = reg.accept({ agent: 'botA', message: '!collectBlocks("木头",4)' });
        reg.start(n.job.id);
        const fakeSuccess = reg.succeed(n.job.id, { detail: '执行完成' });
        check('★ ② 没执行过的作业不许 succeeded（succeed() 自己守着，不是靠调用方自觉）',
            fakeSuccess.ok === true
            && fakeSuccess.job.state === JOB_STATE.FAILED
            && fakeSuccess.job.settledBy === 'not-executed'
            && /没有真正执行/.test(String(fakeSuccess.job.reason)),
            `${fakeSuccess.job?.state} / ${fakeSuccess.job?.settledBy} / ${fakeSuccess.job?.reason}`);
    }

    // 失败必须带可读原因（包括"没有原因"这种情况）
    const f = reg.accept({ agent: 'botA', message: '!collectBlocks("木头",4)' });
    reg.start(f.job.id);
    const failed = reg.fail(f.job.id, '');
    check('★ ② 失败必须带可读原因（没给原因也不许留空白）',
        failed.ok && failed.job.state === JOB_STATE.FAILED
        && typeof failed.job.reason === 'string' && failed.job.reason.length > 0,
        failed.job?.reason);

    const c = reg.accept({ agent: 'botA', message: '!goToPlayer("x")' });
    reg.start(c.job.id);
    const cancelled = reg.cancel(c.job.id, '面板停止');
    check('② 取消 = cancelled（原因「面板停止」）',
        cancelled.ok && cancelled.job.state === JOB_STATE.CANCELLED && cancelled.job.reason === '面板停止');

    check('② 未知 id：三种迁移都明确回 unknown_job（不崩、不静默）',
        reg.start('job-nope-1').reason === 'unknown_job'
        && reg.fail('job-nope-1', 'x').reason === 'unknown_job'
        && reg.cancel('job-nope-1').reason === 'unknown_job');

    // 终态集合与状态名一致（防止有人加了第六态却忘了登记）
    check('② 终态集合 = succeeded/failed/cancelled',
        TERMINAL_STATES.length === 3
        && TERMINAL_STATES.includes(JOB_STATE.SUCCEEDED)
        && TERMINAL_STATES.includes(JOB_STATE.FAILED)
        && TERMINAL_STATES.includes(JOB_STATE.CANCELLED));
}

// ══════════════════════════════════════════════════════════════════════════
// ③ 重试：新一次尝试（attempt+1）+ **保留上次失败原因**
// ══════════════════════════════════════════════════════════════════════════
{
    const reg = createJobRegistry({ now: () => 5000 });
    const first = reg.accept({ agent: 'botA', message: '!collectBlocks("木头",4)', command: '!collectBlocks' });
    reg.start(first.job.id);
    reg.fail(first.job.id, 'NO_PATH: 附近没有可安全到达的树');

    const running = reg.accept({ agent: 'botA', message: '!collectBlocks("木头",4)' });
    reg.start(running.job.id);
    check('★ ③ 还在跑的作业不许重试（否则同一件事并发两份）',
        reg.retry(running.job.id).ok === false && reg.retry(running.job.id).reason === 'job_running');

    const again = reg.retry(first.job.id);
    check('★ ③ 重试 = 新作业（新 id / attempt=2 / retryOf 指回上一单）',
        again.ok && again.job.id !== first.job.id && again.job.attempt === 2
        && again.job.retryOf === first.job.id,
        `attempt=${again.job?.attempt} retryOf=${again.job?.retryOf}`);
    check('★ ③ 重试**保留上次失败原因**（面板能显示"上次为什么没成"）',
        again.job.previousFailure === 'NO_PATH: 附近没有可安全到达的树',
        String(again.job?.previousFailure));
    check('③ 重试后新作业从 accepted 重新开始（旧作业结论不被改写）',
        again.job.state === JOB_STATE.ACCEPTED && reg.get(first.job.id).state === JOB_STATE.FAILED);
    check('③ 未知作业重试 → unknown_job', reg.retry('job-nope-2').reason === 'unknown_job');
}

// ══════════════════════════════════════════════════════════════════════════
// ④ 命令层结果 → 作业状态的映射（纯函数，含"失败必须可读"）
// ══════════════════════════════════════════════════════════════════════════
{
    const okRes = outcomeOfActionResult({
        label: 'collectBlocks',
        result: { ok: true, code: 'OK', message: '', data: { count: 4, want: 4 } },
        codeReturn: { code: 'OK' },
    });
    check('④ 成功：succeeded + 「完成 4/4」+ 进度 4/4',
        okRes.state === JOB_STATE.SUCCEEDED && okRes.detail === '完成 4/4'
        && okRes.progress.done === 4 && okRes.progress.total === 4);

    const failRes = outcomeOfActionResult({
        label: 'collectBlocks',
        result: { ok: false, code: 'NO_PATH', message: '附近没有可安全到达的树', data: {} },
        codeReturn: { code: 'NO_PATH' },
    });
    check('★ ④ 失败：failed + 可读原因（`NO_PATH: 附近没有可安全到达的树`）',
        failRes.state === JOB_STATE.FAILED
        && failRes.reason === 'NO_PATH: 附近没有可安全到达的树', failRes.reason);

    const interrupted = outcomeOfActionResult({
        label: 'collectBlocks', result: null, codeReturn: { interrupted: true },
    });
    check('④ 被打断 → cancelled（打断 ≠ 失败：玩家换了主意/按了停）',
        interrupted.state === JOB_STATE.CANCELLED);

    const timedout = outcomeOfActionResult({ label: 'collectBlocks', result: null, codeReturn: { timedout: true } });
    check('④ 超时 → failed（"没做完"不是"没找到目标"）',
        timedout.state === JOB_STATE.FAILED && /超时/.test(timedout.reason), timedout.reason);

    check('④ 没有结构化结果 → 不猜（返回 null，交给回复/异常兜底）',
        outcomeOfActionResult({ label: 'x', result: '一段文本', codeReturn: {} }) === null);
    check('④ 异常 → 一句可读原因（单行、不空）',
        reasonOfError(new Error('boom\nstack line')) === 'boom' && reasonOfError(null).length > 0);
}

// ══════════════════════════════════════════════════════════════════════════
// ⑤ 真命令链：`executeCommand` → runAsAction → 作业 failed（中途失败）
//    这条走的是**真命令表 + 真 runAsAction**，只是用一个假 agent 承载。
// ══════════════════════════════════════════════════════════════════════════
function makeAgent({ runAction } = {}) {
    const agent = {
        name: 'botA',
        currentPanelJobId: null,
        __identityStub: { enabled: true, legacyNames: false, resolve: () => ({ level: 'owner' }) },
        prompter: { profile: { permissions: { identity: { enabled: true } } } },
        bot: { registry: { blocksByName: {} }, players: {} },
        history: { clear() {} },
        openChat() {},
        self_prompter: { isActive: () => false },
        actions: {
            executing: false,
            currentActionLabel: null,
            stopped: 0,
            interrupted: 0,
            async runAction(label, fn) {
                await fn();
                return { code: 'OK' };
            },
            // 不写成 async：lint 的 require-await 要求 async 里必须有 await；
            // 返回 resolved promise 与 `async stop(){…}` 等价（`_stopJob` 里是 await 它的）
            // 真实现会循环 requestInterrupt 直到 executing=false —— 这里照那个语义收尾。
            stop() { agent.actions.stopped += 1; agent.actions.executing = false; return Promise.resolve(); },
        },
        // ★ t9（缺陷 3）：真实现是 `bot.interrupt_code = true; stopDigging(); collectBlock.cancelTask();
        //   pathfinder.stop(); pvp.stop()`。用例里只需要证明**它被调到了**。
        requestInterrupt() {
            agent.actions.interrupted += 1;
            agent.actions.interruptCalls = (agent.actions.interruptCalls ?? 0) + 1;
        },
        noteCancel() { agent.actions.cancelled = (agent.actions.cancelled ?? 0) + 1; },
    };
    if (typeof runAction === 'function') agent.actions.runAction = runAction(agent);
    return agent;
}

// 静音：采集链路的事件日志在用例里没意义（只保留测试自己的 PASS/FAIL）
const realLog = console.log;
const quiet = (fn) => async () => {
    console.log = (...args) => { if (String(args[0]).startsWith('PASS') || String(args[0]).startsWith('FAIL')) realLog(...args); };
    try { return await fn(); } finally { console.log = realLog; }
};

{
    const { serverProxy } = await import('../src/agent/mindserver_proxy.js');
    const { panelJobs } = await import('../src/agent/library/panel_jobs.js');

    // 假 socket：只收 job:state 帧；并把 _wireJobPush 真的接上（那是生产路径的一部分）
    const frames = [];
    serverProxy.socket = { connected: true, emit: (ev, ...rest) => { if (ev === 'job:state') frames.push(rest); } };
    serverProxy._wireJobPush();

    // ── ⑤-A 中途失败（真命令：不认识的方块 → NO_TARGET）──
    const agentA = makeAgent();
    agentA.respondFunc = (from, message, opts) => executeCommand(agentA, message, opts);
    serverProxy.agent = agentA;

    await quiet(async () => {
        const jobId = newJobId(1730000000123);
        agentA.__jobId = jobId;
        serverProxy._onSendMessage({ message: '!collectBlocks("不存在的方块",1)', jobId });
        await tick(); await tick();
    })();

    const anyFailed = frames.at(-1)?.[1] ?? panelJobs.get(agentA.__jobId);
    check('★ ⑤ 真命令链的失败落进作业状态（不是只进日志）',
        anyFailed && anyFailed.state === JOB_STATE.FAILED
        && /NO_TARGET/.test(String(anyFailed.reason)) && /不认识/.test(String(anyFailed.reason)),
        `${anyFailed?.state} / ${anyFailed?.reason}`);
    check('⑤ 真命令链走过 runAsAction ⇒ 作业被标记 executed（成功的前置条件来自真实执行）',
        panelJobs.get(agentA.__jobId)?.executed === true,
        `executed=${panelJobs.get(agentA.__jobId)?.executed}`);
    // ★ 这一条守的是**顺序**：命令层先报 failed（终态），随后 respondFunc 的 promise 才 resolve。
    //   若"回复已返回"那条兜底能覆盖终态，面板就会把一次真实的 NO_TARGET 显示成"成功"。
    check('★ ⑤ 命令层已报失败时，后到的"回复已返回"**不**把结论改写成成功',
        panelJobs.get(agentA.__jobId)?.state === JOB_STATE.FAILED,
        panelJobs.get(agentA.__jobId)?.state);
    check('⑤ 失败帧带 command 名（面板能显示"哪条指令失败了"）',
        anyFailed?.command === '!collectBlocks', String(anyFailed?.command));
    check('⑤ 作业结束后 currentPanelJobId 被摘掉（不残留成"还在跑"）',
        agentA.currentPanelJobId === null);

    // ── ⑤-A2 ★ t9 缺陷 2 的**顺序**判据：终态必须在动作槽释放之后才落 ──
    //   真链：executeCommand → runAsAction（在 actionFn 内部）→ `_executeAction` 的
    //   `await actionFn()` 之后才把 executing 置 false。若落库是同步的，面板就可能在同一
    //   瞬间读到「作业 succeeded/failed + action.isIdle=false」。
    //   断言用的是**真命令链 + 真 setImmediate 延迟**，不是我自己造的时序。
    {
        const agentOrder = makeAgent();
        // 模拟真 _executeAction：动作期间 executing=true，结束后同步置 false
        agentOrder.actions.runAction = async (label, fn) => {
            agentOrder.actions.executing = true;
            try { await fn(); } finally { agentOrder.actions.executing = false; }
            return { code: 'OK' };
        };
        agentOrder.respondFunc = (from, message, opts) => executeCommand(agentOrder, message, opts);
        serverProxy.agent = agentOrder;
        const oid = newJobId(1730000000131);
        // 记录"帧发出时动作槽是否还占着"
        const emittedWhileExecuting = [];
        serverProxy.socket = {
            connected: true,
            emit: (ev, ...rest) => {
                if (ev === 'job:state') {
                    const st = rest[1]?.state;
                    if (st === 'succeeded' || st === 'failed' || st === 'cancelled') {
                        emittedWhileExecuting.push(agentOrder.actions.executing === true);
                    }
                }
            },
        };
        serverProxy._wireJobPush();
        await quiet(async () => {
            serverProxy._onSendMessage({ message: '!collectBlocks("不存在的方块",1)', jobId: oid });
            // 此刻动作已经结束（executeCommand 已返回），但作业**还没**落终态（被 setImmediate 推迟了）
            await tick();          // 让 executeCommand/runAsAction 的续体跑完
            await tick();          // 跨过 setImmediate
        })();
        check('★ ⑤-A2 终态帧发出时动作槽**已释放**（不会出现「已完成 + isIdle=false」并存）',
            emittedWhileExecuting.length > 0 && emittedWhileExecuting.every((v) => v === false),
            `frames=${JSON.stringify(emittedWhileExecuting)}`);
        check('⑤-A2 该作业确实走到了终止状态（延迟不是"丢帧"）',
            panelJobs.get(oid)?.state === JOB_STATE.FAILED, panelJobs.get(oid)?.state);
        // 复原帧收集器（后面几段还要用）
        serverProxy.socket = { connected: true, emit: (ev, ...rest) => { if (ev === 'job:state') frames.push(rest); } };
        serverProxy._wireJobPush();
    }

    // ── ⑤-B rejection → failed（需求 3 明确点名的那条）──
    const agentB = makeAgent();
    agentB.respondFunc = () => Promise.reject(new Error('模型断开：ECONNRESET'));
    serverProxy.agent = agentB;
    frames.length = 0;
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: newJobId(1730000000456) });
    await tick(); await tick();
    const rejected = frames.filter(([, v]) => v?.state === JOB_STATE.FAILED).at(-1)?.[1];
    check('★ ⑤ rejected promise → failed + 可读原因（原来只记栈）',
        rejected?.state === JOB_STATE.FAILED && /ECONNRESET/.test(String(rejected.reason)),
        `${rejected?.state} / ${rejected?.reason}`);
    check('⑤ 失败原因里没有换行（面板一行能显示）',
        typeof rejected?.reason === 'string' && !rejected.reason.includes('\n'));

    // ── ⑤-C 同步抛错 → failed（catch 分支）──
    const agentC = makeAgent();
    agentC.respondFunc = () => { throw new Error('respondFunc 同步炸了'); };
    serverProxy.agent = agentC;
    frames.length = 0;
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: newJobId(1730000000789) });
    await tick();
    const thrown = frames.filter(([, v]) => v?.state === JOB_STATE.FAILED).at(-1)?.[1];
    check('★ ⑤ 同步抛错 → failed + 可读原因（catch 分支也落状态）',
        thrown?.state === JOB_STATE.FAILED && /同步炸了/.test(String(thrown.reason)),
        `${thrown?.state} / ${thrown?.reason}`);

    // ── ⑤-D 「回复已返回」**不再**等于成功（t9 缺陷 1 的回归点）──
    //   旧行为：respondFunc resolve ⇒ _succeedJob(..., 'reply') ⇒ succeeded。
    //   真机后果：两条采集指令**收到但从未执行**，作业照样 succeeded、detail 是默认"执行完成"。
    //   新行为：一轮结束但 `used_command=false`（她没调命令 / 被权限拒）⇒ **failed + 可读原因**。
    const agentD = makeAgent();
    agentD.respondFunc = () => Promise.resolve(false);      // false = 这一轮没执行任何命令
    serverProxy.agent = agentD;
    frames.length = 0;
    const unexecutedJobId = newJobId(1730000000999);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: unexecutedJobId });
    await tick(); await tick();
    const unexec = panelJobs.get(unexecutedJobId);
    check('★ ⑤-D 回复已返回但**没执行** ⇒ failed + 可读原因（不再冒充 succeeded）',
        unexec?.state === JOB_STATE.FAILED && unexec.settledBy === 'unexecuted'
        && /没有执行/.test(String(unexec.reason)) && unexec.executed === false,
        `${unexec?.state} / ${unexec?.settledBy} / ${unexec?.reason}`);
    check('★ ⑤-D 也不许出现默认 detail「执行完成」（那是假成功的标志）',
        !/^执行完成$/.test(String(unexec?.detail ?? '')), String(unexec?.detail));

    // ── ⑤-D1 `used_command=true` 但**没进动作**（t14：这一支此前零断言保护）──
    //   为什么必须单独立一条：t13 把这段文案收进 `panel_jobs.reportNotExecuted()` 时发现，
    //   原实现**缺这一支** —— 直接接线会把「她调了命令、但命令没进任何动作」与
    //   「她根本没调用命令」collapse 成同一句话，于是玩家看到的失败原因会指向错误的方向
    //   （前者该查动作层/动作槽，后者该查权限或模型有没有听懂）。
    //   所以本用例守的是**两句不同的话**，不是"能报失败就行"。
    const agentD1 = makeAgent();
    agentD1.respondFunc = () => Promise.resolve(true);      // true = 调了命令，但没进入任何动作
    serverProxy.agent = agentD1;
    frames.length = 0;
    const usedNoActionJobId = newJobId(1730000000998);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: usedNoActionJobId });
    await tick(); await tick();
    const usedNoAction = panelJobs.get(usedNoActionJobId);
    check('★ ⑤-D1 used_command=true 但没进动作 ⇒ failed + 另一句原因',
        usedNoAction?.state === JOB_STATE.FAILED && usedNoAction.settledBy === 'unexecuted'
        && /调用了命令，但命令没有进入任何动作/.test(String(usedNoAction.reason)),
        `${usedNoAction?.state} / ${usedNoAction?.settledBy} / ${usedNoAction?.reason}`);
    // ★ 回归防线本身：两种"没执行"必须**不是同一句话**（合并分支/共用文案 ⇒ 这里必红）
    check('★ ⑤-D1 两种「没执行」的原因必须是**两句不同的话**（防 collapse 回归）',
        typeof usedNoAction?.reason === 'string' && typeof unexec?.reason === 'string'
        && usedNoAction.reason !== unexec.reason
        && !/面板发出去了/.test(String(usedNoAction.reason))
        && !/调用了命令，但命令没有进入任何动作/.test(String(unexec.reason)),
        `true→${String(usedNoAction?.reason).slice(0, 40)} | false→${String(unexec?.reason).slice(0, 40)}`);

    // ── ⑤-D2 **执行了**、动作也报过结果 ⇒ succeeded（settledBy 来自动作层）──
    const agentD2 = makeAgent();
    agentD2.respondFunc = () => {
        // 模拟真实链：动作启动 → 打 executed 标记 → 动作层报结构化结果（这里是"完成 4/4"）
        const jid = agentD2.currentPanelJobId;
        markJobExecuted(jid, { label: 'collectBlocks' });
        reportCommandOutcome(jid, {
            label: 'collectBlocks',
            result: { ok: true, code: 'OK', message: '', data: { count: 4, want: 4 } },
            codeReturn: { code: 'OK' },
            completed: true,
        });
        return Promise.resolve(true);                        // true = 她确实执行了命令
    };
    serverProxy.agent = agentD2;
    frames.length = 0;
    const executedJobId = newJobId(1730000001001);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: executedJobId });
    await tick(); await tick();
    const execOk = panelJobs.get(executedJobId);
    check('★ ⑤-D2 动作层报成功 ⇒ succeeded（settledBy=action，且 executed=true）',
        execOk?.state === JOB_STATE.SUCCEEDED && execOk.settledBy === 'action'
        && execOk.executed === true && /4\/4/.test(String(execOk.detail)),
        `${execOk?.state} / ${execOk?.settledBy} / ${execOk?.detail}`);

    // ── ⑤-D3 长任务**运行期**不得进终态（t9 缺陷 2）──
    //   回合提前 resolve（例如模型已回话、动作还在跑）时，只要作业"执行过"就必须留在 running，
    //   绝不能被兜底成 succeeded —— 否则面板会同时显示"已完成"和"还在跑"。
    const agentD3 = makeAgent();
    agentD3.respondFunc = () => {
        markJobExecuted(agentD3.currentPanelJobId, { label: 'collectBlocks' });   // 动作已启动，仍在跑
        agentD3.actions.executing = true;                                        // 动作槽仍被占着
        return Promise.resolve(true);
    };
    serverProxy.agent = agentD3;
    frames.length = 0;
    const longJobId = newJobId(1730000001002);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",64)', jobId: longJobId });
    await tick(); await tick();
    const longState = panelJobs.get(longJobId);
    check('★ ⑤-D3 动作还在跑 ⇒ 作业**留在 running**（不许 succeeded 与 isIdle=false 并存）',
        longState?.state === JOB_STATE.RUNNING && longState.executed === true,
        `${longState?.state} executed=${longState?.executed}`);
    agentD3.actions.executing = false;

    // ── ⑤-D4 执行过但动作层没报结果（异常退出）⇒ 不许永远挂 running ──
    const agentD4 = makeAgent();
    agentD4.respondFunc = () => {
        markJobExecuted(agentD4.currentPanelJobId, { label: 'collectBlocks' });
        // 故意不报终态、且动作槽已经释放（模拟 runAction 自己抛错被 executeCommand 兜住）
        return Promise.resolve(true);
    };
    serverProxy.agent = agentD4;
    frames.length = 0;
    const leakJobId = newJobId(1730000001003);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",64)', jobId: leakJobId });
    await tick(); await tick();
    const leak = panelJobs.get(leakJobId);
    check('★ ⑤-D4 执行过但没人报结果 ⇒ failed + 可读原因（不许永远挂在 running）',
        leak?.state === JOB_STATE.FAILED && leak.settledBy === 'action-missing'
        && /没有报告结果/.test(String(leak.reason)),
        `${leak?.state} / ${leak?.settledBy} / ${leak?.reason}`);

    // ── ⑤-E 普通聊天**不开作业**（需求 1 的边界）──
    const agentE = makeAgent();
    let calls = 0;
    agentE.respondFunc = () => { calls += 1; return Promise.resolve('好的'); };
    serverProxy.agent = agentE;
    const before = panelJobs.size();
    serverProxy._onSendMessage({ message: '帮我砍点木头' });
    await tick();
    check('★ ⑤ 普通聊天保持原样：**不产生作业**，但对话照常执行',
        panelJobs.size() === before && calls === 1, `size=${panelJobs.size()} calls=${calls}`);

    // ── ⑤-F job:list / job:stop / job:retry（面板侧三个动作的 agent 端）──
    const agentF = makeAgent();
    agentF.respondFunc = () => Promise.reject(new Error('第一次就失败'));
    serverProxy.agent = agentF;
    const stopJobId = newJobId(1730000001111);
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: stopJobId });
    await tick(); await tick();

    const listAck = await new Promise((resolve) => serverProxy._replyJobs({ limit: 20 }, resolve));
    check('⑤ job:list 回最近作业（含刚接的那条；新的在前）',
        listAck.ok === true && Array.isArray(listAck.jobs)
        && listAck.jobs.some((j) => j.id === stopJobId)
        && listAck.jobs.every((j, i) => i === 0 || (listAck.jobs[i - 1].createdAt >= j.createdAt)),
        `n=${listAck.jobs?.length} want=${stopJobId} ids=${JSON.stringify((listAck.jobs ?? []).map((j) => j.id))}`);

    const stopAck = await new Promise((resolve) => { serverProxy._stopJob({ jobId: stopJobId }, resolve); });
    check('⑤ 对已失败的作业 job:stop 被拒（不把已出结论的单改成"已取消"）',
        stopAck.ok === false && String(stopAck.message).includes('已经结束'), JSON.stringify(stopAck));

    // 重试：新作业 attempt=2，保留上次失败原因，并且**真的又跑了一次**
    let runs = 0;
    agentF.respondFunc = () => {
        runs += 1;
        // 模拟"重跑真的执行了并报成功"（t9：成功只能来自动作层）
        const jid = agentF.currentPanelJobId;
        markJobExecuted(jid, { label: 'collectBlocks' });
        reportCommandOutcome(jid, {
            label: 'collectBlocks',
            result: { ok: true, code: 'OK', message: '', data: { count: 4, want: 4 } },
            codeReturn: { code: 'OK' },
            completed: true,
        });
        return Promise.resolve(true);
    };
    const retryAck = await new Promise((resolve) => { serverProxy._retryJob({ jobId: stopJobId }, resolve); });
    await tick(); await tick();
    check('★ ⑤ job:retry → 新作业（新 jobId / attempt=2 / 保留上次失败原因）',
        retryAck.ok === true && retryAck.jobId !== stopJobId
        && retryAck.job.attempt === 2
        && retryAck.job.previousFailure === '第一次就失败',
        `attempt=${retryAck.job?.attempt} prev=${retryAck.job?.previousFailure}`);
    check('⑤ 重试真的重跑了那条指令（respondFunc 被再调一次）', runs === 1, `runs=${runs}`);
    check('⑤ 重试之后新作业走到 succeeded（动作层报的结果）',
        panelJobs.get(retryAck.jobId)?.state === JOB_STATE.SUCCEEDED,
        panelJobs.get(retryAck.jobId)?.state);

    // ── 停止一条**正在跑**的作业 → cancelled **且真的打断动作**（t9 缺陷 3）──
    const runningJobId = newJobId(1730000001222);
    let release;
    agentF.respondFunc = () => new Promise((resolve) => { release = resolve; });
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: runningJobId });
    await tick();
    // 模拟"动作真的在跑"：executing=true 且 currentPanelJobId 指着这条作业
    agentF.actions.executing = true;
    agentF.actions.interruptCalls = 0;
    const stopAck2 = await new Promise((resolve) => { serverProxy._stopJob({ jobId: runningJobId }, resolve); });
    check('★ ⑤ 停止 → cancelled（状态先落地，再真的打断她）',
        stopAck2.ok === true && stopAck2.state === JOB_STATE.CANCELLED
        && stopAck2.job?.reason === '面板停止', JSON.stringify(stopAck2.job?.reason));
    check('⑤ 停止会调用 actions.stop（不是只把状态改成 cancelled）',
        agentF.actions.stopped >= 1, `stopped=${agentF.actions.stopped}`);
    // ★★★ t9 缺陷 3 的判据：`bot.interrupt` 必须真的发出 —— 旧版在这里直接
    //   `return` 一句"已经结束了"（因为作业早在毫秒级被 replies 兜底成 succeeded），
    //   `actions.stop()` 一次都没被调用，于是 job:stop 之后她还在挖。
    check('★ ⑤ 停止真的发出了中断（agent.requestInterrupt 被调用，不是只改状态）',
        (agentF.actions.interruptCalls ?? 0) >= 1, `interruptCalls=${agentF.actions.interruptCalls}`);
    check('★ ⑤ 停止后动作槽已释放（executing=false，她不会继续干）',
        agentF.actions.executing === false, `executing=${agentF.actions.executing}`);
    check('★ ⑤ stop ack 如实回报是否打断了动作（面板/ e2e 据此判断真停手没有）',
        stopAck2.actionWasRunning === true && stopAck2.interrupted === true && stopAck2.stillExecuting === false,
        JSON.stringify({ was: stopAck2.actionWasRunning, int: stopAck2.interrupted, still: stopAck2.stillExecuting }));
    // 收尾：让那条挂起的 promise 结束，别把用例拖死
    release?.('done');
    await tick();
    check('⑤ 迟到的"完成"不会把已取消的作业改回成功',
        panelJobs.get(runningJobId)?.state === JOB_STATE.CANCELLED,
        panelJobs.get(runningJobId)?.state);

    // ── ⑤-G 「停不下来」时回执不许挂住（e2e 的 4a 就是被 5s 转发超时误判成红的）──
    //   真实现里 actions.stop() 会走满 10 秒僵尸窗口；这里用一个永不 resolve 的 stop 模拟它。
    {
        const agentG = makeAgent();
        agentG.actions.stop = () => new Promise(() => { /* 永不 settle：模拟停不下来 */ });
        let interruptedG = 0;
        agentG.requestInterrupt = () => { interruptedG += 1; };
        agentG.respondFunc = () => new Promise(() => { /* 回合也不结束 */ });
        serverProxy.agent = agentG;
        const stubbornJobId = newJobId(1730000001333);
        serverProxy._onSendMessage({ message: '!collectBlocks("木头",64)', jobId: stubbornJobId });
        await tick();
        agentG.actions.executing = true;
        const t0 = Date.now();
        const ackG = await new Promise((resolve) => { serverProxy._stopJob({ jobId: stubbornJobId }, resolve); });
        const elapsed = Date.now() - t0;
        check('★ ⑤-G 停不下来时回执**仍然按时回来**（不把面板/ e2e 拖进转发超时）',
            ackG.ok === true && ackG.state === JOB_STATE.CANCELLED && elapsed < 5000,
            `elapsed=${elapsed}ms`);
        check('⑤-G 但 ack 不撒谎：stillExecuting=true（动作确实还在跑）',
            ackG.stillExecuting === true && interruptedG >= 1,
            JSON.stringify({ still: ackG.stillExecuting, interrupted: interruptedG }));
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑥ 面板侧协议（panel_job_server.js）：只给面板 + 转发 + 超时 + 只认 agent 推状态
// ══════════════════════════════════════════════════════════════════════════
{
    /** 假 socket：记下注册的 handler，`emit` 会**派发给自己注册的 handler**（等同真 socket 的方向） */
    const makeSocket = (role, agentName = null) => {
        const handlers = new Map();
        const emitted = [];
        return {
            socket: {
                role,
                agentName,
                id: `sock-${role}`,
                handshake: { address: '127.0.0.1' },
                on: (ev, fn) => handlers.set(ev, fn),
                emit: (ev, ...rest) => {
                    emitted.push([ev, ...rest]);
                    const fn = handlers.get(ev);
                    if (fn) fn(...rest);
                },
            },
            handlers,
            emitted,
        };
    };

    const panel = makeSocket('panel');
    const agentSock = makeSocket('agent', 'botA');
    let connectHandler = null;
    const broadcast = [];
    const io = {
        on: (ev, fn) => { if (ev === 'connection') connectHandler = fn; },
        emit: (ev, ...rest) => broadcast.push([ev, ...rest]),
    };

    attachPanelJobServer({
        io,
        connections: { botA: { socket: agentSock.socket }, botDead: {} },
        knownAgent: (n) => (Object.prototype.hasOwnProperty.call({ botA: 1, botDead: 1 }, String(n)) ? String(n) : null),
        socketRole: (s) => s?.role ?? null,
        ROLE_PANEL: 'panel',
        takeToken: () => true,
        isAgentIdentity: (s) => s?.role === 'agent',
        agentNameOfSocket: (s) => s?.agentName ?? null,
        requestTimeoutMs: 30,
        // ★ 控制面码表由装配点注入（真源是 mindserver 的 CONTROL_CODE）。
        //   用例里给一份同形的假件，顺手证明"不注入就起不来"（见下面 ⑥-0）。
        CONTROL_CODE: {
            RATE_LIMITED: 'RATE_LIMITED', PANEL_ONLY: 'PANEL_ONLY', UNKNOWN_AGENT: 'UNKNOWN_AGENT',
            NOT_RUNNING: 'NOT_RUNNING', NOT_IN_GAME: 'NOT_IN_GAME',
            ALREADY_RUNNING: 'ALREADY_RUNNING', BAD_REQUEST: 'BAD_REQUEST',
        },
    });
    check('⑥-0 没注入 CONTROL_CODE ⇒ 当场抛（不静默造第二套码表）',
        (() => {
            try {
                attachPanelJobServer({ io: { on: () => {} } });
                return false;
            } catch (e) { return /CONTROL_CODE/.test(String(e?.message)); }
        })());
    check('⑥ 注册了就挂在 io 的 connection 上', typeof connectHandler === 'function');
    connectHandler(panel.socket);
    connectHandler(agentSock.socket);

    const names = [...panel.handlers.keys()].sort();
    check('★ ⑥ 面板事件都在这一处注册（job:list / job:stop / job:retry）',
        ['job:list', 'job:retry', 'job:stop'].every((n) => names.includes(n)), names.join(','));

    // 面板 → 转发 → agent 回执 → 面板收到同一个 ack
    {
        // agent 侧假装是 proxy：收到 job:list 就回执
        agentSock.socket.on('job:list', (payload, cb) => cb({ ok: true, jobs: [{ id: 'job-x-1', state: 'running' }], limit: payload.limit }));
        const ack = await new Promise((resolve) => panel.handlers.get('job:list')('botA', { limit: 3 }, resolve));
        check('⑥ job:list 转发给 bot 并原样回执',
            ack.ok === true && ack.jobs[0].id === 'job-x-1' && ack.limit === 3, JSON.stringify(ack));
        check('⑥ 转发时带上了 panel 的参数（limit=3）', ack.limit === 3);
    }

    // 非面板连接 → PANEL_ONLY（agent 凭据不能指挥/窥视作业）
    {
        const ack = await new Promise((resolve) => agentSock.handlers.get('job:stop')('botA', 'job-x-1', resolve));
        check('★ ⑥ 非面板连接发 job:stop → PANEL_ONLY（与 send-message 同一条口径）',
            ack.ok === false && ack.code === 'PANEL_ONLY', JSON.stringify(ack));
    }

    // 未知 agent / 没通道
    {
        const unknown = await new Promise((resolve) => panel.handlers.get('job:stop')('nobody', 'job-x-1', resolve));
        const offline = await new Promise((resolve) => panel.handlers.get('job:list')('botDead', {}, resolve));
        check('⑥ 未知 agent → UNKNOWN_AGENT；通道为空 → NOT_IN_GAME（都显式回，不静默）',
            unknown.code === 'UNKNOWN_AGENT' && offline.code === 'NOT_IN_GAME',
            `${unknown.code} / ${offline.code}`);
    }

    // 缺参数
    {
        const ack = await new Promise((resolve) => panel.handlers.get('job:retry')('botA', '', resolve));
        check('⑥ 缺 jobId → BAD_REQUEST（不转发一条没头的请求）',
            ack.ok === false && ack.code === 'BAD_REQUEST', JSON.stringify(ack));
    }

    // 超时：agent 不回执 → 面板拿到 TIMEOUT（不会永远转圈）
    {
        agentSock.socket.on('job:retry', () => { /* 故意不回 */ });
        let timeoutAck = null;
        panel.handlers.get('job:retry')('botA', 'job-x-1', (p) => { timeoutAck = p; });
        // ★ 这里用 sleep 而不是直接 await 那个 promise：生产侧的等待定时器是 **unref** 的
        //   （服务端永远有 io 句柄，不需要靠它保活），而用例进程没有别的句柄 ——
        //   只有本用例自己的定时器能让 loop 活到超时那一刻。
        await sleep(80);
        check('★ ⑥ agent 不回执 → BAD_REQUEST + 一句说明（面板不会永远转圈）',
            timeoutAck?.ok === false && timeoutAck?.code === 'BAD_REQUEST'
            && /没有回执/.test(String(timeoutAck?.message)), JSON.stringify(timeoutAck));
    }

    // job:state：只有 agent 连接能推；推上去变成 job:changed 广播（白名单字段）
    {
        const frame = { id: 'job-x-1', state: 'failed', reason: '附近没有可安全到达的树', evil: 'x' };
        panel.handlers.get('job:state')('botA', frame);         // 面板伪造 → 丢弃
        const forged = broadcast.length;
        agentSock.handlers.get('job:state')('botA', frame);     // agent 真的推 → 广播
        const last = broadcast.at(-1);
        check('★ ⑥ 面板伪造的 job:state 被丢弃（F-WEB-101 同源：不许伪造"她失败了"）', forged === 0);
        check('★ ⑥ agent 推的 job:state 广播成 job:changed（白名单字段，未知字段不进帧）',
            last?.[0] === 'job:changed' && last?.[1] === 'botA'
            && last?.[2]?.state === 'failed' && last?.[2]?.reason === '附近没有可安全到达的树'
            && !('evil' in (last?.[2] ?? {})),
            JSON.stringify(last));

        const spoofBefore = broadcast.length;
        agentSock.handlers.get('job:state')('botDead', frame);
        check('★ ⑥ agent 不能冒充另一个已注册 bot 推送 job:state',
            broadcast.length === spoofBefore, 'broadcast=' + (broadcast.length - spoofBefore));
        check('⑥ jobWireFrame 丢掉非白名单字段，但没有 id 的帧不收',
            jobWireFrame({ state: 'x' }) === null && !('evil' in jobWireFrame(frame)));
    }

    // ── ⑥-B t15：t9 的 executed/executedAt/executedLabel 必须能随**推送帧**到达面板 ──
    //   缺陷原貌：`job:list` 的 ack 走全量快照（带这三字段），而 `job:changed` 的推送帧
    //   过白名单时被剥掉 ⇒ 面板"刷新才准、实时不准"（executedLabel 无法随推送更新）。
    //   这里走**真实广播链路**（agent 推 job:state → 服务端 jobWireFrame → io.emit job:changed），
    //   不是只断言"字段写进了数组"。
    {
        const t9Frame = {
            id: 'job-x-2',
            state: 'succeeded',
            settledBy: 'action',
            executed: true,
            executedAt: 1730000000123,
            executedLabel: 'collectBlocks',
            detail: '完成 4/4',
        };
        agentSock.handlers.get('job:state')('botA', t9Frame);
        const last = broadcast.at(-1);
        const got = last?.[2] ?? {};
        check('★ ⑥-B job:changed 推送帧带 executed/executedAt/executedLabel（t9 字段不再被剥）',
            last?.[0] === 'job:changed'
            && got.executed === true && got.executedAt === 1730000000123
            && got.executedLabel === 'collectBlocks',
            JSON.stringify({ executed: got.executed, executedAt: got.executedAt, executedLabel: got.executedLabel }));
        // 与 job:list 的一致性：推送帧的字段集合必须覆盖快照的全部字段
        // （否则就会出现"刷新才准、实时不准"——这正是 t15 的缺陷形态）。
        // 用一个**真实作业的快照**来比对，而不是手写字段清单（手写清单会跟着漂）。
        const realSnap = panelJobs.latestRunning('botA') ?? panelJobs.list({ limit: 1, agent: 'botA' })[0] ?? null;
        const snapshotFields = Object.keys(realSnap ?? {});
        const framedSnap = jobWireFrame(realSnap);
        const frameFields = Object.keys(framedSnap ?? {});
        check('★ ⑥-B 白名单 ⊇ 快照全字段（推送帧不会比 job:list 少字段）',
            snapshotFields.length > 0
            && snapshotFields.every((k) => frameFields.includes(k) || k === 'why'),
            `snapshot=${snapshotFields.length} frame=${frameFields.length}`
            + ` 缺=${JSON.stringify(snapshotFields.filter((k) => !frameFields.includes(k) && k !== 'why'))}`);
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑦ 服务端接单：ack 里必须带 jobId（只有有副作用的指令才带）
//    —— 这是"面板拿得到 id 才能查/停/重试"的唯一入口。
// ══════════════════════════════════════════════════════════════════════════
{
    const { deliverSendMessage } = await import('../src/mindcraft/mindserver.js');
    const { ROLE_PANEL } = await import('../src/mindcraft/auth_gate.js');

    const mkSocket = () => ({ data: { role: ROLE_PANEL }, handshake: { address: '127.0.0.1' }, emit() {} });
    const mkTarget = () => {
        const sent = [];
        return { sent, emit: (ev, payload) => sent.push([ev, payload]) };
    };
    const mkAck = () => {
        const calls = [];
        const fn = (p) => calls.push(p);
        fn.calls = calls;
        return fn;
    };
    const depsFor = (target, jobId) => ({
        findAgent: (n) => (n === 'botA' ? 'botA' : null),
        connections: { botA: { socket: target } },
        takeToken: () => true,
        ...(jobId ? { newJobId: () => jobId } : {}),
    });

    // 有副作用 → ack 带 jobId + 语义分层第一层 accepted
    {
        const target = mkTarget();
        const ack = mkAck();
        const r = deliverSendMessage(mkSocket(), 'botA', { from: '面板', message: '!collectBlocks("木头",4)' }, ack,
            depsFor(target, 'job-fixed-0001'));
        const payload = target.sent[0]?.[1] ?? {};
        check('★ ⑦ 有副作用的指令：ack 带上可追踪的 jobId + state=accepted + command',
            r.ok === true && ack.calls[0]?.ok === true && ack.calls[0]?.jobId === 'job-fixed-0001'
            && ack.calls[0]?.state === 'accepted' && ack.calls[0]?.command === '!collectBlocks',
            JSON.stringify(ack.calls[0]));
        check('⑦ 投给 bot 的载荷也带同一个 jobId（两边认的是同一条作业）',
            payload.jobId === 'job-fixed-0001' && payload.message === '!collectBlocks("木头",4)');
        check('⑦ 白名单拷贝：载荷只有 from/message/jobId（没有把调用方字段整包塞进去）',
            Object.keys(payload).sort().join(',') === 'from,jobId,message', Object.keys(payload).join(','));
    }

    // 普通聊天 → 与改动前**完全一样**（ack 只有 ok，载荷没有 jobId）
    {
        const target = mkTarget();
        const ack = mkAck();
        const r = deliverSendMessage(mkSocket(), 'botA', { from: '面板', message: '帮我砍点木头' }, ack, depsFor(target));
        const payload = target.sent[0]?.[1] ?? {};
        check('★ ⑦ 普通聊天保持原样：ack 不带 jobId，载荷也不带（需求 1 的边界）',
            r.ok === true && ack.calls[0]?.ok === true && !('jobId' in ack.calls[0])
            && !('jobId' in payload) && payload.message === '帮我砍点木头',
            JSON.stringify(ack.calls[0]));
    }

    // 查询类指令同样不开作业
    {
        const target = mkTarget();
        const ack = mkAck();
        deliverSendMessage(mkSocket(), 'botA', { from: '面板', message: '!stats' }, ack, depsFor(target));
        check('⑦ 查询类指令（!stats）不开作业（ack 无 jobId）', !('jobId' in ack.calls[0]), JSON.stringify(ack.calls[0]));
    }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
if (fail) process.exit(1);
