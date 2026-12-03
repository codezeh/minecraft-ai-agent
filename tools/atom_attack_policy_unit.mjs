/**
 * W5.2b Task 1: freeze the current attack policy before extraction.
 *
 * This test intentionally asserts today's behavior. It imports the agent
 * implementation directly so a refactor cannot silently change the baseline.
 */
import {
    isAttackable,
    attackEntity,
    nearestAttackable,
    ATTACK_COOLDOWN_MS,
} from '../src/agent/library/act_attack.js';

let pass = 0;
let fail = 0;

function show(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function check(name, actual, expected) {
    if (Object.is(actual, expected)) {
        pass++;
        console.log(`PASS ${name} -> ${show(actual)}`);
        return;
    }
    fail++;
    console.log(`FAIL ${name} -> expected ${show(expected)}, got ${show(actual)}`);
}

function makePlayerEntity() {
    return {
        name: 'Steve',
        username: 'Steve',
        type: 'player',
        health: 20,
        isValid: true,
        position: { distanceTo: () => 1 },
    };
}

function makeFakeAttackBot(player) {
    const sideEffects = { pvp: 0, swings: 0, armSwings: 0, equips: 0 };
    const bot = {
        interrupt_code: false,
        currentWindow: null,
        pvp: {
            attack: () => {
                sideEffects.pvp++;
                // Keep a future regression from entering attackEntity's wait loop.
                player.isValid = false;
            },
            stop: () => {},
        },
        attack: () => { sideEffects.swings++; },
        swingArm: () => { sideEffects.armSwings++; },
        equip: () => { sideEffects.equips++; },
    };
    return { bot, sideEffects };
}

const cases = [
    { name: 'null', entity: null, expected: false },
    { name: 'invalid', entity: { type: 'hostile', isValid: false }, expected: false },
    { name: 'missing type', entity: { name: 'zombie' }, expected: false },
    { name: 'player', entity: { name: 'Steve', type: 'player', health: 20 }, expected: false },
    { name: 'armor_stand', entity: { name: 'armor_stand', type: 'armor_stand' }, expected: false },
    { name: 'item', entity: { name: 'item', type: 'item' }, expected: false },
    { name: 'hostile zombie', entity: { name: 'zombie', type: 'hostile', health: 20 }, expected: true },
    { name: 'hostile zombie without health', entity: { name: 'zombie', type: 'hostile' }, expected: true },
    { name: 'animal cow', entity: { name: 'cow', type: 'animal', health: 10 }, expected: true },
    { name: 'animal cow without health', entity: { name: 'cow', type: 'animal' }, expected: true },
    { name: 'unknown type with health', entity: { name: 'plugin_mob', type: 'custom', health: 10 }, expected: true },
    { name: 'unknown type without health', entity: { name: 'marker', type: 'custom' }, expected: false },
];

for (const testCase of cases) {
    check(`isAttackable ${testCase.name}`, isAttackable(testCase.entity), testCase.expected);
}

check('ATTACK_COOLDOWN_MS', ATTACK_COOLDOWN_MS, 625);

// Negative control: refusal of a player must happen before pvp, swing, or equip.
{
    const player = makePlayerEntity();
    const { bot, sideEffects } = makeFakeAttackBot(player);
    let result;
    try {
        result = await attackEntity(bot, { kind: 'entity', entity: player }, true);
    } catch (error) {
        result = { ok: false, code: 'THREW', message: String(error?.message ?? error) };
    }

    const refused = result?.ok === false && result.code === 'NO_TARGET';
    const clean = sideEffects.pvp === 0
        && sideEffects.swings === 0
        && sideEffects.armSwings === 0
        && sideEffects.equips === 0;
    check('attackEntity(player) returns refusal', refused, true);
    check('attackEntity(player) has no side effects', clean, true);
    if (!refused || !clean) {
        console.log(`  actual: result=${show(result)} sideEffects=${show(sideEffects)}`);
    }
}

// Brief companion: in a mixed scene, target selection skips the player.
{
    const player = makePlayerEntity();
    const zombie = {
        name: 'zombie',
        type: 'hostile',
        health: 20,
        isValid: true,
        position: { distanceTo: () => 2 },
    };
    const bot = {
        entity: { position: {} },
        entities: { 1: player, 2: zombie },
    };
    check('nearestAttackable ignores nearby player', nearestAttackable(bot) === zombie, true);
}

console.log('============================================');
console.log(`${pass}/${pass + fail} cases passed`);
console.log('============================================');
if (fail > 0) process.exitCode = 1;
