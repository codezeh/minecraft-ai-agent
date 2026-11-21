/**
 * 面板作业（panel job）——**有副作用的快捷指令**的真实状态机（接单 → 执行 → 结果）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么要有这个文件（缺陷原貌）
 *   面板发一条「!collectBlocks(木头,4)」给她，服务端只 `emit` 给 agent 通道就回
 *   `{ok:true}`（`mindcraft/mindserver.js` 的 deliverSendMessage），面板于是显示"已发送"；
 *   而真正执行的那条链（`respondFunc` → 命令 → 动作）里的**失败只进 console**：
 *     · `mindserver_proxy._onSendMessage` 的 `catch` 与 `.catch()` 只 `console.error` 记栈；
 *     · 命令层的 `NO_TARGET` / `NO_PATH` 只是模型看得见的一行字。
 *   结果：玩家点了"砍木头"，面板永远停在"已发送"；砍没砍到、为什么没砍到，看不见。
 *
 * 本文件只做**一件事**：把「一次有副作用的指令」变成一个可追踪的作业，
 * 让状态、进度、失败原因、取消与重试都落在一个地方（可被 `job:list` 枚举、可被单测驱动）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 状态机（**只有这五态**；新语义请放进 reason/detail，别再加第六态）
 *
 *        accept()             start()             succeed()
 *   (无) ─────────► accepted ─────────► running ──────────────► succeeded
 *                      │                  │ ▲
 *                      │                  │ └─ markExecuted()：动作**真的开始**了
 *                      │                  │    （succeed() 的前置条件，不改状态）
 *                      ├─ cancel() ───────┼─ fail(reason) ─────► failed   （reason 必须可读）
 *                      │                  └─ cancel(reason) ───► cancelled
 *                      └──────────── 终态不可变（job_terminal）
 *
 *   · accepted  ——「已接单」：服务端已把指令投给 bot 通道，还没开始跑。
 *   · running   ——「执行中」：可带 `progress: {done,total,label}`（如「已采集 2/4（木头）」）。
 *   · succeeded ——「成功」：**只有真的执行过**才可能到达（`executed === true` 是 `succeed()` 的
 *                  前置条件，`markExecuted()` 由动作层在动作真正启动时调用）。含义是
 *                  「命令层给出了结构化结果 `ok:true`」或「动作正常返回、由命令层确认完成」。
 *                  ⚠️ **不存在"回复已返回就算成功"**：那个以回复结算的 `reply` 取值在 t9 被
 *                  删除（`settledBy` 只剩下面那几个），它正是"指令收到但从未执行、
 *                  作业却显示成功"的来源。
 *   · failed    ——「失败」：**必须带 `reason`**（可读中文，如 `NO_PATH: 附近没有可安全到达的树`）。
 *   · cancelled ——「已取消」：面板 `job:stop` / 玩家 `!stop` / 被新指令打断。
 *
 * `settledBy`（谁把它推入终态的，面板据此区分"真做完"与"只回了一句话"）：
 *   `action`（命令/动作层给的结构化结果，生产路径的正常值）/ `cancel` / `error` /
 *   `unexecuted`（回合结束但没执行过）/ `action-missing`（执行过、动作已不在、没人报结果）/
 *   `not-executed`（内部护栏：有人想把没执行过的作业记成功，被 `succeed()` 挡下并如实判失败）。
 *   `command` 只是 `succeed()/fail()` 的默认参数，生产调用点都显式传值。
 *
 * 终态不可变：再迁移一律 `{ok:false, reason:'job_terminal'}`。重试**不是**把终态改回
 * running，而是 `retry()` 开一张新作业（`attempt+1` + 保留 `previousFailure`）。
 * 这条是刻意的：把终态改成 running 会让"上次为什么失败"永久丢失，
 * 而失败原因恰恰是重试之后最需要看的东西。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 边界（写清楚，防止被顺手扩大）
 *   ① **只有有副作用的快捷指令**进状态机（判据在 `panel_job_protocol.js`）。普通聊天与
 *      查询类指令（`!stats` / `!inventory` / `!map` …）**保持原样**，不产生作业。
 *   ② 本文件不 import socket、不 import mineflayer、不写盘 —— 所以状态机可以被离线用例
 *      直接驱动。接线在 `mindserver_proxy.js`（agent 侧）与 `panel_job_server.js`（面板侧）。
 *   ③ 不去重、不排队：同一只 bot 的动作本来就是串行的（`actions.runAction` 会打断上一条），
 *      "打断"表现为上一条 interrupted → cancelled。
 * ═══════════════════════════════════════════════════════════════════════════
 */
