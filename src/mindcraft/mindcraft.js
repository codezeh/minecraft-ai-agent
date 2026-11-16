import { createMindServer, registerAgent, numStateListeners, getHandshakeToken, issueAgentToken, revokeAgentTokenByName } from './mindserver.js';
import { AgentProcess } from '../process/agent_process.js';
import { getServer } from './mcserver.js';
// ★ P3 双形态（2026-11-16）：启动时**决定一次**部署形态并注册 service 实现。
//   本文件是"谁组装谁传入"的组装点（R10 环拆解后 mindserver 只认注入），
//   所以形态装配也放这里 —— 而不是放 mindserver（那是协议适配层，不该知道装配）。
//   `assembleAtStartup()` 是可用性版装配：读不到/写错 config/network.json ⇒ 回落 local + 一行警告，
//   **绝不阻断面板启动**；启动日志会打印「当前形态：local/remote」。
import { assembleAtStartup } from '../logic/assemble.js';
import open from 'open';

let mindserver;
let connected = false;
let agent_processes = {};
let agent_count = 0;
let mindserver_port = 8080;

/**
 * ★★★ R11 CORE-03（2026-11-15）：`createAgent` 的**同步占位锁**。
 *
 * 缺陷原貌（r11 校准行号 `mindcraft.js:63-110`）：
 * 「同名进程还在跑」的检查（`:63`）读的是 `agent_processes[name]`，而这个值要到
 * `:110`（`spawn` 之后）才写进去。两者之间隔着**两个 await**（`getServer()`、
 * 以及 `AgentProcess` 的构造/启动路径）—— 于是两条并发的 `create-agent` 都能穿过检查，
 * 各自 spawn 一个进程：得到**两个同名 bot + 一个控制面管不到的孤儿**。
 * `AgentProcess.start()` 里那道闸（`agent_process.js:132-135`）也救不了：
 * 它判的是**实例**自己的状态，两个不同实例各判各的。
 *
 * 修法（core.md §3 的建议）：**先进函数就同步占坑**，`finally` 释放。
 * 判据必须与 await 无关 —— 一个 `Set` 的 `add` 是同步的，所以在任何 await 之前
 * 第二条同名创建就会被挡下。
 *
 * 为什么**不复用** `agent_processes` 当锁：那张表是"已存在的进程"的所有权表
 * （`destroyAgent` 要在确认退出后才删它、`getAgentProcess` 要把它交给控制面），
 * 语义是"有进程"而不是"正在创建"。混用会出现两种错：
 *   · 创建失败/抛错时一行半成品占住表 ⇒ 面板认为这个 bot 存在，实际没有进程；
 *   · 反过来，占位期间被 `destroyAgent` 当成"真进程"去 stopAndWait ⇒ 卡 5 秒以上。
 * 所以两张表分开，占位表只在本文件里活着（不进 `__test` 之外的任何出口）。
 */
const pending_creates = new Set();

/**
 * 起整套控制面（mindserver + agent 进程表的所有者）。
 *
 * 注意它**不是** async 的：这里没有异步步骤（createMindServer 是同步建好 http/socket/任务板，
 * UI 的自动打开是 setTimeout 里的 fire-and-forget）。原来的 `async` 只是把返回值包了一层
 * Promise —— 两个调用点（main.js / init-mindcraft.js）都没 await 它，所以去掉 async 无行为差异。
 */
