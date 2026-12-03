/**
 * A4 掘进：挖一格、走一格。
 *
 * 单一副作用：沿某个水平方向把挡路的方块挖掉，然后前进一格。
 * 不负责"决定去哪"（那是复合层）——只负责"这一步挖得安全吗、挖完能站吗"。
 *
 * ★ 2026-10-29 新建（用户设计）：
 *   「地表：往前挖一格就再步进一格，但要小心掉到危险的地方，得先规划好动作轨迹。
 *     地下：前面挖上下俩格够过的隧道再步进一格，但还是要提前规划，防止危险。
 *     可以试试在挖之前搞个安全范围，也就是在那个范围内可以随便挖，
 *     相当于我们的战棋格的精细小范围版。」
 *
 * 为什么需要它：
 *   现有 walkTo 靠 pathfinder 走"已有通路"。遇到"树在高 9 格的崖上""前方一堵土墙"，
 *   pathfinder 只会绕路或失败。她能挖，但从没有"挖着往前走"的原语 ——
 *   `dig` 只挖单个方块，`stepUp` 只往上垫一格，都不构成"往前开路"。
 *
 * 三个设计要点（对应上面那段话）：
 *   1) **安全范围（safe zone）**：以一个箱子界定"允许挖的区域"，出界一律拒绝。
 *      这是战棋格的精细化版本 —— 不再是整张地图分格，而是"我身边这一小块"。
 *   2) **先规划后动手**：每一步都先 checkStep() 算出会挖哪几格、挖完站在哪，
 *      确认安全才 dig。绝不"先挖了再看"。
 *   3) **液体是硬红线**：上下左右只要有水/岩浆，这一步直接否决 ——
 *      挖穿水会灌进来，挖穿岩浆会烧死。这是唯一的一票否决。
 */
import { ok, fail } from './contract.js';
import { blockAt } from './query_perceive.js';
import { digBlock } from './act_dig.js';
import { moveToXZ } from './nav_pathfinder.js';
// 第9条②：原子里的"走过去"也是直驱 pathfinder —— 必须进 nav 闸，否则和别的流抢 goal。
// 只包 withNav，不改本原子的判定/返回语义（null = 别人正在用导航 → BLOCKED）。
import { withNav } from './nav_core.js';
import { holdKey, releaseAll } from './atom_input_move.js';
import {
    computeSafeZoneFromCenter,
    inSafeZone as inSafeZonePure,
    checkTunnelStep,
    findDryClimbColumnFrom,
} from '../../logic/atoms/tunnel_policy.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Agent adapter: pure safe-zone geometry lives in logic/atoms/tunnel_policy.js. */
export function computeSafeZone(bot, opts = {}) {
    return computeSafeZoneFromCenter(bot.entity.position, opts);
}

/** Agent adapter: pure zone membership is the logic implementation. */
export const inSafeZone = inSafeZonePure;

/**
 * 检查"往 dir 方向掘进一格"是否安全可行（**只读，不动手**）。
 * 判定逻辑全部委托给纯 tunnel policy；这里只负责把 bot 转成 plain snapshot。
 *
 * @param {object} bot
 * @param {{dx:number, dz:number, dy?:number}} dir 水平方向（dx/dz ∈ {-1,0,1}）
 * @param {{zone?:object, allowFall?:boolean}} opts
 * @returns {{ok:true, dig:Array<{x:number,y:number,z:number,name:string}>, to:{x:number,y:number,z:number}, floor:string}
 *          | {ok:false, code:string, why:string}}
 */