import {
    JOB_STATE, TERMINAL_STATES, JOB_ID_RE, MAX_JOBS, newJobId,
} from './panel_job_protocol.js';

// 判据/状态名只在 `panel_job_protocol.js` 定义一次；这里原样转出去，agent 侧只 import 这一个模块。
export {
    JOB_STATE, TERMINAL_STATES, JOB_ID_RE, MAX_JOBS, newJobId,
    SIDE_EFFECT_COMMANDS, NOT_SIDE_EFFECT_COMMANDS, classifyPanelMessage,
} from './panel_job_protocol.js';

const TERMINAL = new Set(TERMINAL_STATES);

/** message / detail 的截断长度（它们会进 ack 与广播帧，不设限会被一条长指令撑爆）。 */
const MESSAGE_MAX = 200;
const DETAIL_MAX = 300;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const text = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);

/**
 * 把异常/原因归一成**一句可读的话**。
 *
 * 失败必须可读（需求 2）：宁可写「执行失败（没有给出原因）」这种明确的话，也不要留
 * `undefined` 让面板显示空白 —— 空白会被读成"还在跑"。
 * @param {any} error
 */
export function reasonOfError(error) {
    const raw = error == null ? ''
        : (typeof error === 'string' ? error : (error?.message ?? String(error)));
    const one = String(raw).split('\n')[0].trim();
    return (one || '执行失败（没有给出原因）').slice(0, DETAIL_MAX);
}

/**
 * 命令层结构化结果 → 作业终态（**纯函数**：单测直接钉住映射，不依赖真机）。
 *
 * 输入就是 `commands/actions.js` 的 `runAsAction` 手里那两样东西：
 *   · `result`     —— `contract.js` 的 ActionResult（`{ok, code, message, data}`）或其它值；
 *   · `codeReturn` —— `actions.runAction` 的返回值（`{interrupted, timedout, ...}`）。
 *
 * 判据顺序（**不能换**）：
 *   ① `timedout`    ⇒ failed（超时是最强的事实：动作根本没做完）
 *   ② `interrupted` ⇒ cancelled（被打断 ≠ 失败：是玩家换了主意/按了停）
 *   ③ `result.ok === true`  ⇒ succeeded（顺手把 count/want 记成进度与 detail）
 *   ④ `result.ok === false` ⇒ failed，原因用 `code: message`
 *   ⑤ 其它（没有结构化结果）⇒ null —— 交给 `mindserver_proxy` 的 resolve/reject 兜底，
 *      不在这里假装知道结果
 *
 * @param {{result?:any, codeReturn?:any, label?:string}} [input]
 * @returns {{state:string, reason?:string, detail?:string, progress?:object}|null}
 */
