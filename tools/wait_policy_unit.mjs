/**
 * W5.2d Task 1 baseline for the current waitUntil/waitBool behavior.
 *
 * This fixture calls the existing agent exports directly. Date.now and setTimeout are
 * replaced with a small fake clock so timeout overshoot and waitedMs are deterministic.
 * It intentionally does not import the future pure wait policy module.
 */
import assert from 'node:assert/strict';
import {
    DEFAULT_INTERVAL_MS,
    waitBool,
    waitUntil,
} from '../src/agent/library/atom_wait.js';

const START_MS = 1000;
const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
let now = START_MS;
let sleepCalls = [];

Date.now = () => now;
globalThis.setTimeout = (callback, ms) => {
    sleepCalls.push(ms);
    now += ms;
    callback();
    return 0;
};

function resetClock() {
    now = START_MS;
    sleepCalls = [];
}

let passed = 0;
let failed = 0;

async function run(name, fn) {
    resetClock();
    try {
        await fn();
        passed++;
        console.log(`PASS ${name}`);
    } catch (error) {
        failed++;
        console.log(`FAIL ${name}`);
        console.error(`  ${String(error?.stack ?? error).replaceAll('\n', '\n  ')}`);
    }
}

try {
    await run('DEFAULT_INTERVAL_MS is frozen at 80', () => {
        assert.equal(DEFAULT_INTERVAL_MS, 80);
    });

    await run('waitUntil returns immediate truthy completion with the exact ActionResult', async () => {
        const result = await waitUntil(() => 42);
        assert.deepStrictEqual(result, {
            ok: true,
            code: 'OK',
            message: '',
            data: { value: 42, waitedMs: 0 },
        });
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitUntil treats false as completion with the exact ActionResult', async () => {
        const result = await waitUntil(() => false, { timeoutMs: 500 });
        assert.deepStrictEqual(result, {
            ok: true,
            code: 'OK',
            message: '',
            data: { value: false, waitedMs: 0 },
        });
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitUntil treats 0 as completion with the exact ActionResult', async () => {
        const result = await waitUntil(() => 0, { timeoutMs: 500 });
        assert.deepStrictEqual(result, {
            ok: true,
            code: 'OK',
            message: '',
            data: { value: 0, waitedMs: 0 },
        });
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run("waitUntil treats '' as completion with the exact ActionResult", async () => {
        const result = await waitUntil(() => '', { timeoutMs: 500 });
        assert.deepStrictEqual(result, {
            ok: true,
            code: 'OK',
            message: '',
            data: { value: '', waitedMs: 0 },
        });
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitUntil undefined polling times out after one default interval', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return undefined;
        }, { timeoutMs: 20 });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 80ms 条件没成立',
            data: { waitedMs: 80 },
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, [80]);
    });

    await run('waitUntil null polling times out after one default interval', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return null;
        }, { timeoutMs: 20 });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 80ms 条件没成立',
            data: { waitedMs: 80 },
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, [80]);
    });

    await run('waitUntil delayed completion preserves predicate count and waitedMs', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return predicateCalls === 3 ? 'ready' : undefined;
        }, { timeoutMs: 300, intervalMs: 80 });

        assert.deepStrictEqual(result, {
            ok: true,
            code: 'OK',
            message: '',
            data: { value: 'ready', waitedMs: 160 },
        });
        assert.equal(predicateCalls, 3);
        assert.deepStrictEqual(sleepCalls, [80, 80]);
    });

    await run('waitUntil predicate throw returns exact INTERNAL shape', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            throw new Error('boom');
        }, { timeoutMs: 300 });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: '谓词抛错：boom',
            data: { waitedMs: 0 },
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitUntil checks interruption before calling the predicate', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return 'must not run';
        }, {
            timeoutMs: 20,
            bot: { interrupt_code: true },
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERRUPTED',
            message: '被取消了',
            data: { waitedMs: 0 },
        });
        assert.equal(predicateCalls, 0);
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitUntil checks interruption again after sleeping before the next predicate', async () => {
        let predicateCalls = 0;
        const bot = { interrupt_code: false };
        const result = await waitUntil(() => {
            predicateCalls++;
            bot.interrupt_code = true;
            return undefined;
        }, {
            timeoutMs: 500,
            bot,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERRUPTED',
            message: '被取消了',
            data: { waitedMs: 80 },
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, [80]);
    });

    await run('waitUntil invalid predicate returns exact INTERNAL shape', async () => {
        const result = await waitUntil('not a function');

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: 'waitUntil 需要一个谓词函数',
            data: {},
        });
    });

    await run('waitUntil NaN timeout returns exact INTERNAL shape', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return 1;
        }, { timeoutMs: NaN });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: 'waitUntil 的 timeoutMs 非法（NaN）',
            data: {},
        });
        assert.equal(predicateCalls, 0);
    });

    await run('waitUntil negative timeout returns exact INTERNAL shape', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return 1;
        }, { timeoutMs: -1 });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: 'waitUntil 的 timeoutMs 非法（-1）',
            data: {},
        });
        assert.equal(predicateCalls, 0);
    });

    await run('waitUntil timeoutMs=0 returns TIMEOUT without calling the predicate', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return 'must not run';
        }, { timeoutMs: 0 });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 0ms 条件没成立',
            data: { waitedMs: 0 },
        });
        assert.equal(predicateCalls, 0);
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitBool returns true when waitUntil completes', async () => {
        let predicateCalls = 0;
        const result = await waitBool(() => {
            predicateCalls++;
            return false;
        });

        assert.equal(result, true);
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, []);
    });

    await run('waitBool returns false when waitUntil times out', async () => {
        let predicateCalls = 0;
        const result = await waitBool(() => {
            predicateCalls++;
            return undefined;
        }, { timeoutMs: 20 });

        assert.equal(result, false);
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(sleepCalls, [80]);
    });
} finally {
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
}

const total = passed + failed;
if (failed === 0) {
    console.log(`\nWAIT_POLICY: ${passed}/${total} passed`);
} else {
    console.log(`\nFAIL ${failed}/${total} wait policy baseline cases`);
    process.exitCode = 1;
}
