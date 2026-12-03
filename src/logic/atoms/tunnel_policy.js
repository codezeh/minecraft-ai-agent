/**
 * Pure tunnel policy: plain positions/snapshots in, plain decisions out.
 * Real block access and all dig/move/jump side effects belong to the agent adapter.
 */
import { isDiggableSnapshot } from './dig_policy.js';

const AIRISH = new Set(['air', 'cave_air', 'void_air']);
const FORBIDDEN = /^(bedrock|water|lava|barrier|command_block|end_portal|end_portal_frame|nether_portal|obsidian|crying_obsidian|reinforced_deepslate)$/;
const LIQUID = /^(water|lava|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;
const MAX_DIG_PER_STEP = 3;

function isLiquid(block) {
    return !!block && LIQUID.test(block.name);
}

/**
 * Build a safe-zone box from a plain center position.
 *
 * @param {{x:number,y:number,z:number}} center
 * @param {{radius?:number,up?:number,down?:number}} opts
 * @returns {{ok:true,x0:number,x1:number,y0:number,y1:number,z0:number,z1:number}}
 */
export function computeSafeZoneFromCenter(center, opts = {}) {
    const { radius = 4, up = 3, down = 3 } = opts;
    const x = Math.floor(center.x), y = Math.floor(center.y), z = Math.floor(center.z);
    return {
        ok: true,
        x0: x - radius, x1: x + radius,
        y0: y - down, y1: y + up,
        z0: z - radius, z1: z + radius,
    };
}

/** Whether a position is inside a safe-zone box. */
export function inSafeZone(zone, pos) {
    if (!zone || !pos) return false;
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    return x >= zone.x0 && x <= zone.x1
        && y >= zone.y0 && y <= zone.y1
        && z >= zone.z0 && z <= zone.z1;
}

/**
 * Check one horizontal/upward tunnel step without mutating the world.
 *
 * Check order is part of the contract: zone, feet/head data, diggability, max
 * dig count, current support for upward digs, target floor, then liquid risk.
 *
 * @param {object} input
 * @param {{x:number,y:number,z:number}} input.from
 * @param {{dx:number,dz:number,dy?:number}} input.dir
 * @param {object|null} [input.zone]
 * @param {boolean} [input.allowFall]
 * @param {(x:number,y:number,z:number)=>object|null} input.readBlock
 * @returns {{ok:true,dig:Array<{x:number,y:number,z:number,name:string}>,to:{x:number,y:number,z:number},floor:string}
 *          | {ok:false,code:string,why:string}}
 */
export function checkTunnelStep({
    from,
    dir,
    zone = null,
    allowFall = false,
    readBlock,
}) {
    const fx = Math.floor(from.x), fy = Math.floor(from.y), fz = Math.floor(from.z);
    const dy = dir.dy ?? 0;
    const tx = fx + dir.dx, ty = fy + dy, tz = fz + dir.dz;

    if (zone && !inSafeZone(zone, { x: tx, y: ty, z: tz })) {
        return { ok: false, code: 'OUT_OF_ZONE', why: `(${tx},${ty},${tz}) 出了安全范围` };
    }

    const feetB = readBlock(tx, ty, tz);
    const headB = readBlock(tx, ty + 1, tz);
    if (!feetB || !headB) {
        return { ok: false, code: 'NO_DATA', why: `(${tx},${ty},${tz}) 还没加载，看不到方块` };
    }

    const dig = [];
    for (const [b, yy, label] of [[feetB, ty, '脚'], [headB, ty + 1, '头']]) {
        if (AIRISH.has(b.name)) continue;
        if (FORBIDDEN.test(b.name) || isLiquid(b)) {
            return { ok: false, code: 'BLOCKED', why: `${label}位是 ${b.name}，不能挖` };
        }
        if (!isDiggableSnapshot(b)) {
            return { ok: false, code: 'NO_TOOL', why: `${label}位 ${b.name} 挖不动` };
        }
        dig.push({ x: tx, y: yy, z: tz, name: b.name });
    }
    if (dig.length > MAX_DIG_PER_STEP) {
        return { ok: false, code: 'TOO_MUCH', why: `一步要挖 ${dig.length} 格，超过上限` };
    }

    const digUp = dy > 0;
    const curFloor = readBlock(fx, fy - 1, fz);
    if (!curFloor) {
        return { ok: false, code: 'NO_DATA', why: `脚下 (${fx},${fy - 1},${fz}) 读不到` };
    }
    if (digUp && AIRISH.has(curFloor.name)) {
        return { ok: false, code: 'NO_FLOOR', why: `我脚下 (${fx},${fy - 1},${fz}) 是空的，没地方起跳` };
    }

    const supportX = tx;
    const supportY = ty - 1;
    const supportZ = tz;
    const floorB = readBlock(supportX, supportY, supportZ);
    if (!floorB) {
        return { ok: false, code: 'NO_DATA', why: `(${supportX},${supportY},${supportZ}) 落脚点读不到` };
    }
    const floorSolid = !AIRISH.has(floorB.name) && !isLiquid(floorB);
    if (!floorSolid && !allowFall) {
        return { ok: false, code: 'NO_FLOOR', why: `(${tx},${ty},${tz}) 下方是 ${floorB.name}，站不住` };
    }

    const risky = [
        [tx + 1, ty, tz], [tx - 1, ty, tz], [tx, ty, tz + 1], [tx, ty, tz - 1],
        [tx, ty + 2, tz],
        [tx + 1, ty + 1, tz], [tx - 1, ty + 1, tz], [tx, ty + 1, tz + 1], [tx, ty + 1, tz - 1],
    ];
    for (const [x, y, z] of risky) {
        const block = readBlock(x, y, z);
        if (block && LIQUID.test(block.name)) {
            return { ok: false, code: 'LIQUID_RISK', why: `(${x},${y},${z}) 有 ${block.name}，挖了会灌进来` };
        }
    }

    return { ok: true, dig, to: { x: tx, y: ty, z: tz }, floor: floorB.name };
}

/**
 * Find dry climb columns around `from`, ranked by distance to target and self.
 *
 * @param {object} input
 * @param {{x:number,y:number,z:number}} input.from
 * @param {{x:number,z:number}} input.target
 * @param {number} [input.radius]
 * @param {number|null} [input.upTo]
 * @param {number} [input.maxCandidates]
 * @param {(x:number,y:number,z:number)=>object|null} input.readBlock
 * @returns {{ok:true,candidates:Array<{x:number,z:number,score:number,dToTarget:number,dToMe:number}>}
 *          | {ok:false,code:string,why:string}}
 */
export function findDryClimbColumnFrom({
    from,
    target,
    radius = 6,
    upTo = null,
    maxCandidates = 8,
    readBlock,
}) {
    const fx = Math.floor(from.x), fy = Math.floor(from.y), fz = Math.floor(from.z);
    const topY = Number.isFinite(upTo) ? Math.floor(upTo) : fy + 8;

    if (!Number.isFinite(target?.x) || !Number.isFinite(target?.z)) {
        return { ok: false, code: 'NO_TARGET', why: '目标水平位置无效' };
    }

    const out = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            if (dx === 0 && dz === 0) continue;
            const cx = fx + dx, cz = fz + dz;

            let wet = false, hasFloor = false, unknown = false;
            const floorB = readBlock(cx, fy - 1, cz);
            if (!floorB) {
                unknown = true;
            } else if (!AIRISH.has(floorB.name) && !LIQUID.test(floorB.name)) {
                hasFloor = true;
            }

            if (unknown) continue;
            for (let y = fy; y <= topY; y++) {
                const block = readBlock(cx, y, cz);
                if (!block) {
                    unknown = true;
                    break;
                }
                if (LIQUID.test(block.name)) {
                    wet = true;
                    break;
                }
            }
            if (unknown || wet || !hasFloor) continue;

            const dToTarget = Math.hypot(cx - target.x, cz - target.z);
            const dToMe = Math.hypot(dx, dz);
            const score = dToTarget + dToMe * 0.5;
            out.push({ x: cx, z: cz, score, dToTarget, dToMe });
        }
    }

    if (!out.length) {
        return { ok: false, code: 'NO_REACH', why: `${radius} 格内没有干燥的可爬列（到处都是水）` };
    }
    out.sort((a, b) => a.score - b.score);
    return { ok: true, candidates: out.slice(0, maxCandidates) };
}
