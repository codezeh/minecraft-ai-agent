/**
 * Pure dig policy: plain block/inventory facts in, plain decision out.
 * Bot-bound reads and harvestability computation belong to the agent adapter.
 */
const UNDIGGABLE = new Set(['bedrock', 'water', 'lava', 'air', 'cave_air', 'void_air']);

export function isDiggableSnapshot(block) {
    if (!block) return false;
    const name = String(block.name ?? '');
    if (UNDIGGABLE.has(name)) return false;
    if (name.endsWith('_water') || name.endsWith('_lava')) return false;
    return block.diggable !== false;
}

export function canDigFromSnapshot(snapshot = {}) {
    const { block = null, health, inventoryReadable = false, items = [] } = snapshot;
    if (!block) return { can: false, why: 'no-target' };
    if (!isDiggableSnapshot(block)) return { can: false, why: 'not-diggable' };

    const harvestTools = block.harvestTools;
    const requiresTool = harvestTools != null
        && (typeof harvestTools !== 'object' || Object.keys(harvestTools).length > 0);
    if (!requiresTool) return { can: true, why: 'ok' };
    if (!inventoryReadable || Number(health ?? 20) <= 0) return { can: false, why: 'unreadable' };

    for (const item of items) {
        if (!item?.name) continue;
        const maxDurability = item.maxDurability ?? 0;
        const durabilityUsed = item.durabilityUsed ?? 0;
        if (maxDurability && !(maxDurability - durabilityUsed > 2)) continue;
        if (item.harvestable === true) return { can: true, why: 'ok' };
    }

    return { can: false, why: 'no-tool' };
}