export function outcomeOfActionResult({ result, codeReturn, label = 'action' } = {}) {
    if (codeReturn?.timedout) {
        return {
            state: JOB_STATE.FAILED,
            reason: `${label} 超时：到时限还没做完（不是"没找到目标"，是"没做完"）`,
        };
    }
    if (codeReturn?.interrupted) {
        return { state: JOB_STATE.CANCELLED, reason: `${label} 被停止/被打断` };
    }
    if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        const data = (result.data && typeof result.data === 'object') ? result.data : {};
        const hasCount = Number.isFinite(data.count);
        const hasWant = Number.isFinite(data.want);
        const progress = (hasCount || hasWant)
            ? { done: hasCount ? data.count : null, total: hasWant ? data.want : null, label }
            : null;
        if (result.ok) {
            const bits = [];
            if (hasCount) bits.push(`完成 ${data.count}${hasWant ? `/${data.want}` : ''}`);
            if (Array.isArray(data.failed) && data.failed.length) bits.push(`失败 ${data.failed.length} 处`);
            return {
                state: JOB_STATE.SUCCEEDED,
                detail: text(bits.length ? bits.join('，') : `${label} 完成`, DETAIL_MAX),
                ...(progress ? { progress } : {}),
            };
        }
        const code = typeof result.code === 'string' && result.code ? result.code : 'INTERNAL';
        return {
            state: JOB_STATE.FAILED,
            reason: text(`${code}${result.message ? `: ${result.message}` : ''}`, DETAIL_MAX)
                || `${label} 失败（没有给出原因）`,
            ...(progress ? { progress } : {}),
        };
    }
    return null;
}

/**
 * 建一个作业登记处。
 *
 * 一个进程一个（agent 子进程里就一份，见文件底的 `panelJobs`）。做成工厂而不是纯模块级
 * 常量：离线用例要能拿一个**干净的**登记处，并注入 `now` / `idFactory` 让"尝试次数 /
 * 时间戳 / id"可断言。
 *
 * @param {{cap?:number, now?:()=>number, idFactory?:(now:number)=>string, onChange?:(view:any)=>void}} [opts]
 */