export function checkStep(bot, dir, opts = {}) {
    const { zone = null, allowFall = false } = opts;
    return checkTunnelStep({
        from: bot.entity.position,
        dir,
        zone,
        allowFall,
        readBlock: (x, y, z) => blockAt(bot, { x, y, z }),
    });
}
/**
 * 掘进一格：先挖（按 checkStep 的结果），再前进。
 *
 * 顺序很重要：**先挖后走**。这样掉落物正好落在她要站的那格，走过去自动捡起
 * ——顺带解决了"挖了方块却捡不到"的老问题（实测 ensureScaffold 挖 6 个捡到 0 个）。
 *
 * @param {object} bot
 * @param {{dx:number, dz:number, dy?:number}} dir
 * @param {{zone?:object, onEvent?:Function, walkTimeout?:number}} opts
 * @returns {Promise<ActionResult>} data: { from, to, dug }
 */
export async function tunnelStep(bot, dir, opts = {}) {
    const { zone = null, onEvent = () => { }, walkTimeout = 6000 } = opts;
    if (bot.interrupt_code) return fail('INTERRUPTED', '被取消了');

    const from = {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z),
    };

    // 1) 先规划
    const chk = checkStep(bot, dir, { zone });
    if (!chk.ok) {
        onEvent({ type: 'tunnel-refuse', code: chk.code, why: chk.why });
        return fail(chk.code, chk.why);
    }

    // 2) 再挖（一次一格，挖完确认真的没了）
    const dug = [];
    for (const d of chk.dig) {
        const r = await digBlock(bot, { kind: 'block', pos: { x: d.x, y: d.y, z: d.z } });
        if (!r.ok) {
            onEvent({ type: 'tunnel-dig-fail', pos: { x: d.x, y: d.y, z: d.z }, code: r.code });
            return fail(r.code ?? 'DIG_FAIL', `挖 ${d.name} 失败`, { from, dug });
        }
        dug.push({ x: d.x, y: d.y, z: d.z, name: d.name });
        await sleep(120);
    }

    // 3) 进到那一格。
    //
    // ★ 2026-10-29 修：**moveToXZ 只管水平，往上挖的台阶它上不去**。
    //
    // 实测事故：她朝 6 格高台地"往上挖台阶"，目标格 (x+1, y+1) 早已是空气，
    // 于是 dug=0；随后 moveToXZ 只把她水平挪过去（x 一路 38→42），
    // 高度纹丝不动 —— 循环 20 步、dug=0、y 一直是 63。
    //
    // 现在：水平到位后，如果目标格比她高，就按"跳 + 到位"往上走。
    const dyUp = chk.to.y - Math.floor(bot.entity.position.y);
    if (dyUp !== 0) {
        // 先水平对齐
        const aligned = await withNav(bot, () => moveToXZ(bot, { kind: 'point', posXZ: { x: chk.to.x, z: chk.to.z } },
            { tol: 0.9, timeout: walkTimeout }));
        if (!aligned) return fail('BLOCKED', '导航被别的任务占用（挖台阶前的水平对齐没做成）', { from, dug });
        if (dyUp > 0) {
            // 往上：按住 jump，等高度到位（最多 2.5 秒）
            // 2026-11-01（Phase A.1）：按键走 atom_input_move，顺带获得"等待中查中断"。
            const up = await holdKey(bot, 'jump', {
                until: () => Math.floor(bot.entity.position.y) >= chk.to.y,
                timeout: 2500,
                intervalMs: 100,
            });
            if (!up.ok && up.code === 'INTERRUPTED') return up;
            await sleep(120);
            // 还不到位就再朝目标挪一点（贴边跳上去）
            if (Math.floor(bot.entity.position.y) < chk.to.y) {
                const nudged = await withNav(bot, () => moveToXZ(bot, { kind: 'point', posXZ: { x: chk.to.x, z: chk.to.z } },
                    { tol: 0.6, timeout: 4000 }));
                if (!nudged) return fail('BLOCKED', '导航被别的任务占用（跳上台阶时贴边挪不过去）', { from, dug });
            }
        } else {
            // 往下：清空按键让重力带下去
            await releaseAll(bot);
            const down = await holdKey(bot, [], {
                until: () => Math.floor(bot.entity.position.y) <= chk.to.y,
                timeout: 2000,
                intervalMs: 100,
            });
            if (!down.ok && down.code === 'INTERRUPTED') return down;
        }
    } else {
        // ★ t41（2026-11-03）：NO_MOVE 从"永不到达的兜底"改成**真实产出点**。
        //   三种情况三个码，别混：
        //     !mv.ok + 有码  → 用它的码（真实原因，如 NO_PATH / INTERRUPTED）
        //     !mv.ok + 没码  → INTERNAL（"别人没告诉我原因"是内部问题，不是 NO_MOVE）
        //     mv.ok  但没动  → **NO_MOVE**（真·"挖通了但走不过去"= 假成功）
        //   为什么要后者：`moveToXZ` 报 ok 只代表"goto 没抛错"，不代表她真的挪了窝；
        //   洞挖好了、路通了却没过去，是独立于"挖失败"的一种失败，值得有自己的码。
        const before = { x: bot.entity.position.x, z: bot.entity.position.z };
        const mv = (await withNav(bot, () => moveToXZ(bot, { kind: 'point', posXZ: { x: chk.to.x, z: chk.to.z } },
            { tol: 0.8, timeout: walkTimeout })))
            ?? fail('BLOCKED', '导航被别的任务占用（挖通了但走不过去）', { from, dug });
        if (!mv.ok) {
            onEvent({ type: 'tunnel-walk-fail', code: mv.code });
            return fail(mv.code ?? 'INTERNAL', '挖通了但走不过去', { from, dug });
        }
        // ok 但位移 < 0.5 格 = 假成功
        const moved = Math.hypot(bot.entity.position.x - before.x, bot.entity.position.z - before.z);
        if (moved < 0.5) {
            onEvent({ type: 'tunnel-walk-stuck', moved });
            return fail('NO_MOVE', `挖通了但没走过去（只动了 ${moved.toFixed(2)} 格）`, { from, dug, moved });
        }
    }

    const to = {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z),
    };
    onEvent({ type: 'tunnel-step', from, to, dug: dug.length });
    return ok({ from, to, dug });
}

