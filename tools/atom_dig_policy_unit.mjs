/**
 * W5.2a Task 1 baseline: freeze current dig policy behavior.
 *
 * This intentionally tests the agent exports directly. No production code or
 * future logic module is imported here.
 */
import { makeFakeBot, worldOf, realRegistry } from './fixtures/fake_bot.mjs';
import { isDiggable, canDigReason } from '../src/agent/library/act_dig.js';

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

function checkDecision(name, actual, expected) {
    const same = actual?.can === expected.can && actual?.why === expected.why;
    if (same) {
        passCase(name, show(actual));
    } else {
        failCase(name, expected, actual);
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

function item(name, type, maxDurability, durabilityUsed) {
    return { name, type, maxDurability, durabilityUsed };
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

console.log('--- isDiggable ---');
checkBoolean('isDiggable(null)', isDiggable(null), false);
checkBoolean('isDiggable(air)', isDiggable(worldBot.getBlock(0, 64, 0)), false);
checkBoolean('isDiggable(bedrock)', isDiggable(worldBot.getBlock(0, 65, 0)), false);
checkBoolean('isDiggable(oak_log)', isDiggable(worldBot.getBlock(0, 66, 0)), true);
checkBoolean('isDiggable(stone)', isDiggable(worldBot.getBlock(0, 67, 0)), true);
checkBoolean('isDiggable(barrier: non-special diggable=false)', isDiggable(blockSpec('barrier')), false);

console.log('--- canDigReason ---');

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

const cases = [
    {
        name: 'canDigReason(null)',
        block: null,
        expected: { can: false, why: 'no-target' },
    },
    {
        name: 'canDigReason(air)',
        block: blockSpec('air'),
        expected: { can: false, why: 'not-diggable' },
    },
    {
        name: 'canDigReason(bedrock)',
        block: blockSpec('bedrock'),
        expected: { can: false, why: 'not-diggable' },
    },
    {
        name: 'canDigReason(oak_log bare hand)',
        block: oakLog,
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone no readable inventory)',
        block: stone,
        stubs: { inventory: null },
        expected: { can: false, why: 'unreadable' },
    },
    {
        name: 'canDigReason(stone health <= 0)',
        block: stone,
        items: [pickaxe],
        stubs: { health: 0 },
        expected: { can: false, why: 'unreadable' },
    },
    {
        name: 'canDigReason(stone worn pickaxe)',
        block: stone,
        items: [wornPickaxe],
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone wrong tool)',
        block: stone,
        items: [shovel],
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone canHarvest path correct pickaxe)',
        block: canHarvestStone,
        items: [pickaxe],
        expected: { can: true, why: 'ok' },
    },
    {
        name: 'canDigReason(stone canHarvest path wrong shovel)',
        block: canHarvestStone,
        items: [shovel],
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone no tool)',
        block: stone,
        expected: { can: false, why: 'no-tool' },
    },
    {
        name: 'canDigReason(stone correct tool)',
        block: stone,
        items: [pickaxe],
        expected: { can: true, why: 'ok' },
    },
];

for (const testCase of cases) {
    const bot = makeFakeBot({
        registry: REG,
        items: testCase.items ?? [],
        stubs: testCase.stubs ?? {},
    });
    const actual = canDigReason(bot, testCase.block);
    checkDecision(testCase.name, actual, testCase.expected);
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
