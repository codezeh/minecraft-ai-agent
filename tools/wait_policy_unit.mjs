/**
 * W5.2d wait policy tests.
 *
 * The baseline section calls the existing agent exports directly. Date.now and setTimeout
 * are replaced with a small fake clock so timeout overshoot and waitedMs are deterministic.
 * The pure section injects its own clock/sleep and asserts hand-written plain decisions.
 */
import assert from 'node:assert/strict';
import {
    DEFAULT_INTERVAL_MS,
    waitBool,
    waitUntil,
} from '../src/agent/library/atom_wait.js';
import {
    DEFAULT_INTERVAL_MS as PURE_DEFAULT_INTERVAL_MS,
    waitBoolPolicy,
    waitUntilPolicy,
} from '../src/logic/atoms/wait_policy.js';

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

function createPureClock(startMs = START_MS) {
    let currentMs = startMs;
    const calls = [];
    return {
        now: () => currentMs,
        sleep: (ms) => {
            calls.push(ms);
            currentMs += ms;
        },
        sleepCalls: calls,
    };
}

function toPlainDecision(result) {
    if (result.ok) {
        return {
            ok: true,
            value: result.data.value,
            waitedMs: result.data.waitedMs,
        };
    }
    return {
        ok: false,
        code: result.code,
        message: result.message,
        waitedMs: result.data.waitedMs,
    };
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

    // Adapter parity: the public ActionResult must be a lossless mapping of the pure decision.
    await run('waitUntil delegates to waitUntilPolicy', () => {
        assert.match(waitUntil.toString(), /waitUntilPolicy\s*\(/);
    });

    await run('waitUntil adapter parity: completion values', async () => {
        for (const value of [42, false, 0, '']) {
            const result = await waitUntil(() => value, { timeoutMs: 500 });
            const clock = createPureClock();
            const decision = await waitUntilPolicy({
                predicate: () => value,
                deadline: START_MS + 500,
                now: clock.now,
                sleep: clock.sleep,
            });

            assert.deepStrictEqual(toPlainDecision(result), decision);
            assert.deepStrictEqual(sleepCalls, clock.sleepCalls);
            resetClock();
        }
    });

    await run('waitUntil adapter parity: timeout', async () => {
        const result = await waitUntil(() => undefined, { timeoutMs: 20 });
        const clock = createPureClock();
        const decision = await waitUntilPolicy({
            predicate: () => undefined,
            deadline: START_MS + 20,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(toPlainDecision(result), decision);
        assert.deepStrictEqual(sleepCalls, clock.sleepCalls);
    });

    await run('waitUntil adapter parity: interrupt', async () => {
        const agentBot = { interrupt_code: false };
        const result = await waitUntil(() => {
            agentBot.interrupt_code = true;
            return undefined;
        }, {
            timeoutMs: 500,
            bot: agentBot,
        });

        const pureBot = { interrupt_code: false };
        const clock = createPureClock();
        const decision = await waitUntilPolicy({
            predicate: () => {
                pureBot.interrupt_code = true;
                return undefined;
            },
            deadline: START_MS + 500,
            now: clock.now,
            sleep: clock.sleep,
            isInterrupted: () => !!pureBot.interrupt_code,
        });

        assert.deepStrictEqual(toPlainDecision(result), decision);
        assert.deepStrictEqual(sleepCalls, clock.sleepCalls);
    });

    await run('waitUntil adapter parity: predicate throw', async () => {
        const result = await waitUntil(() => {
            throw new Error('boom');
        }, { timeoutMs: 300 });
        const clock = createPureClock();
        const decision = await waitUntilPolicy({
            predicate: () => {
                throw new Error('boom');
            },
            deadline: START_MS + 300,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(toPlainDecision(result), decision);
        assert.deepStrictEqual(sleepCalls, clock.sleepCalls);
    });

    await run('waitUntil adapter parity: zero timeout', async () => {
        let predicateCalls = 0;
        const result = await waitUntil(() => {
            predicateCalls++;
            return 'must not run';
        }, { timeoutMs: 0 });

        const clock = createPureClock();
        let purePredicateCalls = 0;
        const decision = await waitUntilPolicy({
            predicate: () => {
                purePredicateCalls++;
                return 'must not run';
            },
            deadline: START_MS,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(toPlainDecision(result), decision);
        assert.equal(predicateCalls, purePredicateCalls);
        assert.deepStrictEqual(sleepCalls, clock.sleepCalls);
    });

    // Pure policy: injected clock/sleep only, with hand-written plain decisions.
    await run('pure DEFAULT_INTERVAL_MS is frozen at 80', () => {
        assert.equal(PURE_DEFAULT_INTERVAL_MS, 80);
    });

    await run('waitUntilPolicy treats 42 as immediate completion', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => 42,
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: 42,
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy treats false as immediate completion', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => false,
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: false,
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy treats 0 as immediate completion', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => 0,
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: 0,
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run("waitUntilPolicy treats '' as immediate completion", async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => '',
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: '',
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy treats undefined as incomplete until the deadline', async () => {
        let predicateCalls = 0;
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                predicateCalls++;
                return undefined;
            },
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 80ms 条件没成立',
            waitedMs: 80,
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(clock.sleepCalls, [80]);
    });

    await run('waitUntilPolicy treats null as incomplete until the deadline', async () => {
        let predicateCalls = 0;
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                predicateCalls++;
                return null;
            },
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 80ms 条件没成立',
            waitedMs: 80,
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(clock.sleepCalls, [80]);
    });

    await run('waitUntilPolicy returns a delayed value after the expected polls', async () => {
        let predicateCalls = 0;
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                predicateCalls++;
                return predicateCalls === 3 ? 'ready' : undefined;
            },
            deadline: START_MS + 240,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: 'ready',
            waitedMs: 160,
        });
        assert.equal(predicateCalls, 3);
        assert.deepStrictEqual(clock.sleepCalls, [80, 80]);
    });

    await run('waitUntilPolicy maps a predicate exception to INTERNAL', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                throw new Error('boom');
            },
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: '谓词抛错：boom',
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy checks interruption before the first predicate', async () => {
        let predicateCalls = 0;
        let interruptCalls = 0;
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                predicateCalls++;
                return 'must not run';
            },
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
            isInterrupted: () => {
                interruptCalls++;
                return true;
            },
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERRUPTED',
            message: '被取消了',
            waitedMs: 0,
        });
        assert.equal(interruptCalls, 1);
        assert.equal(predicateCalls, 0);
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy checks interruption before every later predicate', async () => {
        let predicateCalls = 0;
        let interrupted = false;
        const events = [];
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                events.push('predicate');
                predicateCalls++;
                interrupted = true;
                return undefined;
            },
            deadline: START_MS + 160,
            now: clock.now,
            sleep: clock.sleep,
            isInterrupted: () => {
                events.push('interrupt');
                return interrupted;
            },
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERRUPTED',
            message: '被取消了',
            waitedMs: 80,
        });
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(events, ['interrupt', 'predicate', 'interrupt']);
        assert.deepStrictEqual(clock.sleepCalls, [80]);
    });

    await run('waitUntilPolicy treats deadline equal to now as immediate TIMEOUT', async () => {
        let predicateCalls = 0;
        let interruptCalls = 0;
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => {
                predicateCalls++;
                return 'must not run';
            },
            deadline: START_MS,
            now: clock.now,
            sleep: clock.sleep,
            isInterrupted: () => {
                interruptCalls++;
                return true;
            },
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'TIMEOUT',
            message: '等了 0ms 条件没成立',
            waitedMs: 0,
        });
        assert.equal(interruptCalls, 0);
        assert.equal(predicateCalls, 0);
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy rejects a non-function predicate', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: null,
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: 'waitUntil 需要一个谓词函数',
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitUntilPolicy rejects a non-finite deadline', async () => {
        const clock = createPureClock();
        const result = await waitUntilPolicy({
            predicate: () => 'must not run',
            deadline: NaN,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.deepStrictEqual(result, {
            ok: false,
            code: 'INTERNAL',
            message: 'waitUntil 的 deadline 非法',
            waitedMs: 0,
        });
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitBoolPolicy returns true when false is the completed value', async () => {
        const clock = createPureClock();
        const result = await waitBoolPolicy({
            predicate: () => false,
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.equal(result, true);
        assert.deepStrictEqual(clock.sleepCalls, []);
    });

    await run('waitBoolPolicy returns false when the policy times out', async () => {
        let predicateCalls = 0;
        const clock = createPureClock();
        const result = await waitBoolPolicy({
            predicate: () => {
                predicateCalls++;
                return undefined;
            },
            deadline: START_MS + 80,
            now: clock.now,
            sleep: clock.sleep,
        });

        assert.equal(result, false);
        assert.equal(predicateCalls, 1);
        assert.deepStrictEqual(clock.sleepCalls, [80]);
    });
} finally {
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
}

const total = passed + failed;
if (failed === 0) {
    console.log(`\nWAIT_POLICY: ${passed}/${total} passed`);
} else {
    console.log(`\nFAIL ${failed}/${total} wait policy cases`);
    process.exitCode = 1;
}
