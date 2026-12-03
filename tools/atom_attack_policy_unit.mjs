/**
 * W5.2b Tasks 1+2: freeze the agent attack policy and verify its pure extraction.
 *
 * The baseline assertions deliberately exercise the agent implementation so the
 * pure snapshot policy cannot diverge from behavior observed before extraction.
 */
import {
    isAttackable,
    attackOnce,
    attackEntity,
    nearestAttackable,
    ATTACK_COOLDOWN_MS,
} from '../src/agent/library/act_attack.js';
import {
    isAttackableSnapshot,
    ATTACK_COOLDOWN_MS as PURE_ATTACK_COOLDOWN_MS,
    cooldownRemaining,
} from '../src/logic/atoms/attack_policy.js';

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

function makeAttackOnceEntity() {
    return {
        name: 'zombie',
        type: 'hostile',
        isValid: true,
        health: null,
        height: 1.8,
        position: {
            x: 1,
            y: 64,
            z: 0,
            offset: (dx = 0, dy = 0, dz = 0) => ({ x: 1 + dx, y: 64 + dy, z: dz }),
        },
    };
}

function makeAttackOnceBot(lastAttackAt) {
    const sideEffects = { attacks: 0, looks: 0 };
    const bot = {
        interrupt_code: false,
        entity: { position: { x: 0, y: 64, z: 0 } },
        __lastAttackAt: lastAttackAt,
        lookAt: () => { sideEffects.looks++; return Promise.resolve(); },
        attack: () => { sideEffects.attacks++; },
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
    { name: 'tnt with health', entity: { name: 'tnt', type: 'tnt', health: 20 }, expected: false },
    { name: 'hostile zombie', entity: { name: 'zombie', type: 'hostile', health: 20 }, expected: true },
    { name: 'hostile zombie without health', entity: { name: 'zombie', type: 'hostile' }, expected: true },
    { name: 'animal cow', entity: { name: 'cow', type: 'animal', health: 10 }, expected: true },
    { name: 'animal cow without health', entity: { name: 'cow', type: 'animal' }, expected: true },
    { name: 'water creature without health', entity: { name: 'squid', type: 'water_creature' }, expected: true },
    { name: 'unknown type with health', entity: { name: 'plugin_mob', type: 'custom', health: 10 }, expected: true },
    { name: 'unknown type without health', entity: { name: 'marker', type: 'custom' }, expected: false },
];

for (const testCase of cases) {
    check(`isAttackable ${testCase.name}`, isAttackable(testCase.entity), testCase.expected);
}

for (const testCase of cases) {
    check(`isAttackableSnapshot ${testCase.name}`, isAttackableSnapshot(testCase.entity), testCase.expected);
}

check(
    'snapshot policy matches agent baseline for every case',
    cases.every(({ entity }) => isAttackableSnapshot(entity) === isAttackable(entity)),
    true,
);

check('ATTACK_COOLDOWN_MS', ATTACK_COOLDOWN_MS, 625);
check('PURE_ATTACK_COOLDOWN_MS', PURE_ATTACK_COOLDOWN_MS, 625);
check('agent isAttackable re-exports pure snapshot policy', isAttackable === isAttackableSnapshot, true);
check('agent ATTACK_COOLDOWN_MS re-exports pure constant', ATTACK_COOLDOWN_MS === PURE_ATTACK_COOLDOWN_MS, true);

check('cooldownRemaining starts at full cooldown', cooldownRemaining(0, 0), 625);
check('cooldownRemaining reaches zero at boundary', cooldownRemaining(0, 625), 0);
check('cooldownRemaining never returns negative', cooldownRemaining(0, 900), 0);
check('cooldownRemaining treats nullish last attack as zero', cooldownRemaining(undefined, 0), 625);
// NaN remains NaN inside attackOnce's wait expression, so `waitMs > 0` is false.
// The pure helper maps that non-positive check to 0 without creating NOT_READY.
check('cooldownRemaining NaN follows attackOnce readiness', cooldownRemaining(Number.NaN, 0), 0);
check('cooldownRemaining honors explicit cooldownMs', cooldownRemaining(1_000, 1_000, 1_250), 1_250);

// Adapter boundary: attackOnce must refuse immediately after a swing, before look/input.
{
    const { bot, sideEffects } = makeAttackOnceBot(Date.now());
    const result = await attackOnce(bot, { kind: 'entity', entity: makeAttackOnceEntity() });
    check('attackOnce cooldown boundary returns NOT_READY', !result.ok && result.code === 'NOT_READY', true);
    check('attackOnce cooldown refusal precedes look and swing', sideEffects.looks === 0 && sideEffects.attacks === 0, true);
}

// Adapter boundary: once 625ms has elapsed, the same call reaches the real swing path.
{
    const { bot, sideEffects } = makeAttackOnceBot(Date.now() - ATTACK_COOLDOWN_MS);
    const result = await attackOnce(bot, { kind: 'entity', entity: makeAttackOnceEntity() });
    check('attackOnce is ready after 625ms', result.ok === true, true);
    check('attackOnce ready path looks and swings once', sideEffects.looks === 1 && sideEffects.attacks === 1, true);
}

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