/**
 * 沿直线方向连续掘进 steps 步。
 *
 * 每步都重新 checkStep（**不是一次性规划到底**）：因为挖开之后脚下/头顶会变，
 * 一开始算好的"后面几步"可能已经不安全了。这也是用户说的"提前规划"——
 * 提前规划的是**每一步**，而不是一条不看的死路线。
 *
 * @param {object} bot
 * @param {{dx:number, dz:number, dy?:number}} dir
 * @param {number} steps
 * @param {{onEvent?:Function, deadlineMs?:number}} opts
 * @returns {Promise<ActionResult>} data: { steps, dug, to }
 */
/**
 * 找一个**干燥的可爬升列**：从她当前高度往上，这一列没有液体。
 *
 * 什么时候用：`climbByTunneling` 想往上挖，但正前方是一片水（`LIQUID_RISK`）。
 *   与其硬挖灌水，不如先横移到旁边没水的一列，再从那里爬。
 *
 * 只读，不挖不走。判定与排序全部委托给纯 tunnel policy。
 *
 * @param {object} bot
 * @param {{x:number,z:number}} target 目标水平位置（用来给候选列打分）
 * @param {{radius?:number, upTo?:number, maxCandidates?:number}} opts
 *        upTo：要爬到的高度（默认按 target 或她 +8）
 * @returns {{ok:true, candidates:Array<{x:number,z:number,score:number,dToTarget:number,dToMe:number}>}
 *          | {ok:false, code:string, why:string}}
 */
export function findDryClimbColumn(bot, target, opts = {}) {
    const { radius = 6, upTo = null, maxCandidates = 8 } = opts;
    return findDryClimbColumnFrom({
        from: bot.entity.position,
        target,
        radius,
        upTo,
        maxCandidates,
        readBlock: (x, y, z) => blockAt(bot, { x, y, z }),
    });
}
