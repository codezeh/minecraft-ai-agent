/**
 * W1.4 board controller 单测：请求校验、service 门面调用与响应形状。
 *
 * 运行：node tools/board_controller_unit.mjs
 */
import assert from 'node:assert/strict';

import { BAD_REQUEST } from '../src/api/protocol_codes.js';
import { board } from '../src/service/board.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import {
    handleAddJob,
    handleListJobs,
    handleGetJob,
    handleCountJobs,
    handleSetState,
} from '../src/controller/board_controller.js';

let pass = 0;
let fail = 0;
const calls = [];
const sampleJob = {
    id: 'job-1',
    kind: 'personal',
    title: 'fixture',
    state: 'ready',
};

const fakeImpl = {
    listJobs(query) {
        calls.push({ method: 'listJobs', query });
        return {
            jobs: [sampleJob],
            scope: query.scope ?? 'mine',
        };
    },
    getJob(id) {
        calls.push({ method: 'getJob', id });
        return id === 'missing' ? null : { ...sampleJob, id };
    },
    addJob(input, context) {
        calls.push({ method: 'addJob', input, context });
        if (input.skill === 'missing') throw new Error('insert failed');
        return { ...sampleJob, id: 'job-added', ...input };
    },
    setState(input, context) {
        calls.push({ method: 'setState', input, context });
        if (input.id === 'missing') return { ok: false, code: 'NO_TARGET', message: 'not found' };
        return { ok: true, job: { ...sampleJob, id: input.id, state: input.state } };
    },
    countJobs() {
        calls.push({ method: 'countJobs' });
        return {
            pending: 2,
            ready: 3,
            claimed: 1,
            running: 0,
            paused: 0,
            blocked: 0,
            done: 4,
            failed: 0,
            cancelled: 0,
        };
    },
};

registerService(board, fakeImpl, { implName: 'board/controller-unit-fake' });

async function runCase(name, fn) {
    try {
        await fn();
        pass++;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail++;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
}

try {
    await runCase('handleListJobs 接受合法请求并直接返回 {ok,jobs,scope}', async () => {
        calls.length = 0;
        const result = await handleListJobs({
            scope: 'claimable',
            mine: 'alice',
            state: 'ready',
            states: ['done'],
            openOnly: false,
            limit: 10,
            ignoredByContract: 'still accepted',
        });
        assert.deepStrictEqual(result, { ok: true, jobs: [sampleJob], scope: 'claimable' });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'listJobs');
        assert.equal(calls[0].query.scope, 'claimable');
        assert.equal(calls[0].query.mine, 'alice');
        assert.equal(calls[0].query.state, 'ready');
        assert.deepStrictEqual(calls[0].query.states, ['done']);
    });

    await runCase('handleListJobs 默认入参走 service，并以 mine scope 返回', async () => {
        calls.length = 0;
        const result = await handleListJobs(undefined);
        assert.deepStrictEqual(result, { ok: true, jobs: [sampleJob], scope: 'mine' });
        assert.equal(calls.length, 1);
    });

    await runCase('handleListJobs 非法 scope/states 返回 BAD_REQUEST + issues 且不调用 service', async () => {
        for (const raw of [{ scope: 'world' }, { states: ['waiting'] }]) {
            calls.length = 0;
            const result = await handleListJobs(raw);
            assert.equal(result.ok, false);
            assert.equal(result.code, BAD_REQUEST);
            assert.equal(Array.isArray(result.issues), true);
            assert.ok(result.issues.length > 0);
            assert.equal(calls.length, 0);
        }
    });

    await runCase('handleAddJob 校验传输形状并把可信时钟传给 service', async () => {
        calls.length = 0;
        const result = await handleAddJob({
            skill: 'collect',
            args: { block: 'oak_log' },
            priority: 4,
            ignoredByContract: 'kept',
        }, { now: 4321 });
        assert.equal(result.ok, true);
        assert.equal(result.id, 'job-added');
        assert.equal(result.job.skill, 'collect');
        assert.equal(calls[0].method, 'addJob');
        assert.equal(calls[0].context.now, 4321);
    });

    await runCase('handleAddJob 非法形状返回 BAD_REQUEST，内部异常映射 INTERNAL_ERROR', async () => {
        calls.length = 0;
        const bad = await handleAddJob({ args: {} });
        assert.equal(bad.ok, false);
        assert.equal(bad.code, BAD_REQUEST);
        assert.equal(calls.length, 0);

        const internal = await handleAddJob({ skill: 'missing' });
        assert.equal(internal.ok, false);
        assert.equal(internal.code, 'INTERNAL_ERROR');
    });

    await runCase('handleGetJob 支持裸 string 与 {id} 两种合法形状', async () => {
        calls.length = 0;
        const bare = await handleGetJob('job-bare');
        assert.deepStrictEqual(bare, { ok: true, job: { ...sampleJob, id: 'job-bare' } });

        const object = await handleGetJob({ id: 'job-object', trace: 'kept-loose' });
        assert.deepStrictEqual(object, { ok: true, job: { ...sampleJob, id: 'job-object' } });
        assert.deepStrictEqual(calls.map((c) => c.id), ['job-bare', 'job-object']);
    });

    await runCase('handleGetJob 未命中与非法 id 分别返回 null / BAD_REQUEST', async () => {
        calls.length = 0;
        const missing = await handleGetJob({ id: 'missing' });
        assert.deepStrictEqual(missing, { ok: true, job: null });

        for (const raw of [{ id: '' }, {}, 42]) {
            calls.length = 0;
            const result = await handleGetJob(raw);
            assert.equal(result.ok, false);
            assert.equal(result.code, BAD_REQUEST);
            assert.equal(Array.isArray(result.issues), true);
            assert.equal(calls.length, 0);
        }
    });

    await runCase('handleSetState 校验合法请求并原样传给 service', async () => {
        calls.length = 0;
        const result = await handleSetState({
            id: 'job-1',
            state: 'paused',
            reason: 'operator pause',
            attemptSeq: 3,
        }, { now: 1234 });
        assert.deepStrictEqual(result, {
            ok: true,
            job: { ...sampleJob, id: 'job-1', state: 'paused' },
        });
        assert.deepStrictEqual(calls[0], {
            method: 'setState',
            input: { id: 'job-1', state: 'paused', reason: 'operator pause', attemptSeq: 3 },
            context: { now: 1234 },
        });
    });

    await runCase('handleSetState 非法 state/attemptSeq 返回 BAD_REQUEST 且不调用 service', async () => {
        for (const raw of [
            { id: 'job-1', state: 'waiting' },
            { id: 'job-1', state: 'ready', attemptSeq: 0 },
            { id: '', state: 'ready' },
        ]) {
            calls.length = 0;
            const result = await handleSetState(raw);
            assert.equal(result.ok, false);
            assert.equal(result.code, BAD_REQUEST);
            assert.ok(result.issues.length > 0);
            assert.equal(calls.length, 0);
        }
    });

    await runCase('handleSetState 把 service 业务失败映射为 detail', async () => {
        calls.length = 0;
        const result = await handleSetState({ id: 'missing', state: 'ready' });
        assert.deepStrictEqual(result, { ok: false, code: 'NO_TARGET', detail: 'not found' });
        assert.equal(calls.length, 1);
    });

    await runCase('handleCountJobs 调用无参 service 并返回 {ok,data}', async () => {
        calls.length = 0;
        const result = await handleCountJobs({ ignored: true });
        assert.equal(result.ok, true);
        assert.equal(result.data.ready, 3);
        assert.equal(result.data.pending, 2);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'countJobs');
    });
} finally {
    __unregisterForTests(board);
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
