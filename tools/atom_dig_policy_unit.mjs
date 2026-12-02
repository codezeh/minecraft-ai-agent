/**
 * W5.2a Task 1 baseline + Task 2 pure policy:
 * freeze current agent behavior and prove the plain snapshot policy matches it.
 */
import { makeFakeBot, worldOf, realRegistry } from './fixtures/fake_bot.mjs';
import { isDiggable, canDigReason } from '../src/agent/library/act_dig.js';
import { isDiggableSnapshot, canDigFromSnapshot } from '../src/logic/atoms/dig_policy.js';

const REG = realRegistry();
const PICKAXE_TYPE = REG.itemsByName.iron_pickaxe.id;
const SHOVEL_TYPE = REG.itemsByName.iron_shovel.id;

let pass = 0;
let fail = 0;

function show(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function passCase(name, evidence) {
    pass++;
    console.log(`PASS ${name} -> ${evidence}`);
}

function failCase(name, expected, actual) {
    fail++;
    console.log(`FAIL ${name} -> expected ${show(expected)}, got ${show(actual)}`);
}

function checkBoolean(name, actual, expected) {
    if (actual === expected) {
        passCase(name, String(actual));
    } else {
        failCase(name, expected, actual);
    }
}

function checkNumber(name, actual, expected) {
    if (actual === expected) {
        passCase(name, String(actual));
    } else {
        failCase(name, expected, actual);
    }
}

function checkDecision(name, actual, expected) {
    const same = actual?.can === expected.can && actual?.why === expected.why;
    if (same) {
        passCase(name, show(actual));
    } else {
        failCase(name, expected, actual);
    }
}

function checkParity(name, pureActual, agentActual) {
    const same = pureActual?.can === agentActual?.can && pureActual?.why === agentActual?.why;
    if (same) {
        passCase(`${name} parity`, show(pureActual));
    } else {
        failCase(`${name} parity`, agentActual, pureActual);
    }
}

/** Minimal plain block view backed by the real registry, suitable for canDigReason. */
function blockSpec(name, overrides = {}) {
    const def = REG.blocksByName[name];
    if (!def) throw new Error(`unknown block in test fixture: ${name}`);
    const spec = {
        name,
        diggable: def.diggable,
    };
    if (def.harvestTools) spec.harvestTools = { ...def.harvestTools };
    return { ...spec, ...overrides };
}

/** Strip adapter-only methods so only serializable block facts enter the policy. */
function plainBlock(block) {
    if (!block) return null;
    const snapshot = {
        name: block.name,
        diggable: block.diggable,
    };
    if (block.harvestTools != null) snapshot.harvestTools = { ...block.harvestTools };
    return snapshot;
}

function item(name, type, maxDurability, durabilityUsed) {
    return { name, type, maxDurability, durabilityUsed };
}

/** Expected plain snapshot, written explicitly so the test cannot mirror adapter code. */
function snapshotOf(block, overrides = {}) {
    return {
        block: plainBlock(block),
        health: 20,
        inventoryReadable: true,
        items: [],
        ...overrides,
    };
}

function snapshotItem(name, type, harvestable, maxDurability = 0, durabilityUsed = 0) {
    return { name, type, harvestable, maxDurability, durabilityUsed };
}

function checkSnapshotDecision(name, snapshot, expected) {
    checkDecision(name, canDigFromSnapshot(snapshot), expected);
}

function checkAdapterCase(name, bot, block, expectedSnapshot, expectedDecision) {
    const agentActual = canDigReason(bot, block);
    const pureActual = canDigFromSnapshot(expectedSnapshot);
    checkDecision(`${name} baseline`, agentActual, expectedDecision);
    checkDecision(`${name} snapshot`, pureActual, expectedDecision);
    checkParity(name, pureActual, agentActual);
}

function checkDiggableCase(name, block, expected) {
    const agentActual = isDiggable(block);
    const pureActual = isDiggableSnapshot(plainBlock(block));
    checkBoolean(`${name} baseline`, agentActual, expected);
    checkBoolean(`${name} snapshot`, pureActual, expected);
    checkBoolean(`${name} parity`, pureActual, agentActual);
}

// Use the shared world fixture for direct isDiggable cases.
const worldBot = makeFakeBot({
    registry: REG,
    world: worldOf([
        [0, 64, 0, 'air'],
        [0, 65, 0, 'bedrock'],
        [0, 66, 0, 'oak_log'],
        [0, 67, 0, 'stone'],
    ]),
});

console.log('--- isDiggable / isDiggableSnapshot ---');
checkBoolean('isDiggable reuses isDiggableSnapshot', isDiggable === isDiggableSnapshot, true);
checkDiggableCase('null', null, false);
checkDiggableCase('air', worldBot.getBlock(0, 64, 0), false);
checkDiggableCase('bedrock', worldBot.getBlock(0, 65, 0), false);
checkDiggableCase('oak_log', worldBot.getBlock(0, 66, 0), true);
checkDiggableCase('stone', worldBot.getBlock(0, 67, 0), true);
checkDiggableCase('barrier: non-special diggable=false', blockSpec('barrier'), false);
checkDiggableCase('water', { name: 'water', diggable: true }, false);
checkDiggableCase('lava', { name: 'lava', diggable: true }, false);
checkDiggableCase('suffix _water', { name: 'test_water', diggable: true }, false);
checkDiggableCase('suffix _lava', { name: 'test_lava', diggable: true }, false);

console.log('--- canDigReason / canDigFromSnapshot parity ---');

const stone = blockSpec('stone');
const oakLog = blockSpec('oak_log');
const canHarvestStone = blockSpec('stone', {
    // Deliberately disagree with harvestTools so this pair fails if the
    // adapter ignores block.canHarvest and falls back to the table.
    harvestTools: { [SHOVEL_TYPE]: true },
    canHarvest: (id) => id === PICKAXE_TYPE,
});
const pickaxe = item('iron_pickaxe', PICKAXE_TYPE, 250, 0);
const wornPickaxe = item('iron_pickaxe', PICKAXE_TYPE, 250, 249);
const shovel = item('iron_shovel', SHOVEL_TYPE, 250, 0);
const pickaxeSnapshot = snapshotItem('iron_pickaxe', PICKAXE_TYPE, true, 250, 0);
const wornPickaxeSnapshot = snapshotItem('iron_pickaxe', PICKAXE_TYPE, true, 250, 249);
const shovelSnapshot = snapshotItem('iron_shovel', SHOVEL_TYPE, false, 250, 0);

const cases = [
    {
        name: 'canDigReason(null)',
        block: null,
        snapshot: snapshotOf(null),
        expected: { can: false, why: 'no-target' },
    },
    {
        name: 'canDigReason(air)',
        block: blockSpec('air'),
        snapshot: snapshotOf(blockSpec('air')),
        expected: { can: false, why: 'not-diggable' },
    },
    {
        name: 'canDigReason(bedrock)',
        block: blockSpec('bedrock'),
        snapshot: snapshotOf(blockSpec('bedrock')),
        expected: { can: false, why: 'not-diggable' },
    },
    {
        name: 'canDigReason(oak_log bare hand)',
        block: oakLog,
        snapshot: snapshotOf(oakLog),
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone no readable inventory)',
        block: stone,
        stubs: { inventory: null },
        snapshot: snapshotOf(stone, { inventoryReadable: false }),
        expected: { can: false, why: 'unreadable' },
    },
    {
        name: 'canDigReason(stone health <= 0)',
        block: stone,
        items: [pickaxe],
        stubs: { health: 0 },
        snapshot: snapshotOf(stone, { health: 0, items: [pickaxeSnapshot] }),
        expected: { can: false, why: 'unreadable' },
    },
    {
        name: 'canDigReason(stone null health correct tool)',
        block: stone,
        items: [pickaxe],
        stubs: { health: null },
        snapshot: snapshotOf(stone, { health: null, items: [pickaxeSnapshot] }),
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone positive health correct tool)',
        block: stone,
        items: [pickaxe],
        stubs: { health: 1 },
        snapshot: snapshotOf(stone, { health: 1, items: [pickaxeSnapshot] }),
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone worn pickaxe)',
        block: stone,
        items: [wornPickaxe],
        snapshot: snapshotOf(stone, { items: [wornPickaxeSnapshot] }),
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone wrong tool)',
        block: stone,
        items: [shovel],
        snapshot: snapshotOf(stone, { items: [shovelSnapshot] }),
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone canHarvest path correct pickaxe)',
        block: canHarvestStone,
        items: [pickaxe],
        snapshot: snapshotOf(canHarvestStone, { items: [pickaxeSnapshot] }),
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone canHarvest path wrong shovel)',
        block: canHarvestStone,
        items: [shovel],
        snapshot: snapshotOf(canHarvestStone, { items: [shovelSnapshot] }),
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone no tool)',
        block: stone,
        snapshot: snapshotOf(stone),
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone correct tool)',
        block: stone,
        items: [pickaxe],
        snapshot: snapshotOf(stone, { items: [pickaxeSnapshot] }),
        expected: { can: true, why: 'ok' },
    },
];

