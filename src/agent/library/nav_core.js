/**
 * 导航唯一入口：goTo。
 *
 * 为什么要有这一层（REFACTOR_ANALYSIS §5 Phase 3 / §3.2「移动引擎两套」）：
 *   现在"走到某处"至少有三条路，调用方得自己挑：
 *     executor.walkTo      —— 3D 体素 A*（要有 mapDir / terrain3d 库），能爬台阶、挖穿、垫方块
 *     atom_move.moveTo     —— 原生 pathfinder，2D 思路，爬不上高差、不会垫
 *     atom_move.moveToXZ   —— 只要 x/z，高度自己找
 *     path_short.moveToXZEx—— 更旧的短途实现（已列进删除清单）
 *   谁该用哪条、什么时候回退，全靠调用方记。换一次引擎就要全仓库跟着改。
 *
 * 这一层的职责就一句话：**按输入选引擎，把选择集中在一个地方**。
 * 它自己不做任何移动动作、不解析路径、不碰方块。
 *
 * 典型用法：
 *   await goTo(bot, { x, z }, { mapDir, deadlineMs })          // 有 3D 库 → 走 walkTo
 *   await goTo(bot, { kind: 'point', pos: { x, y, z } })       // 没 3D 库 → 走原生 pathfinder
 *
 * 引擎选择（顺序即优先级）：
 *   1. 给了 mapDir（有 3D 库）        → executor.walkTo      （唯一能爬台阶/挖穿/垫方块的）
 *   2. 没给 mapDir 但给了具体 y       → atom_move.moveTo     （原生 pathfinder）
 *   3. 没给 mapDir，只给了 x/z        → atom_move.moveToXZ   （高度让它自己找）
 *
 * 注意：**实体跟随（GoalFollow / followEntity）不在这里**。
 * 它有自己的目标失效、重定位、丢失重找逻辑，硬塞进 goTo 会让两个语义搅在一起。
 * 跟随仍然走 task_follow。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ok, fail } from './contract.js';
import { walkTo } from './executor.js';
import { moveTo, moveToXZ } from './nav_pathfinder.js';
import { ensureTraced } from './trace_bus.js';

/**
 * ★★ 2026-11-04（t76）：**在"导航驱动权"内跑一段自己的移动代码。**
 *
 * 为什么需要：`flow_pickup.collectDrops` 直接用 `moveTo`（原生 pathfinder），
 * **绕过了 `goTo` 的单一驱动者闸**。t72 之后它变成"每挖一块就调一次"，
 * 频率从"末尾 1 次"变成"每块 1 次" → 第 23 跑立刻和挖矿抢 pathfinder：
 *   `goTo false NO_REACH ×579`（上轮 0）、`dig = 0`、最后原因 `INTERNAL`（goal 被换）/ `NO_MOVE`
 *
 * 语义与 `goTo` 一致：**同 owner 可重入**（挖矿流程内部本来就在持锁），
 * 所以拿不到锁只可能是"**别的任务**正在用导航" → 这时返回 null 交给调用方决定
 * —— **绝不硬抢**。
 *
 * @param {object} bot
 * @param {Function} fn 在这段时间里可以自由用 pathfinder
 * @returns {Promise<any|null>} fn 的返回值；拿不到锁返回 null
 */
