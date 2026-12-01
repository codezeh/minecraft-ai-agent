/**
 * t22：`!collectBlocks` 的**数量语义**——请求 N 就必须只拿 N，不许「要 4 拿 5」。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 缺陷原貌（用户真机实测）
 *   面板发 `!collectBlocks("木头", 4)`，背包增量是 **5**。历史更严重：脚本注释记过
 *   「要 4 块却拿了 16 块」（tools/e2e_first_contact_live.mjs:743）。
 *   间歇性 —— 取决于那棵树有几格：树比 want 高就必超。
 *
 * 根因（本文件逐条钉住）
 *   ① `planCollect` 的 `maxTargets` 只限制**树的数量**，不限制**格子数**：
 *      一棵 5 格的树在 want=4 时会被整棵规划出来（5 个 digBlock）⇒ 砍完多 1 个。
 *   ② `runSteps` 会把整段计划**全部执行完**，中途不看"够了没有"；
 *      而 `collectDrops` 一次会把附近的同类掉落物**全吸走** ⇒ 又一超量来源。
 *
 * 修法（两层，同一个真相）
 *   · L2 规划层：`cellCap = min(want, maxTargets)`，超出预算的格子连"找站位/清藤蔓"都不做；
 *   · L3 执行层：`makeHandlers({want, enoughBase})` —— 每次 digBlock/collectDrops **之前**
 *     看 `countFn() - enoughBase >= want`，够了就返回 `ok({enough:true})` 跳过物理动作。
 *   两层用的是**同一个 countFn、同一个 want**，不是两套判据（只是同一条判据的两个执行点）。
 *
 * 本文件怎么做到"确定性复现"而不靠碰运气
 *   假世界：一棵 5 格高的橡树 + 地面。`want=4` 时：
 *     · 修复前语义（不传 want 给规划器 / 不给执行层闸）⇒ 规划 5 格 ⇒ **拿 5**；
 *     · 修复后 ⇒ 规划 4 格 ⇒ **拿 4**。
 *   一次一格的掉落用 `bot.dig` 桩模拟；"一次产出多个"用 perDig=2 模拟（物理上无法避免的情形）。
 *
 * 输出：PASS / FAIL，全过退出码 0。
 */
import { makeFakeBot, worldOf, realRegistry } from './fixtures/fake_bot.mjs';
import Vec3 from 'vec3';
import { planCollect, makeHandlers, countReachableDigTargets } from '../src/agent/library/flow_collect_plan.js';
import { runSteps } from '../src/agent/library/step_runner.js';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const okCase = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const badCase = (name, actual) => { fail++; console.log(`FAIL ${name} ${JSON.stringify(actual)}`); };

// ── 假世界：一棵 5 格高的橡树（同一树干列）+ 5 片叶 + 一圈地面 ─────────────
const LOG_POS = [[0, 64, 0], [0, 65, 0], [0, 66, 0], [0, 67, 0], [0, 68, 0]];

function worldEntries() {
    const e = LOG_POS.map(([x, y, z]) => [x, y, z, 'oak_log']);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) e.push([dx, 69, dz, 'oak_leaves']);
    e.push([0, 69, 0, 'oak_leaves']);
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) e.push([x, 63, z, 'dirt']);
    return e;
}

/**
 * 造一个"能真的被采集"的假 bot。
 * @param {number} perDig 每挖掉一格产出几个（1 = 正常；2 = 模拟"一次破坏多产"）
 */
function makeCollectBot(perDig = 1) {
    const bot = makeFakeBot({
        registry: realRegistry(),
        world: worldOf(worldEntries()),
        feet: { x: 2, y: 64, z: 0 },
        unloaded: 'air',          // 空地要登记成空气，否则 findStandSpot 判 NO_SUPPORT
        stubs: {
            // 世界扫描：真实 findBlocks 在假件里是空桩，这里按我们的树返回坐标
            findBlocks: () => LOG_POS.map(([x, y, z]) => new Vec3(x, y, z)),
        },
    });
    // 背包计数 + "挖了就产出"
    let inv = 0;
    // 不写成 async：桩里没有 await（lint 的 require-await），返回 resolved promise 等价
    bot.dig = (blk) => {
        const p = blk.position;
        bot.setBlock(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), 'air');
        inv += perDig;
        return Promise.resolve();
    };
    return { bot, countFn: () => inv, invOf: () => inv };
}