for (const testCase of cases) {
    const bot = makeFakeBot({
        registry: REG,
        items: testCase.items ?? [],
        stubs: testCase.stubs ?? {},
    });
    checkAdapterCase(testCase.name, bot, testCase.block, testCase.snapshot, testCase.expected);
}

console.log('--- adapter snapshot builder ---');

let bareHandInventoryReads = 0;
const bareHandBuilderBot = makeFakeBot({
    registry: REG,
    stubs: {
        inventory: {
            items: () => {
                bareHandInventoryReads += 1;
                return [];
            },
        },
    },
});
checkAdapterCase(
    'canDigReason(bare-hand builds inventory snapshot)',
    bareHandBuilderBot,
    oakLog,
    snapshotOf(oakLog),
    { can: true, why: 'ok' },
);
checkNumber(
    'canDigReason(bare-hand inventory reads',
    bareHandInventoryReads,
    1,
);

const nameOnlyPickaxeBot = makeFakeBot({
    registry: REG,
    items: [{ name: 'iron_pickaxe', maxDurability: 250, durabilityUsed: 0 }],
});
checkAdapterCase(
    'canDigReason(name-only pickaxe resolves registry id)',
    nameOnlyPickaxeBot,
    stone,
    snapshotOf(stone, { items: [pickaxeSnapshot] }),
    { can: true, why: 'ok' },
);