export async function withNav(bot, fn, waitMs = 3000) {
    // ★★ 第9条：已经在本条异步链的"导航段"里 → **真重入**，直接跑（外层已持锁）。
    //   判据是 async 上下文而不是 bot 身份：同一 bot 上两个**并发**调用互不继承
    //   store，仍会各拿一个唯一 owner 去抢锁 —— 闸才不会被"并发误当嵌套"骗过。
    const scoped = _navAls.getStore()?.owner;
    if (scoped) return await fn();

    const owner = resolveNavOwner(bot);
    const lock = await acquireNav(owner, waitMs);
    if (!lock) return null;
    try {
        return await _navAls.run({ owner }, () => fn());
    } finally {
        // ★★ 2026-11-04（t86）：**用完导航必须把目标清掉，别让它挂在那里。**
        //
        //   真机证据（第 30/31 跑，两跑都很稳定）：
        //     `Digging aborted` **1916 / 1760** 次，而 `dig true OK` 只有 **11 / 3** 次
        //     —— **绝大多数 dig 都在 abort**，这不是方差，是系统性原因。
        //
        //   机制：`collectDrops`（t72 每挖一块跑一次）走 `withNav` → `moveTo` 设了 pathfinder goal；
        //   `withNav` 只负责**互斥**（t76），返回时**goal 还挂着** →
        //   紧接着的 `bot.dig` 一开始就被"还有移动目标"打断 → `Digging aborted`。
        //   而 t81 之后"每块都先 dig"，所以**每块都要撞一次**。
        //
        //   修法：`withNav` 收尾时清 goal + 松键 —— **"借了导航就还干净"**。
        //   这和 t84 的回退不冲突：t84 是"别在**每次 dig 前**无条件清"（那会让 `stop()`
        //   的中断事件自己制造 abort）；这里是"**在用过导航之后**清一次"，
        //   精确对应"goal 是这次 moveTo 留下的"这个真实来源。
        try {
            bot.pathfinder?.setGoal?.(null);
            bot.pathfinder?.stop?.();
        } catch { /* 假 bot / 没 pathfinder */ }
        try {
            const keysDown = Object.keys(bot.controlState ?? {}).some((k) => bot.controlState[k]);
            if (keysDown) bot.clearControlStates?.();
        } catch { /* ignore */ }
        lock.release();
    }
}

/** 目标坐标是否可用。 */
function finiteXZ(t) {
    return !!t && Number.isFinite(t.x) && Number.isFinite(t.z);
}

// ───────────────────────────────────────────────────────────────────────────
// ★★ 2026-11-03（t66）：**同一时刻只允许一个"驱动者"用 pathfinder**。
//
//   真机证据（verify 第 13 跑，全量日志）：
//     [MINE] dig false INTERNAL      × 1590     ← 底层是 "The goal was changed"
//     [MINE] dig false OUT_OF_REACH  ×  320
//     [MINE] dig true  OK            ×    1     ← 只成功 1 次
//     [walkTo] 失败: INTERNAL The goal was changed before it could be completed!
//
//   `[MINE] round` 行揭示了并发源：**两条流在抢同一个 pathfinder**
//     round 0  ore=cobblestone feetY=8 → -23 → -51   （idle 的 obtain stone_pickaxe 在下潜）
//     round 38 ore=oak_log   feetY=-56 candidates=29 （first_night 的 obtain oak_log 到了树区）
//   一个在 goTo 下潜点、另一个在 goTo 树下 → **每次都被对方改掉 goal** → dig 全部 INTERNAL。
//
//   为什么前几轮偶尔能成（8/8、34/8）：那时另一条流没恰好撞上。
//
//   这和 M2 的 D18「两个流程同时驱动身体」是**同一类问题，只是发生在导航层**。
//   控制层当年靠"只有一个动作在跑"解决；导航层一直没这道闸。
//
// 语义：
//   · `owner` 缺省用 `'adhoc'`（没有任务单的调用）。
//   · **可重入**：同一个 owner 再次进来直接放行（流程内部可能连调 goTo）。
//   · 不同 owner → **排队等**，等到 `NAV_LOCK_WAIT_MS`；等不到就 `BLOCKED`（明确码，不假装成功）。
// ───────────────────────────────────────────────────────────────────────────
const NAV_LOCK_WAIT_MS = 20000;
/** 仅供单测：当前驱动者（正常代码不该读它）。 */
export const navLockOwner = () => _navOwner;
let _navOwner = null;
let _navDepth = 0;

