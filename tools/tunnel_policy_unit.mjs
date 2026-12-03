/**
 * W5.2c Task 1 baseline for the current tunnel policy behavior.
 *
 * This is an intentionally narrow characterization fixture: it calls the existing
 * agent exports directly and does not exercise tunnelStep or any real side effects.
 */
import assert from 'node:assert/strict';
import {
    computeSafeZone,
    inSafeZone,
    checkStep,
    findDryClimbColumn,
} from '../src/agent/library/atom_tunnel.js';
import { makeFakeBot, worldOf, realRegistry } from './fixtures/fake_bot.mjs';

const REGISTRY = realRegistry();
const FEET = { x: 0, y: 64, z: 0 };
const ZONE = { ok: true, x0: -3, x1: 3, y0: 62, y1: 66, z0: -3, z1: 3 };

let passed = 0;
let failed = 0;

function run(name, fn) {
    try {
        fn();
        passed++;
        console.log(`PASS ${name}`);
    } catch (error) {
        failed++;
        console.log(`FAIL ${name}`);
        const detail = error?.stack ?? String(error);
        console.error(`  ${detail.replaceAll('\n', '\n  ')}`);
    }
}

function makeBot(entries = []) {
    return makeFakeBot({
        world: worldOf(entries),
        feet: FEET,
        posOffset: 0,
        unloaded: 'null',
        registry: REGISTRY,
    });
}

function assertStep(name, bot, dir, opts, expected) {
    assert.deepStrictEqual(checkStep(bot, dir, opts), expected, name);
}

run('computeSafeZone freezes center and half-extents', () => {
    assert.deepStrictEqual(
        computeSafeZone(makeBot(), { radius: 3, up: 2, down: 2 }),
        ZONE,
    );
});

run('inSafeZone includes center and every boundary face', () => {
    const probes = [
        { x: 0, y: 64, z: 0 },
        { x: -3, y: 64, z: 0 },
        { x: 3, y: 64, z: 0 },
        { x: 0, y: 62, z: 0 },
        { x: 0, y: 66, z: 0 },
        { x: 0, y: 64, z: -3 },
        { x: 0, y: 64, z: 3 },
        { x: 3, y: 66, z: 3 },
    ];
    for (const pos of probes) {
        assert.equal(inSafeZone(ZONE, pos), true, JSON.stringify(pos));
    }
});

run('inSafeZone rejects every out-of-bounds face', () => {
    const probes = [
        { x: -4, y: 64, z: 0 },
        { x: 4, y: 64, z: 0 },
        { x: 0, y: 61, z: 0 },
        { x: 0, y: 67, z: 0 },
        { x: 0, y: 64, z: -4 },
        { x: 0, y: 64, z: 4 },
    ];
    for (const pos of probes) {
        assert.equal(inSafeZone(ZONE, pos), false, JSON.stringify(pos));
    }
});

run('checkStep safe air step returns exact success shape', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
    ]);
    assertStep(
        'safe air step',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: true,
            dig: [],
            to: { x: 1, y: 64, z: 0 },
            floor: 'stone',
        },
    );
});

run('checkStep dig step returns exact dig order and shape', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'dirt'],
        [1, 65, 0, 'dirt'],
    ]);
    assertStep(
        'dig step',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: true,
            dig: [
                { x: 1, y: 64, z: 0, name: 'dirt' },
                { x: 1, y: 65, z: 0, name: 'dirt' },
            ],
            to: { x: 1, y: 64, z: 0 },
            floor: 'stone',
        },
    );
});

run('checkStep returns exact NO_DATA shape for unloaded target', () => {
    assertStep(
        'unloaded target',
        makeBot(),
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'NO_DATA',
            why: '(1,64,0) 还没加载，看不到方块',
        },
    );
});

run('checkStep returns exact OUT_OF_ZONE shape', () => {
    assertStep(
        'out of zone',
        makeBot(),
        { dx: 1, dz: 0 },
        { zone: { ok: true, x0: 0, x1: 0, y0: 60, y1: 70, z0: -1, z1: 1 } },
        {
            ok: false,
            code: 'OUT_OF_ZONE',
            why: '(1,64,0) 出了安全范围',
        },
    );
});

run('checkStep returns exact LIQUID_RISK shape for adjacent water', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [2, 64, 0, 'water'],
    ]);
    assertStep(
        'adjacent water',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'LIQUID_RISK',
            why: '(2,64,0) 有 water，挖了会灌进来',
        },
    );
});