export function init(host_public=false, port=8080, auto_open_ui=true) {
    if (connected) {
        console.error('Already initiliazed!');
        return;
    }
    // ★ P3：先把 service 实现按部署形态装配好（一次，运行中不变），再起控制面。
    //   顺序有意：面板/agent 一旦开始接请求就可能调 service，装配必须先完成。
    //   这条调用**不抛**（配置缺失/非法一律回落 local + 警告），所以它不会挡住下面的启动。
    assembleAtStartup();
    // ★★ R10 环拆解（第 5 条既有环）：把**本文件的 agent 控制面**注入给 mindserver。
    //   原来 mindserver 直接反向 import 本文件（为了调 createAgent/stopAgent/...），
    //   两边互指成环。现在依赖只有一个方向：mindcraft → mindserver。
    //   注意这里传的是函数引用（live binding 的模块作用域函数），不是快照，
    //   所以本文件后续的行为变化对控制面自动生效。
    mindserver = createMindServer(host_public, port, {
        createAgent,
        destroyAgent,
        startAgent,
        stopAgent,
        shutdownAndWait,
        getAgentProcess,
    });
    mindserver_port = port;
    connected = true;
    if (auto_open_ui) {
        setTimeout(() => {
            // check if browser listener is already open
            if (numStateListeners() === 0) {
                // 第1条 ①：带 token 打开，否则控制台自己会被握手门挡住
                const token = getHandshakeToken();
                open('http://localhost:' + port + (token ? `/?token=${encodeURIComponent(token)}` : ''));
            }
        }, 3000);
    }
}