export function createJobRegistry(opts = {}) {
    const cap = clamp(Number(opts.cap) || MAX_JOBS, 1, 5000);
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const idFactory = typeof opts.idFactory === 'function' ? opts.idFactory : newJobId;
    /** @type {Map<string, any>} */
    const jobs = new Map();
    let onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

    const emit = (job, why) => {
        if (!onChange || !job) return;
        try { onChange(snapshot(job, why)); } catch { /* 推送失败不影响状态机（丢一帧好过写坏状态） */ }
    };

    /** 淘汰：超上限时先丢**最旧的终态**；全是活的就丢最旧的一条。 */
    const evict = () => {
        if (jobs.size <= cap) return;
        for (const [id, job] of jobs) {
            if (TERMINAL.has(job.state)) { jobs.delete(id); break; }
        }
        while (jobs.size > cap) {
            const first = jobs.keys().next();
            if (first.done) break;
            jobs.delete(first.value);
        }
    };

    const reject = (reason) => ({ ok: false, reason, job: null });

    /** 所有迁移的唯一入口（终态不可变、非法前置状态一律拒）。 */
    const transition = (id, next, patch = {}) => {
        const job = typeof id === 'string' ? jobs.get(id) : null;
        if (!job) return reject('unknown_job');
        if (TERMINAL.has(job.state)) return { ok: false, reason: 'job_terminal', job: snapshot(job) };
        if (next === JOB_STATE.RUNNING && job.state !== JOB_STATE.ACCEPTED) {
            return { ok: false, reason: 'bad_transition', job: snapshot(job) };
        }
        job.state = next;
        job.updatedAt = now();
        for (const [k, v] of Object.entries(patch)) {
            if (v !== undefined) job[k] = v;
        }
        if (next === JOB_STATE.RUNNING && job.startedAt == null) job.startedAt = job.updatedAt;
        if (TERMINAL.has(next) && job.endedAt == null) job.endedAt = job.updatedAt;
        evict();
        emit(job, next);
        return { ok: true, job: snapshot(job) };
    };

    /**
     * 接单：建一条 `accepted` 作业。
     *
     * `id` 由**服务端**生成（ack 要带回面板），agent 侧"认领"这个 id；没给 id
     * （老服务端 / 本地直调）就自己生成一个。同一 id 重复接单**幂等**（返回已有那条），
     * 避免重发消息把状态重置成 accepted。
     */
    const accept = ({ id, agent, message, command } = {}) => {
        const wanted = typeof id === 'string' && JOB_ID_RE.test(id) ? id : idFactory(now());
        const existed = jobs.get(wanted);
        if (existed) return { ok: true, duplicate: true, job: snapshot(existed) };
        const t = now();
        const job = {
            id: wanted,
            agent: text(agent, 64) || null,
            command: text(command, 64) || null,
            message: text(message, MESSAGE_MAX),
            state: JOB_STATE.ACCEPTED,
            attempt: 1,
            retryOf: null,
            previousFailure: null,
            progress: null,
            reason: null,
            detail: null,
            settledBy: null,
            // ★ t9：「这条指令到底有没有真的开始执行」——由**动作层**（actions.js 的
            //   runAsAction / !newAction / !do …）打上。`succeeded` 的前置条件就是它，
            //   所以「面板收到了、但模型没调命令 / 命令被权限拒」永远不会被冒充成成功。
            executed: false,
            executedAt: null,
            createdAt: t,
            updatedAt: t,
            startedAt: null,
            endedAt: null,
        };
        jobs.set(job.id, job);
        evict();
        emit(job, JOB_STATE.ACCEPTED);
        return { ok: true, job: snapshot(job) };
    };

    /** 开始执行（accepted → running）。 */
    const start = (id) => transition(id, JOB_STATE.RUNNING);

    /**
     * 进度（只允许在 accepted / running 上报）。`done`/`total` 都允许 null
     * （只知道"完成 3 个"、不知道要几个）。**夹紧**：done 不许超过 total。
     */
    const progress = (id, { done = null, total = null, label = null } = {}) => {
        const job = typeof id === 'string' ? jobs.get(id) : null;
        if (!job) return reject('unknown_job');
        if (TERMINAL.has(job.state)) return { ok: false, reason: 'job_terminal', job: snapshot(job) };
        const d = Number.isFinite(done) ? Math.max(0, done) : null;
        const t = Number.isFinite(total) && total > 0 ? total : null;
        job.progress = {
            done: (d != null && t != null) ? Math.min(d, t) : d,
            total: t,
            label: text(label, 64) || job.progress?.label || null,
        };
        job.updatedAt = now();
        emit(job, 'progress');
        return { ok: true, job: snapshot(job) };
    };

    /**
     * ★ t9：**这条指令真的开始执行了**（动作层在动作真正启动的那一刻调用）。
     *
     * 为什么必须有这一步：`succeeded` 的语义是"她真的做完了"，而面板消息的"发出去了"
     * 与"执行了"是两件事。上一版用"回复已返回"兜底结算成功，于是真机 e2e 里
     * **两条采集指令收到但从未执行**，作业照样 accepted→running→succeeded。
     * 现在：`succeed()` 只认这个标记（见下面的前置条件），而标记只有动作层能打。
     *
     * 不改状态、不改时间线语义（仍是 running），只把"执行过"这个事实钉住。
     * 对终态作业调用是**空操作**（迟到的标记不能复活一条已结束的作业）。
     *
     * @param {string} id
     * @param {{label?:string}} [extra]
     * @returns {{ok:boolean, reason?:string, job:object|null}}
     */
    const markExecuted = (id, extra = {}) => {
        const job = typeof id === 'string' ? jobs.get(id) : null;
        if (!job) return reject('unknown_job');
        if (TERMINAL.has(job.state)) return { ok: false, reason: 'job_terminal', job: snapshot(job) };
        if (job.executed) return { ok: true, job: snapshot(job), already: true };
        job.executed = true;
        job.executedAt = now();
        if (extra?.label) job.executedLabel = text(extra.label, 64);
        job.updatedAt = job.executedAt;
        emit(job, 'executed');
        return { ok: true, job: snapshot(job) };
    };

    /**
     * 成功：**只有执行过**才允许（t9 的硬约束）。
     *
     * 这条前置条件放在状态机里、而不是放在调用方：`succeed()` 是"成功"的唯一入口，
     * 只要它自己守着，"用回复结算成功"（t9 已删除的那个 `reply` 取值）那类写法就再也
     * 写不回来（真机 e2e 第 10 跑就是这么假的）。
     */
    const succeed = (id, { detail = null, settledBy = 'command' } = {}) => {
        const job = typeof id === 'string' ? jobs.get(id) : null;
        if (!job) return reject('unknown_job');
        if (TERMINAL.has(job.state)) return { ok: false, reason: 'job_terminal', job: snapshot(job) };
        if (job.executed !== true) {
            // 没执行过却要报成功 ⇒ 拒绝，并**如实**把它记成失败（否则作业会永远挂在 running）
            return fail(id, '这条指令没有真正执行（未进入任何动作），不能记为成功', { settledBy: 'not-executed' });
        }
        return transition(id, JOB_STATE.SUCCEEDED, {
            detail: text(detail, DETAIL_MAX) || '完成',
            settledBy,
        });
    };

    /** 失败：**必须**留下可读原因（空串会被归一成一句明确的话，不留空白）。 */
    const fail = (id, reason, { settledBy = 'command' } = {}) => transition(id, JOB_STATE.FAILED, {
        reason: reasonOfError(reason),
        settledBy,
    });

    const cancel = (id, reason = '已取消') => transition(id, JOB_STATE.CANCELLED, {
        reason: text(reason, DETAIL_MAX) || '已取消',
        settledBy: 'cancel',
    });

    /**
     * 重试：**开一张新作业**（新 id、`attempt+1`、保留上一次的失败原因），由调用方重跑同一条指令。
     *
     * 只允许对**终态**作业重试（还在跑的先 `cancel` —— 否则同一件事会并发两份）。
     *
     * @param {string} id 旧作业 id
     * @param {{id?:string}} [extra]
     */
    const retry = (id, extra = {}) => {
        const old = typeof id === 'string' ? jobs.get(id) : null;
        if (!old) return reject('unknown_job');
        if (!TERMINAL.has(old.state)) return { ok: false, reason: 'job_running', job: snapshot(old) };
        const created = accept({
            id: extra.id,
            agent: old.agent,
            message: old.message,
            command: old.command,
        });
        if (!created.ok) return created;
        const job = jobs.get(created.job.id);
        job.attempt = (Number(old.attempt) || 1) + 1;
        job.retryOf = old.id;
        // ★ 上一次的失败原因必须**跟着新作业走**：重试之后最需要看的就是"上次为什么没成"
        job.previousFailure = old.reason ?? null;
        job.updatedAt = now();
        emit(job, 'retry');
        return { ok: true, job: snapshot(job) };
    };

    const get = (id) => {
        const job = typeof id === 'string' ? jobs.get(id) : null;
        return job ? snapshot(job) : null;
    };

    /** 最近一条**在跑**（accepted/running）的作业。 */
    const latestRunning = (agent = null) => {
        let hit = null;
        for (const job of jobs.values()) {
            if (TERMINAL.has(job.state)) continue;
            if (agent != null && job.agent != null && job.agent !== agent) continue;
            hit = job;
        }
        return hit ? snapshot(hit) : null;
    };

    /** 列出作业（**新的在前**，面板默认看最近的）。 */
    const list = ({ limit = 20, agent = null } = {}) => {
        const n = clamp(Number(limit) || 20, 1, MAX_JOBS);
        const out = [];
        for (const job of jobs.values()) {
            if (agent != null && job.agent != null && job.agent !== agent) continue;
            out.push(snapshot(job));
            if (out.length >= n) break;
        }
        return out.reverse();
    };

    const size = () => jobs.size;

    return {
        accept, start, markExecuted, progress, succeed, fail, cancel, retry, get, latestRunning, list, size,
        setOnChange: (fn) => { onChange = typeof fn === 'function' ? fn : null; },
        states: JOB_STATE,
        cap,
    };
}