const finiteTypeWinsBot = makeFakeBot({
    registry: REG,
    items: [{
        name: 'iron_shovel',
        type: PICKAXE_TYPE,
        maxDurability: 250,
        durabilityUsed: 0,
    }],
});
checkAdapterCase(
    'canDigReason(finite item.type wins over registry name)',
    finiteTypeWinsBot,
    stone,
    snapshotOf(stone, {
        items: [snapshotItem('iron_shovel', PICKAXE_TYPE, true, 250, 0)],
    }),
    { can: true, why: 'ok' },
);

const registryTypeBot = {
    health: 20,
    registry: { itemsByName: { iron_pickaxe: { type: PICKAXE_TYPE } } },
    inventory: {
        items: () => [{ name: 'iron_pickaxe', maxDurability: 250, durabilityUsed: 0 }],
    },
};
checkAdapterCase(
    'canDigReason(name-only pickaxe resolves registry type)',
    registryTypeBot,
    stone,
    snapshotOf(stone, { items: [pickaxeSnapshot] }),
    { can: true, why: 'ok' },
);

const unknownItemBot = makeFakeBot({
    registry: REG,
    items: [{ name: 'definitely_unknown_item', maxDurability: 0, durabilityUsed: 0 }],
});
checkAdapterCase(
    'canDigReason(unknown item id stays unknown)',
    unknownItemBot,
    stone,
    snapshotOf(stone, {
        items: [snapshotItem('definitely_unknown_item', null, null)],
    }),
    { can: false, why: 'no-tool' },
);