export async function createAgent(settings) {
    if (!settings.profile.name) {
        console.error('Agent name is required in profile');
        return {
            success: false,
            error: 'Agent name is required in profile'
        };
    }
    const requested_name = settings.profile.name;

    // ★★★ R11 CORE-03：**同步占坑**（在任何 await 之前）。
    //   判据只有一条：同名创建是否正在进行中。`Set.add` 是同步的 ⇒ 并发调用里
    //   第二条一定看到第一条的坑，不管中间有几个 await、await 多久。
    if (pending_creates.has(requested_name)) {
        console.error(`[create] ${requested_name} 正在创建中（已有一次创建在进行），拒绝重复创建（会双开）`);
        return {
            success: false,
            error: `agent "${requested_name}" 正在创建中；请等这一次创建有结果（成功或失败）后再重试`
        };
    }
    // ★ R4 S1#3：同名 agent 的**旧进程还活着**时不许再创建一个。
    //   原来这里只看 agent_connections（面板侧的表），而 destroyAgent 未确认退出时会留下
    //   agent_processes 条目 —— 于是"删了再建"能造出两个同名进程（双开）。
    //   现在把"进程表里还有人"当成硬拒绝，并说清该做什么。
    if (agent_processes[requested_name]?.running && agent_processes[requested_name]?.process) {
        console.error(`[create] ${requested_name} 的进程仍在运行，拒绝重复创建（会双开）`);
        return {
            success: false,
            error: `agent "${requested_name}" 的进程仍在运行；请先 destroy-agent 并确认它已退出`
        };
    }

    // ── 占坑（同步，无 await）──
    pending_creates.add(requested_name);
    // ★ 注意：`agent_name` 在后面会被覆盖成 name 副本，但 finally 里必须用**占坑时**的键释放；
    //   万一上面的 JSON 深拷贝抛错，agent_name 甚至还没赋值 ⇒ 只用 requested_name 释放。
    let agent_name = requested_name;
    try {
        settings = JSON.parse(JSON.stringify(settings));
        agent_name = settings.profile.name;
        const agentIndex = agent_count++;
        const viewer_port = 3000 + agentIndex;
        registerAgent(settings, viewer_port);
        let load_memory = settings.load_memory || false;
        let init_message = settings.init_message || null;

        try {
            try {
                const server = await getServer(settings.host, settings.port, settings.minecraft_version);
                settings.host = server.host;
                settings.port = server.port;
                settings.minecraft_version = server.version;
            } catch (error) {
                // ★★★ R11 CORE-12（2026-11-15）：**必须区分两种失败**，不能一律"继续连"。
                //
                //   缺陷原貌：这里 catch 一切，只在 auto 时把版本置 null，然后
                //   `Attempting to connect anyway...` 一路连下去。于是 getServer 里真实的
                //   `TypeError: ...reading 'startsWith'`（MOTD 没有数字版本号）被伪装成
                //   "连接警告"，bot 以 `minecraft_version = null` 去猜协议版本，
                //   失败点被推到 mineflayer 更晦涩的地方（或连上错误版本）。
                //
                //   现在的口径（`getServer` 用 `error.code` 给出机器可读原因）：
                //     · 用户**显式**写了 minecraft_version（不是 auto）⇒ 用户的版本号就是答案，
                //       探测失败只降级成警告，继续连（离线服/代理层探不到版本很常见）；
                //     · `auto`（或没写）且探测失败 ⇒ **必须拒绝**：协议版本猜不出来，
                //       "继续连"只会把错误推后，且让用户以为"只是网络问题"。
                const explicitVersion = !!settings.minecraft_version
                    && settings.minecraft_version !== 'auto';
                console.warn(`[create] 探测服务器失败（${error?.code ?? 'no-code'}）：${error?.message ?? error}`);
                if (explicitVersion) {
                    console.warn(`[create] settings.minecraft_version=${settings.minecraft_version} 是显式指定 ⇒ `
                        + '按该版本继续尝试连接（探测失败不致命）');
                } else {
                    // 走外层 catch 的统一收场（destroyAgent + 返回可读错误），别在这里自己 return：
                    // 那样会漏掉"确认子进程退出"的清理口径。
                    throw Object.assign(
                        new Error(`无法探测服务器（${settings.host}:${settings.port}）的协议版本：`
                            + `${error?.message ?? error}。请在 settings 里显式写 minecraft_version`
                            + '（不要用 auto），或确认服务器已在运行。'),
                        { code: 'VERSION_PROBE_REQUIRED', cause: error },
                    );
                }
            }

            // ★ ADR 阶段 1（2026-11-11）：每只 bot 一条**独立凭据**，随 spawn 的 env 传下去。
            //   原来所有子进程共用一条 agentToken ⇒ 持它的进程能 login-agent 抢任意名字。
            //   发不出来（名字非法等）就退回共享凭据并在日志里点名，不让 bot 起不来。
            const agentToken = issueAgentToken(agent_name);
            if (!agentToken) {
                console.warn(`[agent:${agent_name}] 未能签发独立凭据，退回共享 agent 凭据（该进程仍可抢名字，见 ADR 阶段 1 残留）`);
            }
            const agentProcess = new AgentProcess(agent_name, mindserver_port, { agentToken });
            // ★ 第19条：让 AgentProcess 在"该摘掉自己"时（退出码>1 / 连续起不来）
            //   **只摘掉这个 agent**，而不是 process.exit 掉整个 mindserver。
            //   用注入而不是让 agent_process.js 反向 import 本文件：那会形成
            //   mindcraft → agent_process → mindcraft 的循环依赖。
            //   ★ R4 S1#4：destroyAgent 现在是异步的（要等子进程确认退出）⇒ 注入的函数
            //   必须自己接住拒绝，不能让一个未处理的 Promise 把控制面带走。
            agentProcess.unregister = () => {
                destroyAgent(agent_name).catch((e) => console.error(`[agent:${agent_name}] 摘除失败：`, e));
            };
            agentProcess.start(load_memory, init_message, agentIndex);
            agent_processes[settings.profile.name] = agentProcess;
        } catch (error) {
            console.error(`Error creating agent ${agent_name}:`, error);
            await destroyAgent(agent_name);   // ★ R4 S1#4：等它确认退出，别留下半个进程
            return {
                success: false,
                error: error.message
            };
        }
        return {
            success: true,
            error: null
        };
    } finally {
        // ★ R11 CORE-03：**一定要释放**（含成功、失败、以及上面 JSON 深拷贝抛错这三条路）。
        //   漏掉这一次释放 = 这个名字**永久**建不出来（每次都被自己的占位拦住），
        //   而日志里只有一句"正在创建中"，排查成本极高。
        pending_creates.delete(requested_name);
    }
}