// ───────────────────────────────────────────────────────────────────────────
// ★★ 第9条：「没有任务单」的调用**过去全都叫 'adhoc'**，于是两个互不相干的
//   ad-hoc 调用在 `acquireNav` 眼里是**同一个 owner** → 走"可重入"分支直接放行
//   → 闸形同虚设。现场证据：两条流互相改 goal，每 150 行就撞 2 次
//   `The goal was changed`。
//
//   现在两种 owner 分开处理：
//     · 有任务单（`bot.__navJobId` 由 makeCtx 写入）→ 用 jobId，同一任务内可重入（正确）；
//     · 没有任务单 → `adhoc:<自增序号>`，**每次唯一** → 两个 ad-hoc 调用互相排斥。
//
//   配套：**同一异步链内的嵌套调用**要真重入（外层已持锁，内层不该再抢）。
//   这件事**不能**用 `WeakMap<bot, …>` 判断 —— 同一个 bot 上两个**并发**的调用
//   也会命中同一个 key，那样"并发"会被误当成"嵌套"，闸又白做了。
//   只有 async 上下文能区分：`AsyncLocalStorage` 的 store 沿 await 链传递，
//   兄弟调用各自独立。所以这里用它记录"当前这条链的导航 owner"。
// ───────────────────────────────────────────────────────────────────────────
let _adhocSeq = 0;
const _navAls = new AsyncLocalStorage();

/**
 * 这次调用该用哪个 owner。
 * 已在导航段内（同一条 async 链）→ 沿用外层 owner（真重入）；
 * 有任务单 → jobId；否则每次唯一的 `adhoc:N`。
 * @returns {string}
 */
export function resolveNavOwner(bot) {
    const scoped = _navAls.getStore()?.owner;
    if (scoped) return scoped;
    const job = bot?.__navJobId;
    if (job != null && String(job) !== '') return String(job);
    return `adhoc:${++_adhocSeq}`;
}

/**
 * 本 bot/本异步链当前是否已经在导航段内（供调用点判断"要不要再抢锁"）。
 * @returns {string|null}
 */
export function navCtxOwner() {
    return _navAls.getStore()?.owner ?? null;
}

/**
 * 拿"导航驱动权"。
 * @param {string|number} owner 驱动者标识（一般用 ctx.jobId；没有就用 'adhoc'）
 * @param {number} waitMs 最多等多久（默认 NAV_LOCK_WAIT_MS）。**`0` = 不等**（不是"不许拿"）。
 * @returns {{release:Function}|null} null = 等超时
 */
// ★ t66：导出给单测用 —— "同一时刻只有一个驱动者"是承重行为，必须能直接验
//   （通过 goTo 验要搭真 bot，太重；闸本身是纯逻辑，直接测最准）。
export async function acquireNav(owner, waitMs = NAV_LOCK_WAIT_MS) {
    const t0 = Date.now();
    const grant = () => {
        _navOwner = owner;
        _navDepth += 1;
        return {
            release() {
                _navDepth -= 1;
                if (_navDepth <= 0) { _navDepth = 0; _navOwner = null; }
            },
        };
    };
    /**
     * ★★ t29（R12）：**"有界等待"必须是真保证** —— 这是本函数唯一的公开契约
     * （`null = 等超时`）。旧实现的三条判定顺序是「先发放、后判超时」：
     *
     *     if (锁空 || 同 owner) return 发放;      // ← 先判"能不能拿"
     *     if (Date.now() - t0 >= waitMs) return null;  // ← 后判"超时"
     *     await sleep(100);
     *
     * 于是只要持有者恰好在一次 100ms 轮询**醒来之前**释放，发放分支就先命中，
     * 调用方在**超过自己声明的 waitMs 之后**才拿到锁（实测：`waitMs=50` 却 `waited≈100`）。
     * 上层若按这个 waitMs 安排过 deadline（"等不到就去做别的"），拿到锁时已经晚了一步；
     * 而且它只在并发切换点偶现 —— 属于最难查的一类。
     *
     * 现在分成三种情形，各自的口径写清：
     *   ① **可重入**（`_navOwner === owner`）：同一 owner 不是"等待"，直接放行，
     *      **不受期限约束**（它本来就没在等别人的锁）。
     *   ② **锁是空的**：**首次尝试立刻拿**（`waitMs=0` 的语义是"不等"，不是"不许拿"）；
     *      但**已经等过至少一个周期之后**（`waitedOnce`），必须先判期限再发放 ——
     *      这一步就是本单修掉的那个 bug。
     *   ③ **锁被别人占着**：到期就 `return null`（不假装拿到）。
     *
     * 轮询间隔仍是 100ms、默认等待仍是 `NAV_LOCK_WAIT_MS`（不动这两处：
     * 改成 Promise 队列/事件唤醒是更大的重构，本轮不掺进来）。
     */
    let waitedOnce = false;
    while (true) {
        if (_navOwner === owner) return grant();          // ① 可重入：不受期限影响
        if (_navOwner === null) {
            // ② 锁空：首次尝试立刻拿；等过之后必须先判期限再发放
            if (!waitedOnce || Date.now() - t0 < waitMs) return grant();
            return null;
        }
        // ③ 锁被占：到期就返回 null
        if (Date.now() - t0 >= waitMs) return null;
        await new Promise((r) => setTimeout(r, 100));
        waitedOnce = true;
    }
}

