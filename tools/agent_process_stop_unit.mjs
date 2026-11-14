/**
 * 第八轮 P1-1 回归：**停止失败之后不许再拉起新进程**（同名 bot 双开） —— 离线单测。
 *
 * ── 缺陷原貌 ─────────────────────────────────────────────────────────────
 * `agent_process.js` 的 `stopAndWait()` 结尾**无条件** `this.running = false`，
 * 即使 `stopChildAndWait()` 明明返回 `exited:false`（SIGINT 不理、SIGKILL 也不理）。
 * 于是 `_restartAndStart()` 的判据 `hadChild = !!(this.running && this.process)`
 * 在**第二次**强制重启时变成 false：
 *   ① 第一次 forceRestart：running=true ⇒ 走 stopAndWait ⇒ 强杀失败但顺带把 running 清成 false；
 *   ② 紧接着第二次 forceRestart：running 已是 false ⇒ hadChild=false ⇒ **跳过旧进程检查直接 start()**
 *      ⇒ 旧进程还活着 + 新进程起来了 = 同一个 bot 双开
 *      （两条 board 连接、两份租约、同名互踢、玩家消息一半丢）。
 *
 * 修法：只有 `r.exited === true` 才清存活态；未确认退出就保留 `running` 与 `process` 句柄，
 * 让它们继续挡住 `start()`/`forceRestart()`，并如实返回 `exited:false`。
 *
 * ── 用例怎么造 ───────────────────────────────────────────────────────────
 * 用**忽略退出信号的假子进程**（`kill()` 收到什么都不退，也永远不 emit exit），
 * 这让「强杀后仍活着」这条真实分支可以在毫秒级复现：`stopOpts` 调到 5ms，
 * 走的是与生产**同一段** `proc_lifecycle.stopChildAndWait` 逻辑（不是打桩）。
 *
 * 输出：PASS / FAIL，全过退出码 0。
 */
import { EventEmitter } from 'node:events';
import { AgentProcess } from '../src/process/agent_process.js';

let pass = 0, fail = 0;
const ok = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const bad = (name, actual) => { fail++; console.log(`FAIL ${name} ${JSON.stringify(actual)}`); };

/**
 * 假子进程：**忽略所有退出信号**（kill 返回 true 只代表「信号送达」，不代表死了）。
 * 这正是缺陷现场"杀不掉的老进程"——`killed === true` 但 `exitCode === null`。
 */
function makeStubbornChild(pid) {
    const child = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kills = [];
    child.kill = (sig) => {
        child.kills.push(sig);
        child.killed = true;      // ← 只标记「发过信号」，与真实 child_process 语义一致
        return true;              // ← 信号送达；进程**不退**
    };
    return child;
}

/** 造一个只看进程状态、不真 spawn 的 AgentProcess（spawn 换成收集器）。 */
function makeProc() {
    const p = new AgentProcess('dup_probe', 8099);
    p.stopOpts = { graceMs: 5, killGraceMs: 5 };   // 毫秒级跑完，不白等 8 秒
    p.unregister = () => { };
    const children = [];
    p._spawn = () => {
        const child = makeStubbornChild(424242 + children.length);
        children.push(child);
        return child;
    };
    return { p, children };
}