/** 作业的对外快照（**只读拷贝**：外部改不动内部状态，广播帧也不会被下游改写）。 */
export function snapshot(job, why = null) {
    if (!job) return null;
    return {
        id: job.id,
        agent: job.agent,
        command: job.command,
        message: job.message,
        state: job.state,
        attempt: job.attempt,
        retryOf: job.retryOf,
        previousFailure: job.previousFailure,
        progress: job.progress ? { ...job.progress } : null,
        reason: job.reason,
        detail: job.detail,
        settledBy: job.settledBy,
        // ★ t9：面板据此区分「真的做过」与「只回了一句话」
        executed: job.executed === true,
        executedAt: job.executedAt ?? null,
        executedLabel: job.executedLabel ?? null,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        ...(why ? { why } : {}),
    };
}

/**
 * 进程内唯一的作业登记处（一个 agent 子进程一份）。
 *
 * 为什么是模块级单例：命令层（`commands/actions.js`）与代理层（`mindserver_proxy.js`）
 * 要写同一批作业 —— 传引用会污染几十个函数签名，而这是**进程级**事实（一只 bot 的作业
 * 只属于它这个子进程）。离线用例用 `createJobRegistry()` 拿干净的。
 */
export const panelJobs = createJobRegistry();

/**
 * ★ t9：动作**真正启动**的那一刻打上"执行过"（由 `runAsAction` 在 runAction 之前调用）。
 *
 * 为什么不在结束时才打：长任务跑着的这几分钟里，作业必须已经是"执行过"的
 * （面板据此把 running 说成"她真的在干"，而不是"消息发出去了还在等"）；
 * 更重要的是结束时的 `succeed()` 拿它当**前置条件**（没执行过 ⇒ 不许成功）。
 *
 * @param {string|null} jobId
 * @param {{label?:string}} [extra]
 * @returns {object|null} 迁移结果（没有作业时 null）
 */