function makeRadiusSearchBot() {
    const nearLogs = [[8, 64, 0], [8, 65, 0], [8, 66, 0], [8, 67, 0], [8, 68, 0]];
    const farLog = [44, 64, 0];
    const entries = [...nearLogs, farLog].map(([x, y, z]) => [x, y, z, 'oak_log']);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0]]) entries.push([8 + dx, 69, dz, 'oak_leaves']);
    for (let x = 4; x <= 12; x++) for (let z = -4; z <= 4; z++) entries.push([x, 63, z, 'dirt']);
    const allLogs = [...nearLogs, farLog].map(([x, y, z]) => new Vec3(x, y, z));
    let seenMaxDistance = null;
    const bot = makeFakeBot({
        registry: realRegistry(),
        world: worldOf(entries),
        feet: { x: 0, y: 64, z: 0 },
        unloaded: 'air',
        stubs: {
            findBlocks: ({ maxDistance }) => {
                seenMaxDistance = maxDistance;
                return allLogs.filter((p) => p.distanceTo(bot.entity.position) <= maxDistance);
            },
        },
    });
    return { bot, farLog, seenMaxDistance: () => seenMaxDistance };
}

const digStepsOf = (plan) => (plan.data?.steps ?? []).filter((s) => s.atom === 'digBlock').length;

