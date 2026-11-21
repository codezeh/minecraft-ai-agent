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
    const done = reg.succeed(a.job.id, { detail: '完成 4/4' });
    check('② 成功 = succeeded，且 endedAt 落在成功那一刻',
        done.ok && done.job.state === JOB_STATE.SUCCEEDED && done.job.endedAt === 3000 && done.job.detail === '完成 4/4');

    const late = reg.fail(a.job.id, '晚到的失败');
    check('★ ② 终态不可变（成功之后再报失败被拒，不能把结论改掉）',
        late.ok === false && late.reason === 'job_terminal' && reg.get(a.job.id).state === JOB_STATE.SUCCEEDED);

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
            async runAction(label, fn) {
                await fn();
                return { code: 'OK' };
            },
            // 不写成 async：lint 的 require-await 要求 async 里必须有 await；
            // 返回 resolved promise 与 `async stop(){…}` 等价（`_stopJob` 里是 await 它的）
            stop() { agent.actions.stopped += 1; return Promise.resolve(); },
        },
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
    // ★ 这一条守的是**顺序**：命令层先报 failed（终态），随后 respondFunc 的 promise 才 resolve。
    //   若"回复已返回"那条兜底能覆盖终态，面板就会把一次真实的 NO_TARGET 显示成"成功"。
    check('★ ⑤ 命令层已报失败时，后到的"回复已返回"**不**把结论改写成成功',
        panelJobs.get(agentA.__jobId)?.state === JOB_STATE.FAILED,
        panelJobs.get(agentA.__jobId)?.state);
    check('⑤ 失败帧带 command 名（面板能显示"哪条指令失败了"）',
        anyFailed?.command === '!collectBlocks', String(anyFailed?.command));
    check('⑤ 作业结束后 currentPanelJobId 被摘掉（不残留成"还在跑"）',
        agentA.currentPanelJobId === null);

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

    // ── ⑤-D 成功（reply 结算，settledBy 可见）──
    const agentD = makeAgent();
    agentD.respondFunc = () => Promise.resolve('collectBlocks: OK 完成 4/4');
    serverProxy.agent = agentD;
    frames.length = 0;
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: newJobId(1730000000999) });
    await tick(); await tick();
    const succeeded = frames.filter(([, v]) => v?.state === JOB_STATE.SUCCEEDED).at(-1)?.[1];
    check('★ ⑤ 成功 → succeeded（没有结构化结果时 settledBy=reply，不假装精确）',
        succeeded?.state === JOB_STATE.SUCCEEDED && succeeded.settledBy === 'reply',
        `${succeeded?.state} / settledBy=${succeeded?.settledBy}`);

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

    const listAck = await new Promise((resolve) => serverProxy._replyJobs({ limit: 5 }, resolve));
    check('⑤ job:list 回最近作业（新的在前）',
        listAck.ok === true && Array.isArray(listAck.jobs) && listAck.jobs.length > 0
        && listAck.jobs[0].id === stopJobId, `n=${listAck.jobs?.length}`);

    const stopAck = await new Promise((resolve) => { serverProxy._stopJob({ jobId: stopJobId }, resolve); });
    check('⑤ 对已失败的作业 job:stop 被拒（不把已出结论的单改成"已取消"）',
        stopAck.ok === false && String(stopAck.message).includes('已经结束'), JSON.stringify(stopAck));

    // 重试：新作业 attempt=2，保留上次失败原因，并且**真的又跑了一次**
    let runs = 0;
    agentF.respondFunc = () => { runs += 1; return Promise.resolve('好了'); };
    const retryAck = await new Promise((resolve) => { serverProxy._retryJob({ jobId: stopJobId }, resolve); });
    await tick(); await tick();
    check('★ ⑤ job:retry → 新作业（新 jobId / attempt=2 / 保留上次失败原因）',
        retryAck.ok === true && retryAck.jobId !== stopJobId
        && retryAck.job.attempt === 2
        && retryAck.job.previousFailure === '第一次就失败',
        `attempt=${retryAck.job?.attempt} prev=${retryAck.job?.previousFailure}`);
    check('⑤ 重试真的重跑了那条指令（respondFunc 被再调一次）', runs === 1, `runs=${runs}`);
    check('⑤ 重试之后新作业是 succeeded（不再停在 accepted）',
        panelJobs.get(retryAck.jobId)?.state === JOB_STATE.SUCCEEDED,
        panelJobs.get(retryAck.jobId)?.state);

    // 停止一条**正在跑**的作业 → cancelled，并且真的调了 actions.stop
    const runningJobId = newJobId(1730000001222);
    let release;
    agentF.respondFunc = () => new Promise((resolve) => { release = resolve; });
    serverProxy._onSendMessage({ message: '!collectBlocks("木头",4)', jobId: runningJobId });
    await tick();
    const stopAck2 = await new Promise((resolve) => { serverProxy._stopJob({ jobId: runningJobId }, resolve); });
    check('★ ⑤ 停止 → cancelled（状态先落地，再真的打断她）',
        stopAck2.ok === true && stopAck2.state === JOB_STATE.CANCELLED
        && stopAck2.job?.reason === '面板停止', JSON.stringify(stopAck2.job?.reason));
    check('⑤ 停止会调用 actions.stop（不是只把状态改成 cancelled）',
        agentF.actions.stopped >= 1, `stopped=${agentF.actions.stopped}`);
    // 收尾：让那条挂起的 promise 结束，别把用例拖死
    release?.('done');
    await tick();
    check('⑤ 迟到的"完成"不会把已取消的作业改回成功',
        panelJobs.get(runningJobId)?.state === JOB_STATE.CANCELLED,
        panelJobs.get(runningJobId)?.state);
}

// ══════════════════════════════════════════════════════════════════════════
// ⑥ 面板侧协议（panel_job_server.js）：只给面板 + 转发 + 超时 + 只认 agent 推状态
// ══════════════════════════════════════════════════════════════════════════
{
    /** 假 socket：记下注册的 handler，`emit` 会**派发给自己注册的 handler**（等同真 socket 的方向） */
    const makeSocket = (role) => {
        const handlers = new Map();
        const emitted = [];
        return {
            socket: {
                role,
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
    const agentSock = makeSocket('agent');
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
        check('⑥ jobWireFrame 丢掉非白名单字段，但没有 id 的帧不收',
            jobWireFrame({ state: 'x' }) === null && !('evil' in jobWireFrame(frame)));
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