export function markJobExecuted(jobId, extra = {}) {
    if (typeof jobId !== 'string' || !jobId) return null;
    return panelJobs.markExecuted(jobId, extra);
}

/**
 * 命令层回报一次动作结果（`runAsAction` 在算完结果行之后调用）。
 *
 * **必须显式传 jobId**：作业身份是"这条命令**启动时**钉住的"，而不是"报告时最新的一条" ——
 * 否则"新指令打断旧指令"时，旧动作的 INTERRUPTED 会被记到新作业头上
 * （面板会显示"新单被取消"，而它其实正在跑）。
 *
 * ★ t9：本函数是"作业终态"的**唯一**生产者（代理层不再用"回复已返回"结算）。三件事：
 *   ① 先 `markExecuted` —— 走到这里说明动作确实跑过（这就是 `succeed()` 的前置条件）；
 *   ② 结构化结果 → succeeded / failed / cancelled 按 `outcomeOfActionResult` 的判据；
 *   ③ **没有结构化结果但动作正常返回**（`completed:true`）→ succeeded，detail 用结果行。
 *      为什么要这条：不少动作（`!stay` / `!goToCoordinates` 之类）返回 undefined，
 *      旧版这里返回 null ⇒ 作业永远挂在 running。动作**正常返回**本身就是"做完了"的事实。
 *
 * @param {string|null} jobId
 * @param {{label?:string, result?:any, codeReturn?:any, completed?:boolean, detail?:string}} [input]
 * @returns {object|null} 迁移结果（没有作业 / 没有结论时 null）
 */