// ══════════════════════════════════════════════════════════════════════════
// ① 复现：**修复前的行为** = 规划器不按 want 截断（等同于旧版只给 maxTargets）
//    一棵 5 格的树、want=4 ⇒ 规划出 5 个 digBlock ⇒ 跑完就是 5 个 = 「要 4 拿 5」。
//    （这条用例是"缺陷确实存在且可确定性复现"的证明；它不依赖运气。）
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, countFn, invOf } = makeCollectBot(1);
    // 复现"修复前的规划器"：它**只按 maxTargets 限树、不按 want 限格** ——
    // 把两个上限都放大 ⇒ 它会把整棵 5 格树规划出来（这正是旧版 want=4 时的真实产物）。
    // 然后跑**不带闸**的 handlers（旧版执行层也没有"够了就停"）。
    // ⇒ 请求 4，实际拿 5。**确定性**：不依赖树的随机高度，也不靠跑多次碰运气。
    const REQUESTED = 4;
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 999, maxTargets: 999 });
    const digSteps = digStepsOf(plan);
    const base = countFn();
    const handlers = makeHandlers({ countFn });     // 旧行为：不传 want/enoughBase
    const run = await runSteps(bot, plan.data.steps, { handlers, deadlineMs: 5000 });
    const got = invOf() - base;
    if (digSteps > REQUESTED && got > REQUESTED) {
        okCase('★ ① 复现「要 4 拿 5」：旧语义（规划不按 want 限格 + 执行无闸）必然整棵砍掉',
            `plannedDigs=${digSteps} got=${got} (requested=${REQUESTED}) runCode=${run.code}`);
    } else {
        badCase('① 复现失败：旧语义下没有超量', { digSteps, got, code: run.code });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ② 修复后（L2）：规划层**按 want 截断格子数** —— 5 格的树，want=4 只规划 4 格
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot } = makeCollectBot(1);
    const cases = [1, 2, 3, 4];
    const wrong = [];
    for (const want of cases) {
        const p = planCollect(bot, { blockNames: ['oak_log'], want, maxTargets: Math.min(8, Math.max(2, want)) });
        const n = digStepsOf(p);
        // 允许少于 want（世界不够时），但**绝不允许超过 want**
        if (n > want) wrong.push({ want, digSteps: n });
    }
    if (!wrong.length) {
        okCase('★ ② 规划层按 want 截断：want=1..4 都不多规划一格（5 格的树也不整棵砍）',
            cases.map((w) => `want${w}→${digStepsOf(planCollect(bot, { blockNames: ['oak_log'], want: w, maxTargets: 8 }))}`).join(' '));
    } else {
        badCase('② 规划层仍然超量规划', wrong);
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ③ 修复后（L3 端到端）：真 `runSteps` + 真 `makeHandlers` ⇒ **要 4 得 4**
//    这条是"执行链里断"（不是事后改数字）：背包里真的有 4 个。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, countFn, invOf } = makeCollectBot(1);
    const want = 4;
    const plan = planCollect(bot, { blockNames: ['oak_log'], want, maxTargets: 4 });
    const base = countFn();
    const handlers = makeHandlers({ countFn, want, enoughBase: base });
    const run = await runSteps(bot, plan.data.steps, { handlers, deadlineMs: 5000 });
    const got = invOf() - base;
    if (got === want) {
        okCase('★ ③ 修复后「要 4 得 4」（背包里真的 4 个，不是把报告改成 4）',
            `got=${got} runCode=${run.code}`);
    } else {
        badCase('③ 修复后数量不对', { got, want, code: run.code });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ④ 执行层闸对"一次产出多个"也有效：perDig=2、want=4 ⇒ 拿 4（不是 6）
//    这是"物理上一挖多产"的模拟：规划层截断挡不住它（第 1 挖就 2 个），必须靠执行层闸。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, countFn, invOf } = makeCollectBot(2);
    const want = 4;
    const plan = planCollect(bot, { blockNames: ['oak_log'], want, maxTargets: 4 });
    const base = countFn();
    const hits = [];
    const handlers = makeHandlers({
        countFn, want, enoughBase: base,
        onEvent: (e) => { if (e.type === 'skip-enough') hits.push(`${e.atom}@${e.count}/${e.want}`); },
    });
    const run = await runSteps(bot, plan.data.steps, { handlers, deadlineMs: 5000 });
    const got = invOf() - base;
    if (got === want && hits.length > 0) {
        okCase('★ ④ 一挖多产（perDig=2）时执行层闸把总量钉在 want —— 且留有 skip-enough 证据',
            `got=${got} gateHits=${JSON.stringify(hits)}`);
    } else {
        badCase('④ 一挖多产时仍超量（或闸没触发）', { got, want, hits });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑤ 反证：**去掉闸**（不传 want/enoughBase）⇒ 同一场景必超量
//    证明②③④守的是真东西，而不是"本来就不会超"。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, countFn, invOf } = makeCollectBot(2);
    const want = 4;
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 999, maxTargets: 4 });
    const base = countFn();
    const handlers = makeHandlers({ countFn });     // ← 旧行为：无闸
    await runSteps(bot, plan.data.steps, { handlers, deadlineMs: 5000 });
    const got = invOf() - base;
    if (got > want) {
        okCase('★ ⑤ 反证：去掉执行层闸 + 不截断 ⇒ 同一棵树会拿超（got>4）',
            `got=${got} want=${want}`);
    } else {
        badCase('⑤ 反证不成立：去掉闸也没超量（说明守卫没被真正验证）', { got, want });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑥ 既有语义不变：INTERRUPTED 仍然中止且带 count
//    runSteps 的 bot.interrupt_code 判据是原有行为，这里确认它没被我们的闸顶掉。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, countFn } = makeCollectBot(1);
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 4, maxTargets: 4 });
    bot.interrupt_code = true;
    const handlers = makeHandlers({ countFn, want: 4, enoughBase: 0 });
    const run = await runSteps(bot, plan.data.steps, { handlers, deadlineMs: 5000 });
    if (run.code === 'INTERRUPTED' && Number.isFinite(run.data?.doneSteps)) {
        okCase('★ ⑥ 既有语义未变：中断仍返回 INTERRUPTED（并带进度字段）',
            `code=${run.code} doneSteps=${run.data?.doneSteps}`);
    } else {
        badCase('⑥ 中断语义被改了', { code: run.code, data: run.data });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑦ 既有语义不变：规划不出目标仍是 NO_TARGET（不是被闸误判成"够了"）
// ══════════════════════════════════════════════════════════════════════════
{
    const bot = makeFakeBot({ registry: realRegistry(), world: worldOf([]), feet: { x: 0, y: 64, z: 0 }, unloaded: 'air',
        stubs: { findBlocks: () => [] } });
    const p = planCollect(bot, { blockNames: ['oak_log'], want: 4, maxTargets: 4 });
    if (p.ok === false && p.code === 'NO_TARGET') {
        okCase('★ ⑦ 既有语义未变：附近没有目标时仍是 NO_TARGET', `code=${p.code}`);
    } else {
        badCase('⑦ 无目标时的返回码变了', { ok: p.ok, code: p.code });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑧ 无法避免的超量必须**显式**（requirements 3）：源码里必须有 over-collect 上报
//    说明：`collect()` 端到端要真 mineflayer（斧头/垫脚/捡拾/导航），离线驱动不现实；
//    这一条用源码锚点守住"不许静默按 want 报"这条底线，且要求三件东西同时存在：
//      返回值带 overBy/requested、发 over-collect 事件、打一行 warn。
// ══════════════════════════════════════════════════════════════════════════
{
    const src = readFileSync(new URL('../src/agent/library/flow_collect.js', import.meta.url), 'utf8');
    const hasEvent = /onEvent\(\{\s*type:\s*'over-collect'/.test(src);
    const hasWarn = /\[collect\]\s*超量/.test(src);
    const hasFields = /requested:\s*want/.test(src) && /overBy/.test(src);
    if (hasEvent && hasWarn && hasFields) {
        okCase('★ ⑧ 超量会显式上报（over-collect 事件 + warn + overBy/requested 字段），不静默按 want 报');
    } else {
        badCase('⑧ 超量没有被显式上报', { hasEvent, hasWarn, hasFields });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑨ 两层判据是**同一个真相**：规划层的截断预算与执行层的 reached 都用 want
//    （若有人把执行层的 want 换成 maxTargets 之类的另一个数，就会与规划层不一致）
// ══════════════════════════════════════════════════════════════════════════
{
    const planSrc = readFileSync(new URL('../src/agent/library/flow_collect_plan.js', import.meta.url), 'utf8');
    const flowSrc = readFileSync(new URL('../src/agent/library/flow_collect.js', import.meta.url), 'utf8');
    const plannerCaps = /const\s+cellCap\s*=\s*Math\.min\(wantBudget/.test(planSrc);
    const plannerUsesCap = /if\s*\(planned\s*>=\s*cellCap\)\s*break;/.test(planSrc);
    const gateUsesWant = /const\s+reached\s*=\s*\(\)\s*=>[\s\S]{0,160}countFn\(\)\s*-\s*enoughBase\s*>=\s*want/.test(planSrc);
    const flowPassesBoth = /want:\s*want\s*-\s*\(before\s*-\s*startCount\)/.test(flowSrc) && /enoughBase:\s*before/.test(flowSrc);
    if (plannerCaps && plannerUsesCap && gateUsesWant && flowPassesBoth) {
        okCase('★ ⑨ 两层判据同源：规划层 cellCap 与执行层 reached 都用同一个 want（不是两套真相）');
    } else {
        badCase('⑨ 两层判据可能不同源', { plannerCaps, plannerUsesCap, gateUsesWant, flowPassesBoth });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑩ 扫描半径必须从 collect 贯通到 surveyTrees：半径 32 时，32 格外的树不能进入规划。
//    planCollect 用真实分支跑；flow_collect 的传递关系用源码锚点守住（整段 collect
//    还要驱动斧头、垫脚、导航和捡拾，离线端到端会远超本用例范围）。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, farLog, seenMaxDistance } = makeRadiusSearchBot();
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 2, maxTargets: 2, radius: 32 });
    const maxDistance = seenMaxDistance();
    const plannedFar = (plan.data?.steps ?? []).some((s) => s.pos?.x === farLog[0]);
    const flowSrc = readFileSync(new URL('../src/agent/library/flow_collect.js', import.meta.url), 'utf8');
    const planCallAt = flowSrc.indexOf('const plan = planCollect(bot, {');
    const planCallEnd = flowSrc.indexOf('});', planCallAt);
    const flowPassesRadius = planCallAt !== -1 && planCallEnd !== -1
        && /^\s*radius,\s*$/m.test(flowSrc.slice(planCallAt, planCallEnd));
    if (maxDistance === 32 && plan.ok && plan.data?.trees === 1 && !plannedFar && flowPassesRadius) {
        okCase('★ ⑩ collect -> planCollect -> surveyTrees 的 radius=32 贯通，32 格外的树被排除',
            `maxDistance=${maxDistance} trees=${plan.data?.trees} plannedFar=${plannedFar} flowPassesRadius=${flowPassesRadius}`);
    } else {
        badCase('⑩ 扫描半径没有完整贯通到 surveyTrees',
            { maxDistance, ok: plan.ok, code: plan.code, trees: plan.data?.trees, plannedFar, flowPassesRadius });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑪ 未传 radius 时，planCollect 仍保持既有默认 48 格搜索。
// ══════════════════════════════════════════════════════════════════════════
{
    const { bot, seenMaxDistance } = makeRadiusSearchBot();
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 2, maxTargets: 2 });
    const maxDistance = seenMaxDistance();
    if (maxDistance === 48 && plan.ok && plan.data?.trees === 2) {
        okCase('★ ⑪ 默认 radius 仍为 48，x=44 的树仍在规划侦察范围内',
            `maxDistance=${maxDistance} trees=${plan.data?.trees}`);
    } else {
        badCase('⑪ 默认 radius 不再是 48', { maxDistance, ok: plan.ok, code: plan.code, trees: plan.data?.trees });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑫ 可达门禁按 surveyed tree root 计数：roots 在半径内的树枝即使目标 log
//    自身略超出 32 格仍算；clear 清障与 root 在半径外的 synthetic target 不算。
//    假世界：x=24 的树根连接一条 x=24..36 的树枝；中心在 (0,64,0)。
// ══════════════════════════════════════════════════════════════════════════
{
    const logs = [];
    for (let x = 24; x <= 36; x++) logs.push([x, 64, 0]);
    for (let y = 65; y <= 68; y++) logs.push([24, y, 0]);
    const entries = logs.map(([x, y, z]) => [x, y, z, 'oak_log']);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0]]) entries.push([24 + dx, 69, dz, 'oak_leaves']);
    entries.push([24, 64, 1, 'oak_leaves']);
    entries.push([24, 64, -1, 'oak_leaves']);
    for (let x = 20; x <= 40; x++) for (let z = -4; z <= 4; z++) entries.push([x, 63, z, 'dirt']);
    const allLogs = logs.map(([x, y, z]) => new Vec3(x, y, z));
    const bot = makeFakeBot({
        registry: realRegistry(),
        world: worldOf(entries),
        feet: { x: 0, y: 64, z: 0 },
        unloaded: 'air',
        stubs: {
            findBlocks: ({ maxDistance }) => allLogs.filter((p) => p.distanceTo(bot.entity.position) <= maxDistance),
        },
    });
    const center = { x: 0, y: 64, z: 0 };
    const plan = planCollect(bot, { blockNames: ['oak_log'], want: 20, radius: 32, maxTargets: 20 });
    const steps = plan.data?.steps ?? [];
    const clearDigs = steps.filter((s) => s.atom === 'digBlock' && s.phase === 'clear');
    const targetDigs = steps.filter((s) => s.atom === 'digBlock' && s.phase === 'dig');
    const outsideTargets = targetDigs.filter((s) => Math.hypot(s.pos.x - center.x, s.pos.y - center.y, s.pos.z - center.z) > 32);
    const syntheticRootOutside = {
        phase: 'dig', atom: 'digBlock',
        pos: { x: 1, y: 64, z: 0 },
        root: { x: 40, y: 64, z: 0 },
    };
    const reachableCount = countReachableDigTargets([...steps, syntheticRootOutside], center, 32);
    const targetKeys = new Set(targetDigs.map((s) => `${s.pos.x},${s.pos.y},${s.pos.z}`));
    const rootsPresent = targetDigs.length > 0 && targetDigs.every((s) => s.root);
    const rootsInRadius = targetDigs.every((s) => s.root
        && Math.hypot(s.root.x - center.x, s.root.y - center.y, s.root.z - center.z) <= 32);
    if (plan.ok && clearDigs.length > 0 && outsideTargets.length > 0
        && rootsPresent && rootsInRadius && reachableCount === targetKeys.size) {
        okCase('★ ⑫ near-root 树枝按 root 计入；clear 与 root-outside synthetic 不计',
            `reachable=${reachableCount}/${targetDigs.length} clear=${clearDigs.length} outsideLogs=${outsideTargets.length}`);
    } else {
        badCase('⑫ root-based reachability 语义不正确',
            { ok: plan.ok, code: plan.code, reachableCount, expected: targetKeys.size, target: targetDigs.length, clear: clearDigs.length, outsideLogs: outsideTargets.length, rootsPresent, rootsInRadius });
    }
}

// ══════════════════════════════════════════════════════════════════════════
// ⑬ 分数中心必须先按方块坐标取 floor：目标在未 floor 的中心半径内，
//    但按 surveyArea/findBlocks 的 floored 中心刚好超出 32 格时不得计数。
// ══════════════════════════════════════════════════════════════════════════
{
    const center = { x: 0.1, y: 64.1, z: 0.9 };
    const target = { x: 32, y: 64, z: 1 };
    const steps = [{ phase: 'dig', atom: 'digBlock', pos: target }];
    const floored = { x: Math.floor(center.x), y: Math.floor(center.y), z: Math.floor(center.z) };
    const exactDist = Math.hypot(target.x - center.x, target.y - center.y, target.z - center.z);
    const flooredDist = Math.hypot(target.x - floored.x, target.y - floored.y, target.z - floored.z);
    const reachableCount = countReachableDigTargets(steps, center, 32);
    if (exactDist < 32 && flooredDist > 32 && reachableCount === 0) {
        okCase('★ ⑬ 分数中心按 floor 后，刚好出半径的目标不计数',
            `exact=${exactDist.toFixed(2)} floored=${flooredDist.toFixed(2)} count=${reachableCount}`);
    } else {
        badCase('⑬ 分数中心边界没有按 floored 坐标判定',
            { exactDist, flooredDist, reachableCount });
    }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
if (fail) process.exit(1);
