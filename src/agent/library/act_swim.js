/**
 * 动作：水面过河的单步（M6 P1）。**严格照 05_navigation.md 末节「水面过河：单独的 swim 步」实现。**
 *
 *   swimStep(cell)  同一格或任意水平 8-neighbor 是水面 → lookAt 格心 → 有界接近 → 原地浮出水面
 *
 * 规范原文逐条对应（05 末节）：
 *   ① "落点是 T.WATER 的边一律是 swim（水面上四邻移动、从岸上下水都算）"
 *      → 本动作**只处理"进到相邻那一格水面"这一步**；选哪条边、什么时候该 swim 是 path_3d/executor 的事。
 *   ② "执行：朝目标格水平转头 → 同时按住前进和跳，直到进到那一格 → 松开"
 *      → 接近阶段只按 forward+jump 到水平进格；进格后立刻松开前进，只按 jump 浮出水面。
 *   ③ "**不交给 pathfinder**：它走的时候每 tick 自己设控制键，会把按住的跳改掉"
 *      → 本动作只调 atom_input_move.holdKey，绝不碰 bot.pathfinder。
 *   ④ "到位判据：水平进格（≤ 0.5）且头在水面之上"
 *      → 最终成功必须同时满足这两条，阈值取自下面两个常量。
 *   ⑤ "00 §4 的'脚位 = 面位 + 1'只对实心面成立，浮在水里不适用"
 *      → 这里**不比 y 高度**，只用"水平 ≤ 0.5 + 头在水面上"。
 *
 * 为什么接近和上浮要拆开：连续跨水时，进入目标格的那一刻通常还在水下。
 * 如果继续按前进等 `headAboveWater`，1 格宽的目标会被直接游穿；随后 8 秒一直加速，
 * 实测能从 x≈5998 漂到 x≈6025。因此进入目标格就立即松开前进，只用 jump 原地上浮。
 * 若残余速度把角色带出格，则在剩余时间内重新朝格心做有界修正；越界/远离时先停前进，
 * 既不放宽 0.5 判据，也不把"后来重规划到岸"伪装成成功。
 */
import Vec3 from 'vec3';
import { ok, fail } from './contract.js';
import { holdKey } from './atom_input_move.js';
import { lookAtPoint } from './atom_input_mouse.js';

/** 水平到位阈值（05 末节："水平进格（≤ 0.5）"）。 */
export const SWIM_ARRIVE_XZ = 0.5;

/** 接近阶段检查得比默认 100ms 更勤，避免高速穿过 1 格宽目标。 */
const SWIM_APPROACH_POLL_MS = 20;

/** 成功阈值仍是 0.5；接近阶段收紧到 0.2，避免停在格边让下一步误判 0.8 内已到岸。 */
const SWIM_APPROACH_XZ = 0.2;

/** 最近点进入「到位阈值 + 0.75」后，距离反而变大就判定冲过头，立即松开前进。 */
const SWIM_OVERSHOOT_WINDOW_XZ = SWIM_ARRIVE_XZ + 0.75;
const SWIM_OVERSHOOT_DELTA_XZ = 0.1;

/** 硬上限：无论起点如何，swimStep 都不允许把角色送到目标格心 2.5 格以外。 */
const SWIM_MAX_TARGET_DRIFT_XZ = 2.5;

/**
 * 头是否在水面之上。
 *
 * 判据用一个**常量近似**：脚位 y + 1.0（脚在水面下一点点时，头仍高出水面）。
 * ⚠️ 不假装这是引擎给的精确值：prismarine 没暴露"头 vs 水面"的直接读数，
 * 这里读的是"脚所在格是不是水"+"上方格是不是空气"，两者都成立就算头在水面上。
 */
