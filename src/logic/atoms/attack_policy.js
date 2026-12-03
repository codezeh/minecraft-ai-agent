/**
 * Pure attack policy: plain entity/cooldown facts in, plain decisions out.
 * Bot-bound target lookup and attack side effects belong to the agent adapter.
 */

export const ATTACK_COOLDOWN_MS = 625;

const NOT_ATTACKABLE_TYPES = new Set([
    'player', 'armor_stand', 'item', 'experience_orb', 'arrow', 'snowball',
    'boat', 'minecart', 'tnt', 'falling_block', 'end_crystal', 'fireball',
    'area_effect_cloud', 'item_frame', 'painting', 'leash_knot',
]);

const LIVING_TYPES = new Set(['hostile', 'animal', 'passive', 'mob', 'water_creature', 'ambient']);

export function isAttackableSnapshot(entity) {
    if (!entity || entity.isValid === false) return false;
    const type = entity.type;
    if (!type) return false;
    if (NOT_ATTACKABLE_TYPES.has(type)) return false;
    if (LIVING_TYPES.has(type)) return true;
    return entity.health != null;
}

export function cooldownRemaining(lastAttackAt, now = Date.now(), cooldownMs = ATTACK_COOLDOWN_MS) {
    const last = Number(lastAttackAt ?? 0);
    const remaining = cooldownMs - (now - last);
    return remaining > 0 ? remaining : 0;
}