export function getAgentProcess(agentName) {
    return agent_processes[agentName];
}

export function startAgent(agentName) {
    const ap = agent_processes[agentName];
    if (!ap) {
        console.error(`Cannot start agent ${agentName}; not found`);
        return { started: false, exited: true, reason: 'not-found' };
    }
    // ★ R4 S1#3：forceRestart 现在是**异步**的（先等旧子进程确认退出，再拉起新进程）。
    //   原来这里是同步调用、结果被丢掉 ⇒ 面板连点时两个 spawn 并发 = 同一个 bot 双开。
    //   返回 Promise 让 mindserver 能等到结果并如实告诉面板「这次没起来 / 正在重启中」。
    if (typeof ap.forceRestart === 'function') return ap.forceRestart();
    // 兜底：老对象没有 forceRestart（不该发生，但别因此把启动变成静默失败）
    const started = typeof ap.start === 'function' ? ap.start(true, 'Agent process restarted.', ap.count_id) : false;
    return { started: started !== false, exited: true, reason: 'no-forceRestart' };
}

export function stopAgent(agentName) {
    const ap = agent_processes[agentName];
    if (!ap) {
        console.error(`Cannot stop agent ${agentName}; not found`);
        return { exited: true, sent: false, reason: 'not-found' };
    }
    return ap.stop();
}

/**
 * ★★★ R4 S1#4：删掉一个 agent —— **未确认退出就不删表**。
 *
 * 缺陷原貌（`mindcraft.js:103-108`）：`stop()`（fire-and-forget，只发 SIGINT）+ 立刻
 * `delete agent_processes[agentName]`。于是：
 *   · 忽略 SIGINT 的子进程仍在跑（孤儿），**继续持有 board 连接、继续领单 + 续租**；
 *   · 而控制面这边已经把句柄删了 ⇒ 再也管不到它（面板看不到、`!stop` 到不了、重启也拉不回）。
 * 面板上表现为"这个 bot 明明删掉了却还在干活"，任务板上一张单被一个不存在的人长期占着。
 *
 * 现在：`stopAndWait()`（SIGINT → 等 graceMs → SIGKILL → 再等）确认退出之后才删表；
 * 没确认退出就**保留注册表条目**并返回 `{ok:false}` —— 让调用方如实告诉用户
 * （"还在跑，请查进程表"），而不是把问题变成不可见的孤儿。
 *
 * @returns {Promise<{ok:boolean, removed:boolean, exited:boolean, escalated?:boolean, reason:string}>}
 */
export async function destroyAgent(agentName) {
    const ap = agent_processes[agentName];
    if (!ap) {
        // 没有进程条目也照样撤凭据（幂等）：这只 bot 已经不在了，旧 token 不该还能过握手门。
        const cred0 = revokeAgentTokenByName(agentName);
        return { ok: true, removed: false, exited: true, reason: 'not-found', credential: cred0 };
    }

    let r;
    if (typeof ap.stopAndWait === 'function') {
        r = await ap.stopAndWait({ graceMs: 5000, killGraceMs: 3000 });
    } else {
        // 兜底：老对象只有 stop()（不该发生）。它不能证明"退了"，所以按未确认处理。
        ap.stop?.();
        r = { exited: false, escalated: false, reason: 'no-stopAndWait' };
    }

    if (!r.exited) {
        console.error(`[destroy] ${agentName} 未确认退出（${r.reason}）—— **保留注册表条目**：` +
            `否则它会变成再也管不到的孤儿（继续领单/续租），面板也看不到它。`);
        return { ok: false, removed: false, exited: false, escalated: !!r.escalated, reason: r.reason };
    }
    delete agent_processes[agentName];
    // ★ P2-5：**确认退出之后**才撤凭据 + 断开仍持旧 token 的连接。撤早了会让还在跑（未确认退出）的
    //   进程失联；撤晚了（原来根本不撤）旧 token 在 mindserver 存活期间一直有效，同名重建也复用不到名字。
    const cred = revokeAgentTokenByName(agentName);
    return { ok: true, removed: true, exited: true, escalated: !!r.escalated, reason: r.reason, credential: cred };
}