function headAboveWater(bot) {
    const p = bot?.entity?.position;
    if (!p) return false;
    const feetY = Math.floor(p.y);
    const at = (dy) => bot.blockAt?.(new Vec3(Math.floor(p.x), feetY + dy, Math.floor(p.z)), false)?.name ?? null;
    const feet = at(0);
    const below = at(-1);
    const head = at(1);
    const isWater = (n) => typeof n === 'string' && /water/.test(n);
    const isAir = (n) => n == null || n === 'air' || n === 'cave_air' || n === 'void_air';
    // 脚在水里/水面、头那格是空气 → 头在水面上
    // 站在水面格上时，水在**脚下一格**，脚位本身是空气；不能只看脚位。
    return (isWater(feet) || isWater(below) || isWater(head)) && isAir(head);
}

/**
 * 朝相邻那格水面游一步。
 *
 * @param {object} cell {pos:{x,y,z}} 或 Vec3 —— **目标水面格**（不是方向）
 * @param {object} opts { timeoutMs = 8000 }
 * @returns ActionResult
 *   ok        → data: { cell, from, to, costMs }
 *   NO_TARGET 目标格无效 / 那格不是水 / 超出同格或水平 8-neighbor —— 与 BLOCKED 的区别：BLOCKED 是"要做但做不成"，
 *             这里是"给错了地方"（本动作只处理水面）
 *   TIMEOUT   在时限内没能在目标格内浮上水面 / 转向失败 / 当前位置不可用 —— 与 BLOCKED 的区别：
 *             BLOCKED 是"立刻做不了"（被挡住），TIMEOUT 是"一直在尝试但没到"
 *   INTERRUPTED 被取消
 *
 * 注意：本动作**不判断该不该游**（A6：不做前置判断），也不管落点安全（那是 executor 的落点检查）。
 */