// ══════════════════════════════════════════════════════════════════════════
// ① 第一次 forceRestart：旧进程杀不掉 ⇒ started:false + exited:false（不假装成功）
// ══════════════════════════════════════════════════════════════════════════
{
    const { p, children } = makeProc();
    p.start();
    const spawnedBefore = children.length;
    const r1 = await p.forceRestart();
    if (r1.started === false && r1.exited === false) {
        ok('★ ① 强杀失败 ⇒ forceRestart 返回 started:false/exited:false（不假装成功）',
            `reason=${r1.reason} escalated=${r1.escalated}`);
    } else {
        bad('① 停止失败却报告成功（或拉了新进程）', r1);
    }
    if (r1.escalated === true && r1.reason === 'still-alive') {
        ok('①-b 确实走了「SIGINT → SIGKILL → 仍无 exit」的完整等待（不是发个信号就返回）',
            `kills=${JSON.stringify(children[0].kills)}`);
    } else {
        bad('①-b 没有走完强杀等待流程', r1);
    }
    if (p.running === true && p.process === children[0]) {
        ok('①-c 未确认退出 ⇒ 存活态与句柄**保留**（这是挡住双开的依据）', 'running=true');
    } else {
        bad('①-c 停止失败却清了存活态（P1-1 的根因）', { running: p.running, sameHead: p.process === children[0] });
    }
    if (children.length === spawnedBefore) {
        ok('①-d 没有拉新进程（spawn 计数不变）', `spawned=${children.length}`);
    } else {
        bad('①-d 停止失败后仍然 spawn 了新进程 = 双开', { spawned: children.length, before: spawnedBefore });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ② ★★ 核心回归：**紧接着第二次** forceRestart 仍然不许 spawn
//    改之前：第一次把 running 清成 false ⇒ 第二次 hadChild=false ⇒ 直接 start()（双开）
// ══════════════════════════════════════════════════════════════════════════
{
    const { p, children } = makeProc();
    p.start();
    await p.forceRestart();                 // 第一次：杀不掉
    const spawnedAfterFirst = children.length;
    const r2 = await p.forceRestart();      // 第二次：旧进程**还活着**
    if (r2.started === false && r2.exited === false) {
        ok('★★ ② 第二次 forceRestart 仍然 started:false/exited:false', `reason=${r2.reason}`);
    } else {
        bad('② 第二次强制重启报告成功', r2);
    }
    if (children.length === spawnedAfterFirst) {
        ok('★★ ②-b spawn 计数不变 —— 旧进程还活着时**绝不允许**启动新进程（双开闸）',
            `spawned=${children.length}`);
    } else {
        bad('②-b 第二次强杀失败后 spawn 了第二个进程 = 同名 bot 双开（P1-1 回归）',
            { spawned: children.length, before: spawnedAfterFirst });
    }
    // 重复 start() 也必须被拒绝（同一条闸的另一半）
    const direct = p.start();
    if (direct === false && children.length === spawnedAfterFirst) {
        ok('②-c 直接 start() 同样被拒绝（重复启动闸没有漏）', 'start()=false');
    } else {
        bad('②-c 直接 start() 绕过了重复启动闸', { direct, spawned: children.length });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ③ 确认退出之后，forceRestart 才 allowed 拉起新进程
// ══════════════════════════════════════════════════════════════════════════
{
    const { p, children } = makeProc();
    p.start();
    await p.forceRestart();                 // 杀不掉（running 仍 true）
    const before = children.length;
    // 旧进程终于真的退出了（真实环境里是它自己 finally 退出，或最后一次 SIGKILL 生效）
    children[0].exitCode = 0;
    children[0].emit('exit', 0, null);      // _onChildExit → running=false
    const r3 = await p.forceRestart();
    if (r3.started === true && r3.exited === true) {
        ok('★ ③ 确认退出之后 forceRestart 才 started:true（不是永久锁死）', `reason=${r3.reason}`);
    } else {
        bad('③ 旧进程已退出却仍拒绝重启（闸关不掉了）', r3);
    }
    if (children.length === before + 1) {
        ok('③-b 这次 spawn 了 1 个新进程（且只有 1 个）', `spawned=${children.length}`);
    } else {
        bad('③-b spawn 计数不对', { spawned: children.length, before });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ④ 'no-child' 语义必须保留（没有子进程 ⇒ 立刻 exited:true，不许被上面的修改搞坏）
// ══════════════════════════════════════════════════════════════════════════
{
    const { p } = makeProc();
    const r = await p.stopAndWait();
    if (r.exited === true && r.reason === 'no-child' && !p.running) {
        ok('④ 没有子进程 ⇒ stopAndWait 立即返回 no-child（running 不被写成 true/false）',
            `reason=${r.reason}`);
    } else {
        bad('④ no-child 分支语义被改坏了', { r, running: p.running });
    }
    // stop() 的同名分支也要保留
    const s = p.stop();
    if (s.exited === true && s.reason === 'no-child') ok('④-b stop() 的 no-child 分支保留', `reason=${s.reason}`);
    else bad('④-b stop() 的 no-child 分支被改坏了', s);
}

// ══════════════════════════════════════════════════════════════════════════
// ⑤ 正常退出（stubborn 假进程换成配合的）⇒ 一次 forceRestart 就成功
//    这一条防止「为了防双开把闸焊死」——正常路径必须照旧好用。
// ══════════════════════════════════════════════════════════════════════════
{
    const p = new AgentProcess('dup_probe_ok', 8098);
    p.stopOpts = { graceMs: 5, killGraceMs: 5 };
    const children = [];
    p._spawn = () => {
        const child = new EventEmitter();
        child.pid = 555000 + children.length;
        child.exitCode = null;
        child.signalCode = null;
        child.killed = false;
        child.kill = (sig) => {
            child.killed = true;
            if (sig === 'SIGINT') setTimeout(() => { child.exitCode = 0; child.emit('exit', 0, null); }, 2);
            return true;
        };
        children.push(child);
        return child;
    };
    p.start();
    const r = await p.forceRestart();
    if (r.started === true && r.exited === true && r.reason === 'restarted' && children.length === 2) {
        ok('⑤ 配合的子进程一次性退出 ⇒ 正常重启照旧（started:true, reason=restarted）',
            `spawned=${children.length}`);
    } else {
        bad('⑤ 正常重启路径被改坏', { r, spawned: children.length });
    }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