/**
 * ★ F-EXEC-102（2026-11-06）：关停必须**等子进程真的退出**，不能发完信号就 `process.exit`。
 *
 * 原来的实现是 `stop()` 循环 + `setTimeout(2000) → process.exit(0)`：
 * 2 秒内没退干净的 agent 会变成**孤儿** —— 它仍持有 `board_client`，继续领单 + 续租，
 * 面板看着"正常在干活"、`!stop` 到不了它、任务板第 4/6 条的防护在孤儿场景全部失效。
 *
 * 现在：逐个 `stopAndWait()`（SIGINT → 等 graceMs → SIGKILL → 再等），**全部有结果之后**才 exit。
 * 返回值便于断言/日志：每个 agent 一条 {name, exited, escalated, reason}。
 * 注意：这就是"崩溃退出"之外的"正常关停"路径；父进程被硬杀（SIGKILL/断电）那条由
 * agent 子进程自己的**孤儿自杀**兜底（见 src/process/proc_lifecycle.js 的 makeParentWatcher）。
 */
export async function shutdownAndWait({ graceMs = 5000, killGraceMs = 3000, exitAfter = true } = {}) {
    console.log('Shutting down');
    const names = Object.keys(agent_processes);
    const results = await Promise.all(names.map(async (name) => {
        const ap = agent_processes[name];
        try {
            if (typeof ap.stopAndWait === 'function') {
                const r = await ap.stopAndWait({ graceMs, killGraceMs });
                return { name, ...r };
            }
            // 兜底：老对象只有 stop()（不该发生，但别因此卡住关停）
            ap.stop?.();
            return { name, exited: false, escalated: false, reason: 'no-stopAndWait' };
        } catch (e) {
            return { name, exited: false, escalated: false, reason: 'throw:' + (e?.message ?? e) };
        }
    }));

    const bad = results.filter(r => !r.exited);
    for (const r of results) {
        const tag = r.exited ? (r.escalated ? '强杀后退了' : '自己退了') : '未确认退出';
        console.log(`[shutdown] ${r.name}: ${tag}（${r.reason}）`);
    }
    if (bad.length) {
        console.error(`[shutdown] ${bad.length} 个 agent 未确认退出：${bad.map(b => b.name).join(', ')}` +
            ` —— 它们可能成为孤儿（继续领单/续租），请检查进程表`);
    }

    if (exitAfter) {
        console.log('Exiting MindServer');
        process.exit(0);
    }
    return results;
}

export function shutdown() {
    // 兼容旧调用点：语义不变（发信号并最终退出），但改成"等确认"的实现
    return shutdownAndWait();
}

/**
 * ★ 仅测试用：`agent_processes` 是模块私有表，离线用例要能注入"假 AgentProcess"
 * 才验得了 `destroyAgent` 的「未确认退出不删表」与 `startAgent` 的双开闸。
 *
 * 生产代码不得使用（表的所有权只属于本模块的 createAgent/destroyAgent）。
 * 单独命名成 __test 而不是散落的 setter，是为了 grep 就能查清"谁在动这张表"。
 */
export const __test = {
    names: () => Object.keys(agent_processes),
    get: (agentName) => agent_processes[agentName],
    set: (agentName, ap) => { agent_processes[agentName] = ap; },
    remove: (agentName) => { delete agent_processes[agentName]; },
    /**
     * ★ R11 CORE-03：占位集合的只读快照（离线竞态用例要断言"占完坑就放"）。
     * 同样只给用例用 —— 生产代码不许读写它（所有权只属于 createAgent 的 try/finally）。
     */
    pending: () => [...pending_creates],
};