/**
 * 目标归一化：接受 {x,z} / {x,y,z} / {kind:'point', pos:{...}} 三种写法。
 *
 * 为什么容忍三种：调用方一半传裸 {x,z}（老代码），一半传描述对象（原子契约）。
 * 这里做一次归一是**唯一**该容忍的地方——原子层不再接受裸坐标（§6.4）。
 *
 * @returns {{x:number, y:number|null, z:number}|null}
 */
export function normalizeDest(target) {
    if (!target || typeof target !== 'object') return null;
    // {kind:'point', pos:{x,y,z}} / {kind:'point', posXZ:{x,z}}
    if (target.kind === 'point') {
        const p = target.pos ?? target.posXZ ?? null;
        if (!finiteXZ(p)) return null;
        return { x: p.x, y: Number.isFinite(p.y) ? p.y : null, z: p.z };
    }
    // 裸坐标
    if (!finiteXZ(target)) return null;
    return { x: target.x, y: Number.isFinite(target.y) ? target.y : null, z: target.z };
}

/**
 * 走到目标 —— **导航唯一入口**。
 *
 * @param {object} bot
 * @param {object} target {x,z} / {x,y,z} / {kind:'point', pos:{x,y,z}}
 * @param {object} opts
 *   mapDir     有 3D 库就传（决定是否走 walkTo）
 *   deadlineMs 总时限（毫秒）
 *   arriveTol  到达容差（格），默认 5（walkTo）/ 1（pathfinder）
 *   onEvent    时间线回调
 *   rescan     walkTo 每轮是否重扫地形，默认 true
 * @returns ActionResult
 *   ok → data: { engine, distRemaining?, costMs, ...引擎透传 }
 *   fail → code ∈ NO_TARGET / INTERRUPTED / INTERNAL / 引擎透传（NO_PATH / STUCK / NO_REACH …）
 */
export async function goTo(bot, target, opts = {}) {
    const {
        mapDir = null,
        deadlineMs = 300000,
        arriveTol = null,
        // ★ BOT-005：垂直到达容差（格）。只影响"给了 y"的目标；1 格吸收
        //   方块坐标 y 与脚位 y 的差一（站在 y=64 的方块上，脚位是 y=65）。
        arriveYTol = null,
        onEvent = () => { },
        rescan = true,
        // ★ t66：驱动者标识。有任务单时 `makeCtx` 会把 jobId 写到 `bot.__navJobId`，
        //   所以所有 flow 的 goTo 都自动带上 owner，不用逐个改调用点。
        // ★ 第9条：没有任务单（`!do` 直调 / 反射 / 离线）**不能再都叫 'adhoc'** ——
        //   那样两个 ad-hoc 调用会被判成"自己重入"而放行。交给 resolveNavOwner：
        //   每次唯一（`adhoc:N`），已是导航段内则沿用外层 owner。
        owner = null,
    } = opts;

    if (bot?.interrupt_code) return fail('INTERRUPTED', '被取消了');

    // ★★ t66：**同一时刻只允许一个驱动者用 pathfinder**（否则两条流互相改 goal
    //   → `The goal was changed` → dig 全部 INTERNAL，真机实测 1590 次）。
    //
    // ★ 第9条：已经在本 bot 的导航段内（外层 withNav/goTo 持锁）→ **不再抢锁**，
    //   直接用外层 owner 干活。否则"默认 owner 唯一"会让自己等自己。
    const nestedOwner = navCtxOwner();
    const useOwner = nestedOwner ?? (owner != null && String(owner) !== '' ? String(owner) : resolveNavOwner(bot));
    if (nestedOwner) {
        return await _goToLocked(bot, target, { mapDir, deadlineMs, arriveTol, arriveYTol, onEvent, rescan, owner: useOwner });
    }

    const lock = await acquireNav(String(useOwner), Math.min(NAV_LOCK_WAIT_MS, Math.max(1000, deadlineMs)));
    if (!lock) {
        return fail('BLOCKED', '导航被别的任务占用（pathfinder 同一时刻只允许一个驱动者）', {
            owner: useOwner, retryable: true,
        });
    }
    try {
        return await _navAls.run({ owner: String(useOwner) }, () =>
            _goToLocked(bot, target, { mapDir, deadlineMs, arriveTol, arriveYTol, onEvent, rescan, owner: useOwner }));
    } finally {
        lock.release();
    }
}