run('checkStep returns exact LIQUID_RISK shape for adjacent lava', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [1, 64, 1, 'lava'],
    ]);
    assertStep(
        'adjacent lava',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'LIQUID_RISK',
            why: '(1,64,1) 有 lava，挖了会灌进来',
        },
    );
});

run('checkStep returns exact NO_FLOOR shape when falling is disallowed', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'air'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
    ]);
    assertStep(
        'no floor',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'NO_FLOOR',
            why: '(1,64,0) 下方是 air，站不住',
        },
    );
});

run('checkStep allowFall permits an air floor with exact success shape', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'air'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
    ]);
    assertStep(
        'allowed fall',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE, allowFall: true },
        {
            ok: true,
            dig: [],
            to: { x: 1, y: 64, z: 0 },
            floor: 'air',
        },
    );
});

run('checkStep up-dig requires support under the current feet', () => {
    const bot = makeBot([
        [0, 63, 0, 'air'],
        [1, 64, 0, 'stone'],
        [1, 65, 0, 'air'],
        [1, 66, 0, 'air'],
    ]);
    assertStep(
        'up dig without current support',
        bot,
        { dx: 1, dz: 0, dy: 1 },
        { zone: ZONE },
        {
            ok: false,
            code: 'NO_FLOOR',
            why: '我脚下 (0,63,0) 是空的，没地方起跳',
        },
    );
});

run('checkStep up-dig requires support under the target feet', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [1, 66, 0, 'air'],
    ]);
    assertStep(
        'up dig without target support',
        bot,
        { dx: 1, dz: 0, dy: 1 },
        { zone: ZONE },
        {
            ok: false,
            code: 'NO_FLOOR',
            why: '(1,65,0) 下方是 air，站不住',
        },
    );
});

run('findDryClimbColumn filters a wet column and returns exact candidates', () => {
    const bot = makeBot([
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [2, 63, 0, 'stone'],
        [2, 64, 0, 'air'],
        [2, 65, 0, 'water'],
    ]);
    assert.deepStrictEqual(
        findDryClimbColumn(bot, { x: 2, z: 0 }, { radius: 2, upTo: 65 }),
        {
            ok: true,
            candidates: [
                { x: 1, z: 0, score: 1.5, dToTarget: 1, dToMe: 1 },
            ],
        },
    );
});

run('findDryClimbColumn filters an unknown column and returns exact candidates', () => {
    const bot = makeBot([
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [2, 63, 0, 'stone'],
        [2, 64, 0, 'air'],
    ]);
    assert.deepStrictEqual(
        findDryClimbColumn(bot, { x: 2, z: 0 }, { radius: 2, upTo: 65 }),
        {
            ok: true,
            candidates: [
                { x: 1, z: 0, score: 1.5, dToTarget: 1, dToMe: 1 },
            ],
        },
    );
});

run('findDryClimbColumn sorts exact candidates by score', () => {
    const bot = makeBot([
        [-1, 63, 0, 'stone'],
        [-1, 64, 0, 'air'],
        [-1, 65, 0, 'air'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'air'],
        [1, 65, 0, 'air'],
        [2, 63, 0, 'stone'],
        [2, 64, 0, 'air'],
        [2, 65, 0, 'air'],
    ]);
    assert.deepStrictEqual(
        findDryClimbColumn(bot, { x: 2, z: 0 }, { radius: 2, upTo: 65, maxCandidates: 3 }),
        {
            ok: true,
            candidates: [
                { x: 2, z: 0, score: 1, dToTarget: 0, dToMe: 2 },
                { x: 1, z: 0, score: 1.5, dToTarget: 1, dToMe: 1 },
                { x: -1, z: 0, score: 3.5, dToTarget: 3, dToMe: 1 },
            ],
        },
    );
});

run('findDryClimbColumn returns exact NO_REACH when every column is filtered', () => {
    assert.deepStrictEqual(
        findDryClimbColumn(makeBot(), { x: 2, z: 0 }, { radius: 2, upTo: 65 }),
        {
            ok: false,
            code: 'NO_REACH',
            why: '2 格内没有干燥的可爬列（到处都是水）',
        },
    );
});

const total = passed + failed;
if (failed === 0) {
    console.log(`\nPASS ${passed}/${total} tunnel policy baseline cases`);
} else {
    console.log(`\nFAIL ${failed}/${total} tunnel policy baseline cases`);
    process.exitCode = 1;
}
