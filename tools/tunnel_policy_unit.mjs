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
import {
    computeSafeZoneFromCenter as computeSafeZonePure,
    inSafeZone as inSafeZonePure,
    checkTunnelStep as checkTunnelStepPure,
    findDryClimbColumnFrom as findDryClimbColumnPure,
} from '../src/logic/atoms/tunnel_policy.js';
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

function makeBot(entries = [], options = {}) {
    return makeFakeBot({
        feet: FEET,
        posOffset: 0,
        unloaded: 'null',
        registry: REGISTRY,
        ...options,
        world: worldOf(entries),
    });
}

function assertStep(name, bot, dir, opts, expected) {
    assert.deepStrictEqual(checkStep(bot, dir, opts), expected, name);
}

function rawPosition(bot) {
    const p = bot.entity.position;
    return { x: p.x, y: p.y, z: p.z };
}

function snapshotReader(bot) {
    return (x, y, z) => {
        const block = bot.getBlock(x, y, z);
        return block ? { name: block.name, diggable: block.diggable } : null;
    };
}

function assertStepParity(name, bot, dir, opts = {}) {
    const expected = checkStep(bot, dir, opts);
    const actual = checkTunnelStepPure({
        from: rawPosition(bot),
        dir,
        zone: opts.zone ?? null,
        allowFall: opts.allowFall ?? false,
        readBlock: snapshotReader(bot),
    });
    assert.deepStrictEqual(actual, expected, name);
}

function assertDryColumnParity(name, bot, target, opts = {}) {
    const expected = findDryClimbColumn(bot, target, opts);
    const actual = findDryClimbColumnPure({
        from: rawPosition(bot),
        target,
        radius: opts.radius ?? 6,
        upTo: opts.upTo ?? null,
        maxCandidates: opts.maxCandidates ?? 8,
        readBlock: snapshotReader(bot),
    });
    assert.deepStrictEqual(actual, expected, name);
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

run('checkStep returns exact BLOCKED shape for a forbidden foot block', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'bedrock'],
        [1, 65, 0, 'air'],
    ]);
    assertStep(
        'forbidden foot',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'BLOCKED',
            why: '脚位是 bedrock，不能挖',
        },
    );
});