async function _goToLocked(bot, target, { mapDir, deadlineMs, arriveTol, arriveYTol, onEvent, rescan }) {

    const dest = normalizeDest(target);
    if (!dest) return fail('NO_TARGET', '目标坐标无效（需要 {x,z} 或 {kind:"point",pos:{x,y,z}}）');

    // ★ 09 §2 / D10：没有任务单时，**nav_core 就是最外层**，由它写 trace_bus —— walkTo
    // 和 execStep 都不再各包一层（那样 execStep 的事件会被记两次）。
    // 有任务单时最外层是 `ctx.onEvent`（M5），传进来的函数已带记号，ensureTraced 原样返回。
    const tracedOnEvent = ensureTraced(onEvent);

    // ---- 引擎 1：有 3D 库 → walkTo（唯一能爬台阶 / 挖穿 / 垫方块的）----
    if (mapDir) {
        // ★ BOT-005（2026-11-06 深度检查）修复：**目标 y 不许丢**。
        //
        // 缺陷原貌：这里只把 {x, z} 交给 walkTo，y 被丢掉；而 walkTo 的到达判据也只算
        // 水平距离 `hypot(dx, dz)` ⇒ 她站在 y64、目标在 y120 时"零步返回 OK"。
        // 报告实测：(0,64,0)→(0,120,0)，verticalDistance56 却 OK/steps0/moved0。
        // 后果：跨楼层的箱子/熔炉/采集点接近流程会接着执行**够不到的交互**。
        //
        // 现在：y 一并传下去，由 walkTo 把垂直差纳入到达判定；只剩垂直差时明确报
        // NEED_VERTICAL（而不是假装到了）。arriveYTol 给 1 格（台阶/半砖的正常误差）。
        const r = await walkTo(bot, { x: dest.x, z: dest.z, y: dest.y }, {
            mapDir,
            onEvent: tracedOnEvent,
            deadlineMs,
            arriveTol: arriveTol ?? 5,
            arriveYTol: arriveYTol ?? 1,
            rescan,
        });
        return withEngine(r, 'walk3d');
    }

    // ---- 引擎 2/3：没有 3D 库 → 原生 pathfinder ----
    // 给了 y 就用 moveTo（精确点），否则 moveToXZ（高度自己找）
    if (dest.y != null) {
        const r = await moveTo(bot, { kind: 'point', pos: { x: dest.x, y: dest.y, z: dest.z } }, {
            tol: arriveTol ?? 1,
            timeout: deadlineMs,
        });
        return withEngine(r, 'pathfinder3');
    }
    const r = await moveToXZ(bot, { kind: 'point', posXZ: { x: dest.x, z: dest.z } }, {
        tol: arriveTol ?? 2,
        timeout: deadlineMs,
    });
    return withEngine(r, 'pathfinder2');
}

/**
 * 在结果里补上"用的哪个引擎"，方便诊断与基线对比。
 * 只加字段、不改 ok/code/message —— 引擎的选择不该影响上层判断。
 */
function withEngine(r, engine) {
    if (!r || typeof r !== 'object') return r;
    return { ...r, data: { ...(r.data ?? {}), engine } };
}