export async function swimStep(bot, cell, opts = {}) {
    const { timeoutMs = 8000 } = opts;
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    if (bot?.interrupt_code) return fail('INTERRUPTED', '被取消了');

    const raw = cell?.pos ?? cell;
    if (!raw || !Number.isFinite(raw.x) || !Number.isFinite(raw.y) || !Number.isFinite(raw.z)) {
        return fail('NO_TARGET', '目标格无效');
    }
    const target = { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
    const p0 = bot.entity?.position;
    if (!p0 || !Number.isFinite(p0.x) || !Number.isFinite(p0.y) || !Number.isFinite(p0.z)) {
        return fail('TIMEOUT', '读不到当前脚位，无法确认目标是否相邻', {
            cell: target,
            reason: 'no-position',
            costMs: Date.now() - t0,
        });
    }
    const feetCell = { x: Math.floor(p0.x), y: Math.floor(p0.y), z: Math.floor(p0.z) };
    const dxSteps = Math.abs(target.x - feetCell.x);
    const dzSteps = Math.abs(target.z - feetCell.z);
    const chebyshevSteps = Math.max(dxSteps, dzSteps);
    if (chebyshevSteps > 1) {
        return fail('NO_TARGET', `目标超出同一格或水平 8-neighbor（Chebyshev 距离=${chebyshevSteps}）`, {
            cell: target, feetCell, dxSteps, dzSteps, chebyshevSteps,
        });
    }
    const from = { x: p0.x, y: p0.y, z: p0.z };

    const blk = bot.blockAt?.(new Vec3(target.x, target.y, target.z), false);
    // 目标格必须是水（05：swim 只走 T.WATER 的边）。读不到方块就不拦（未加载时不该误判）
    if (blk && !/water/.test(blk.name)) {
        return fail('NO_TARGET', `目标格不是水面（${blk.name}）`, { block: blk.name, cell: target, feetCell });
    }
    const cx = target.x + 0.5;
    const cz = target.z + 0.5;
    const horizontalDistance = (p) => p ? Math.hypot(p.x - cx, p.z - cz) : Infinity;
    const inTarget = (p) => horizontalDistance(p) <= SWIM_ARRIVE_XZ;
    const atTargetSurface = (p) => p != null && inTarget(p) && headAboveWater(bot);
    const maxDriftXZ = SWIM_MAX_TARGET_DRIFT_XZ;

    const sampleTo = () => {
        const p = bot.entity?.position;
        return p ? { x: p.x, y: p.y, z: p.z } : null;
    };
    const success = () => {
        const to = sampleTo();
        return ok({ cell: target, from, to, costMs: Date.now() - t0 });
    };
    const timeout = (reason = 'not-arrived') => {
        const p1 = bot.entity?.position;
        const to = sampleTo();
        const inCell = p1 ? inTarget(p1) : false;
        const atSurface = p1 ? headAboveWater(bot) : false;
        const costMs = Date.now() - t0;
        return fail('TIMEOUT', `游了 ${costMs}ms 没在目标格内浮上水面（进格=${inCell}，头出水面=${atSurface}）`, {
            cell: target, from, to, inCell, atSurface, costMs, reason,
        });
    };
    const remainingMs = () => Math.max(0, deadline - Date.now());

    // 已在目标格且已出水时，不制造多余输入，直接成功。
    if (atTargetSurface(p0)) return success();

    while (remainingMs() > 0) {
        if (bot?.interrupt_code) return fail('INTERRUPTED', '被取消了');

        const p = bot.entity?.position;
        if (!p) return timeout('no-position');
        if (atTargetSurface(p)) return success();

        const dist = horizontalDistance(p);
        if (dist > maxDriftXZ) return timeout('drift-limit');

        if (!inTarget(p)) {
            // 朝格心水平转头。修正时若已经冲过头，这次转向会自然朝回游。
            const eyeY = p.y + 1.0;
            const looked = await lookAtPoint(bot, { x: cx, y: eyeY, z: cz }, { force: true });
            if (!looked.ok) {
                if (looked.code === 'INTERRUPTED') return looked;
                return fail('TIMEOUT', `转向失败：${looked.message ?? looked.code ?? '未知错误'}`, {
                    cell: target,
                    from,
                    to: sampleTo(),
                    reason: 'look-failed',
                    lookCode: looked.code ?? 'INTERNAL',
                    lookMessage: looked.message ?? '',
                    lookData: looked.data ?? null,
                    costMs: Date.now() - t0,
                });
            }

            let closest = dist;
            let stoppedForOvershoot = false;
            const approach = await holdKey(bot, ['forward', 'jump'], {
                until: () => {
                    const q = bot.entity?.position;
                    if (!q) return false;
                    const qDist = horizontalDistance(q);
                    // 进格后继续向格心收一点再停前进；上浮留到下一阶段。
                    if (qDist <= SWIM_APPROACH_XZ) return true;
                    if (qDist > maxDriftXZ) return true;
                    if (qDist <= SWIM_OVERSHOOT_WINDOW_XZ && qDist > closest + SWIM_OVERSHOOT_DELTA_XZ) {
                        stoppedForOvershoot = true;
                        return true;
                    }
                    closest = Math.min(closest, qDist);
                    return false;
                },
                timeout: remainingMs(),
                intervalMs: SWIM_APPROACH_POLL_MS,
            });

            if (!approach.ok && approach.code === 'INTERRUPTED') {
                return fail('INTERRUPTED', '被取消了', { cell: target });
            }
            if (!approach.ok) return timeout('approach-timeout');

            if (stoppedForOvershoot) continue;
        }

        const pInCell = bot.entity?.position;
        if (!pInCell || !inTarget(pInCell)) continue;

        // 进格后只按 jump：水平残余速度会很快被水的阻尼吃掉，原地浮到水面。
        let leftTarget = false;
        const surfaced = await holdKey(bot, 'jump', {
            until: () => {
                const q = bot.entity?.position;
                if (!q) return false;
                if (atTargetSurface(q)) return true;
                if (!inTarget(q)) {
                    leftTarget = true;
                    return true;
                }
                return false;
            },
            timeout: remainingMs(),
            intervalMs: SWIM_APPROACH_POLL_MS,
        });

        if (!surfaced.ok && surfaced.code === 'INTERRUPTED') {
            return fail('INTERRUPTED', '被取消了', { cell: target });
        }
        if (!surfaced.ok) return timeout('surface-timeout');

        if (!leftTarget && atTargetSurface(bot.entity?.position)) return success();
        // 残余速度把角色带出格：回到循环，在剩余预算内朝格心做一次有界修正。
    }

    return timeout();
}