export function reportCommandOutcome(jobId, input = {}) {
    if (typeof jobId !== 'string' || !jobId) return null;
    const label = text(input.label, 64) || 'action';
    // 动作跑过 = 执行过（先把事实钉住，后面 succeed() 才允许通过）
    panelJobs.markExecuted(jobId, { label });
    const outcome = outcomeOfActionResult(input);
    if (!outcome) {
        // 没有结构化结果：只有"动作正常返回"才算完成；其余（例如被取代但没拿到 codeReturn）不动状态
        if (input.completed !== true) return null;
        const detail = text(input.detail, DETAIL_MAX);
        return panelJobs.succeed(jobId, {
            detail: detail || `${label} 执行完成（没有结构化结果）`,
            settledBy: 'action',
        });
    }
    if (outcome.progress) panelJobs.progress(jobId, outcome.progress);
    if (outcome.state === JOB_STATE.SUCCEEDED) {
        return panelJobs.succeed(jobId, { detail: outcome.detail, settledBy: 'action' });
    }
    if (outcome.state === JOB_STATE.CANCELLED) {
        return panelJobs.cancel(jobId, outcome.reason || `${label} 被打断`);
    }
    return panelJobs.fail(jobId, outcome.reason, { settledBy: 'action' });
}

/**
 * ★ t9/t13：「收到了，但**从未执行**」——这是面板消息最常见的一种假成功来源。
 *
 * 判据来自 `handleMessage` 的返回值 `used_command`（F-AI-205 的口径：被权限拒绝也算没命令）。
 * 代理层在一轮**真的结束之后**才调它（`mindserver_proxy._onTurnSettled`），所以这里既不是
 * 猜测，也不是超时兜底。
 *
 * ★ t13：这条文案的**唯一家**就在本函数。t9 时它先是死代码、而代理层又内联了一份同样的
 * 文案（两份必然漂），现在由 `_onTurnSettled` 直接调用它 —— 谁的判断谁负责：
 *   · 代理层知道"这一轮结束了没有、动作还在不在跑"（那是它对 agent 的观察）；
 *   · 本文件负责"没执行该怎么说、落成哪个 `settledBy`"（这是作业语义）。
 *
 * 为什么是 `settledBy:'unexecuted'` 而不是 `'not-executed'`：两者含义不同 ——
 * `unexecuted` = 回合结束但没执行过（这里，**正常会发生的结局**）；
 * `not-executed` = 有人想把没执行过的作业记成功、被 `succeed()` 挡下（**内部护栏**）。
 * 混成一个值会让面板分不清"她没做"与"状态机拒绝了假成功"。
 *
 * @param {string|null} jobId
 * @param {{usedCommand?:boolean}} [extra] `handleMessage` 的返回值；true = 她调了命令但没进动作
 * @returns {object|null} 迁移结果（没有作业 / 已终态 / 已执行过 ⇒ null，不插手）
 */
export function reportNotExecuted(jobId, extra = {}) {
    if (typeof jobId !== 'string' || !jobId) return null;
    const job = panelJobs.get(jobId);
    if (!job || TERMINAL.has(job.state)) return null;
    if (job.executed === true) return null;      // 执行过：由动作层结算，这里不插手
    const reason = extra?.usedCommand === true
        ? '这条指令没有真正执行：她调用了命令，但命令没有进入任何动作'
        : '这条指令没有执行：面板发出去了，但她没有调用对应命令（可能被权限拒绝，或她只回了一句话）';
    return panelJobs.fail(jobId, reason, { settledBy: 'unexecuted' });
}

/**
 * 采集类进度上报（`flow_collect` 的 `onEvent({type:'progress', count, want})`）。
 *
 * 只认 `type === 'progress'` 的事件，其余一律忽略（返回 false）—— 采集链路会吐
 * 十几类事件，把每种都变成进度只会把面板刷成噪音。
 *
 * @param {string|null} jobId
 * @param {any} event flow_collect 的事件
 * @param {string|null} [label] 目标名（"木头"/"橡木"），显示成「已采集 2/4（木头）」
 * @returns {boolean} 是否真的写了一条进度
 */
export function reportCollectProgress(jobId, event, label = null) {
    if (typeof jobId !== 'string' || !jobId) return false;
    if (!event || event.type !== 'progress') return false;
    const r = panelJobs.progress(jobId, {
        done: Number.isFinite(event.count) ? event.count : null,
        total: Number.isFinite(event.want) ? event.want : null,
        label,
    });
    return r.ok === true;
}