run('checkStep returns exact NO_TOOL shape for an undiggable foot block', () => {
    const bot = makeBot([
        [0, 63, 0, 'stone'],
        [1, 63, 0, 'stone'],
        [1, 64, 0, 'stone'],
        [1, 65, 0, 'air'],
    ], { diggable: (name) => name !== 'stone' });
    assertStep(
        'undiggable foot',
        bot,
        { dx: 1, dz: 0 },
        { zone: ZONE },
        {
            ok: false,
            code: 'NO_TOOL',
            why: '脚位 stone 挖不动',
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

run('pure computeSafeZoneFromCenter matches agent zone bounds', () => {
    const cases = [
        { options: { radius: 3, up: 2, down: 2 }, posOffset: 0 },
        { options: {}, posOffset: 0.75 },
    ];
    for (const { options, posOffset } of cases) {
        const bot = makeBot([], { posOffset });
        assert.deepStrictEqual(
            computeSafeZonePure(rawPosition(bot), options),
            computeSafeZone(bot, options),
            `zone options ${JSON.stringify(options)}`,
        );
    }
});

run('pure inSafeZone matches agent at every boundary face', () => {
    const probes = [
        { x: 0, y: 64, z: 0 },
        { x: -3, y: 64, z: 0 },
        { x: 3, y: 64, z: 0 },
        { x: 0, y: 62, z: 0 },
        { x: 0, y: 66, z: 0 },
        { x: 0, y: 64, z: -3 },
        { x: 0, y: 64, z: 3 },
        { x: -4, y: 64, z: 0 },
        { x: 4, y: 64, z: 0 },
        { x: 0, y: 61, z: 0 },
        { x: 0, y: 67, z: 0 },
        { x: 0, y: 64, z: -4 },
        { x: 0, y: 64, z: 4 },
    ];
    for (const pos of probes) {
        assert.equal(
            inSafeZonePure(ZONE, pos),
            inSafeZone(ZONE, pos),
            JSON.stringify(pos),
        );
    }
    assert.equal(inSafeZonePure(null, probes[0]), inSafeZone(null, probes[0]));
});

run('agent inSafeZone re-exports the pure policy implementation', () => {
    assert.strictEqual(inSafeZone, inSafeZonePure);
});

run('checkStep maps a throwing blockAt read to NO_DATA without throwing', () => {
    const bot = makeBot();
    bot.blockAt = () => { throw new Error('block source unavailable'); };

    let result;
    assert.doesNotThrow(() => {
        result = checkStep(bot, { dx: 1, dz: 0 }, { zone: ZONE });
    });
    assert.deepStrictEqual(result, {
        ok: false,
        code: 'NO_DATA',
        why: '(1,64,0) 还没加载，看不到方块',
    });
});
run('pure checkTunnelStep matches every agent checkStep baseline result', () => {
    const cases = [
        {
            name: 'safe air',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'dig feet and head',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'dirt'],
                [1, 65, 0, 'dirt'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'unloaded target',
            entries: [],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'out of zone',
            entries: [],
            dir: { dx: 1, dz: 0 },
            opts: { zone: { ok: true, x0: 0, x1: 0, y0: 60, y1: 70, z0: -1, z1: 1 } },
        },
        {
            name: 'adjacent water',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [2, 64, 0, 'water'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'adjacent lava',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [1, 64, 1, 'lava'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'liquid above head',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [1, 66, 0, 'water'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'no floor',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'air'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'allow fall',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'air'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE, allowFall: true },
        },
        {
            name: 'up dig without current support',
            entries: [
                [0, 63, 0, 'air'],
                [1, 64, 0, 'stone'],
                [1, 65, 0, 'air'],
                [1, 66, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0, dy: 1 },
            opts: { zone: ZONE },
        },
        {
            name: 'up dig without target support',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [1, 66, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0, dy: 1 },
            opts: { zone: ZONE },
        },
        {
            name: 'forbidden foot',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'bedrock'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'undiggable foot',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'stone'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
            botOptions: { diggable: (name) => name !== 'stone' },
        },
        {
            name: 'current support unloaded',
            entries: [
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
        {
            name: 'target support unloaded',
            entries: [
                [0, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
            ],
            dir: { dx: 1, dz: 0 },
            opts: { zone: ZONE },
        },
    ];

    for (const c of cases) {
        assertStepParity(c.name, makeBot(c.entries, c.botOptions), c.dir, c.opts);
    }
});

run('pure findDryClimbColumnFrom matches every agent dry-column result', () => {
    const cases = [
        {
            name: 'wet column filtered',
            entries: [
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [2, 63, 0, 'stone'],
                [2, 64, 0, 'air'],
                [2, 65, 0, 'water'],
            ],
            target: { x: 2, z: 0 },
            opts: { radius: 2, upTo: 65 },
        },
        {
            name: 'unknown column filtered',
            entries: [
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [2, 63, 0, 'stone'],
                [2, 64, 0, 'air'],
            ],
            target: { x: 2, z: 0 },
            opts: { radius: 2, upTo: 65 },
        },
        {
            name: 'score sorted',
            entries: [
                [-1, 63, 0, 'stone'],
                [-1, 64, 0, 'air'],
                [-1, 65, 0, 'air'],
                [1, 63, 0, 'stone'],
                [1, 64, 0, 'air'],
                [1, 65, 0, 'air'],
                [2, 63, 0, 'stone'],
                [2, 64, 0, 'air'],
                [2, 65, 0, 'air'],
            ],
            target: { x: 2, z: 0 },
            opts: { radius: 2, upTo: 65, maxCandidates: 3 },
        },
        {
            name: 'no reach',
            entries: [],
            target: { x: 2, z: 0 },
            opts: { radius: 2, upTo: 65 },
        },
        {
            name: 'invalid target',
            entries: [],
            target: { x: NaN, z: 0 },
            opts: { radius: 2, upTo: 65 },
        },
    ];

    for (const c of cases) {
        assertDryColumnParity(c.name, makeBot(c.entries), c.target, c.opts);
    }
});

const total = passed + failed;
if (failed === 0) {
    console.log(`\nTUNNEL_POLICY: ${passed}/${total} passed`);
} else {
    console.log(`\nFAIL ${failed}/${total} tunnel policy baseline cases`);
    process.exitCode = 1;
}