const throwingItemsBot = {
    health: 20,
    registry: REG,
    inventory: { items: () => { throw new Error('inventory unavailable'); } },
};
checkAdapterCase(
    'canDigReason(items throws -> unreadable snapshot)',
    throwingItemsBot,
    stone,
    snapshotOf(stone, { inventoryReadable: false }),
    { can: false, why: 'unreadable' },
);

const nullItemsBot = {
    health: 20,
    registry: REG,
    inventory: { items: () => null },
};
checkAdapterCase(
    'canDigReason(items returns null -> unreadable snapshot)',
    nullItemsBot,
    stone,
    snapshotOf(stone, { inventoryReadable: false }),
    { can: false, why: 'unreadable' },
);

const throwingCanHarvestBlock = blockSpec('stone', {
    harvestTools: { [PICKAXE_TYPE]: true },
    canHarvest: () => { throw new Error('block method unavailable'); },
});
const throwingCanHarvestBot = makeFakeBot({ registry: REG, items: [pickaxe] });
checkAdapterCase(
    'canDigReason(canHarvest throws -> harvestTools fallback)',
    throwingCanHarvestBot,
    throwingCanHarvestBlock,
    snapshotOf(throwingCanHarvestBlock, { items: [pickaxeSnapshot] }),
    { can: true, why: 'ok' },
);

console.log('--- canDigFromSnapshot edge cases ---');

const plainStone = plainBlock(stone);
const usablePickaxe = {
    name: 'iron_pickaxe',
    type: PICKAXE_TYPE,
    maxDurability: 250,
    durabilityUsed: 0,
    harvestable: true,
};

checkSnapshotDecision(
    'bare-hand bypass ignores unreadable inventory and health',
    { block: plainBlock(oakLog), health: 0, inventoryReadable: false, items: [] },
    { can: true, why: 'ok' },
);
checkSnapshotDecision(
    'empty harvestTools bypasses tool checks',
    { block: { ...plainStone, harvestTools: {} }, health: 0, inventoryReadable: false, items: [] },
    { can: true, why: 'ok' },
);
checkSnapshotDecision(
    'required tool with unreadable inventory',
    { block: plainStone, health: 20, inventoryReadable: false, items: [usablePickaxe] },
    { can: false, why: 'unreadable' },
);
checkSnapshotDecision(
    'required tool at zero health',
    { block: plainStone, health: 0, inventoryReadable: true, items: [usablePickaxe] },
    { can: false, why: 'unreadable' },
);
checkSnapshotDecision(
    'missing harvestable is not a tool',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ name: 'iron_pickaxe', type: PICKAXE_TYPE, maxDurability: 250, durabilityUsed: 0 }],
    },
    { can: false, why: 'no-tool' },
);
checkSnapshotDecision(
    'harvestable=false is not a tool',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ ...usablePickaxe, harvestable: false }],
    },
    { can: false, why: 'no-tool' },
);
checkSnapshotDecision(
    'truthy non-boolean harvestable is not a tool',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ ...usablePickaxe, harvestable: 'true' }],
    },
    { can: false, why: 'no-tool' },
);
checkSnapshotDecision(
    'tool with two durability remaining is not usable',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ ...usablePickaxe, durabilityUsed: 248 }],
    },
    { can: false, why: 'no-tool' },
);
checkSnapshotDecision(
    'tool with three durability remaining is usable',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ ...usablePickaxe, durabilityUsed: 247 }],
    },
    { can: true, why: 'ok' },
);
checkSnapshotDecision(
    'harvestable tool without a name is not usable',
    {
        block: plainStone,
        health: 20,
        inventoryReadable: true,
        items: [{ ...usablePickaxe, name: '' }],
    },
    { can: false, why: 'no-tool' },
);

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
