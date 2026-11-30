/**
 * set-state 迁移的接线守卫：真实 socket handler 必须经过 controller → service。
 *
 * 这里注册一个 spy service（不是 local fallback），断言：
 *   · attachBoardServer 不覆盖已注册实现；
 *   · handler 把请求和可信时钟传给 service.setState；
 *   · 成功先 broadcast board:changed，再 ack；失败不广播。
 */

import assert from 'node:assert/strict';
import { board } from '../src/service/board.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import { attachBoardServer } from '../src/agent/library/board_server.js';
import { unbindBoardHandle } from '../src/logic/board/runtime.js';

const calls = [];
const events = [];
const spyJob = { id: 'j-spy', state: 'paused', priority: 5 };
const spy = {
    listJobs() { return { jobs: [], scope: 'all' }; },
    getJob() { return null; },
    addJob() { throw new Error('not used'); },
    countJobs() { return {}; },
    setState(input, context) {
        calls.push({ input, context });
        if (input.id === 'missing') return { ok: false, code: 'NO_TARGET' };
        return { ok: true, job: spyJob };
    },
};
registerService(board, spy, { implName: 'board/spy' });

const handlers = new Map();
const serverSocket = { on: (event, fn) => handlers.set(event, fn), data: { role: 'panel', boardBots: new Set() } };
const io = { on: (event, fn) => { if (event === 'connection') fn(serverSocket); }, emit() {} };
const server = attachBoardServer({
    io,
    db: {},
    registry: new Map(),
    validateArgs: () => ({ ok: true, args: {} }),
    now: () => 777,
    broadcast: (event, payload) => events.push({ kind: 'changed', event, payload }),
});

const call = (payload) => new Promise((resolve) => {
    handlers.get('board:set-state')(payload, (ack) => {
        events.push({ kind: 'ack', ack });
        resolve(ack);
    });
});

let pass = 0;
let fail = 0;
async function check(name, fn) {
    try {
        await fn();
        pass += 1;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail += 1;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
}

try {
    await check('attach 不覆盖已注册 service，且 handler 经 controller 调 service.setState', async () => {
        assert.equal(board.__implName(), 'board/spy');
        const ack = await call({ id: 'j-spy', state: 'paused', reason: 'spy', attemptSeq: 2 });
        assert.deepStrictEqual(ack, { ok: true, job: spyJob });
        assert.deepStrictEqual(calls, [{
            input: { id: 'j-spy', state: 'paused', reason: 'spy', attemptSeq: 2 },
            context: { now: 777 },
        }]);
        assert.deepStrictEqual(events[0], {
            kind: 'changed',
            event: 'board:changed',
            payload: { id: 'j-spy', state: 'paused', priority: 5, reason: 'spy' },
        });
        assert.equal(events[1].kind, 'ack');
    });

    await check('service 失败映射为 ack {ok:false,code,reason}，且不广播', async () => {
        events.length = 0;
        const ack = await call({ id: 'missing', state: 'ready' });
        assert.deepStrictEqual(ack, { ok: false, code: 'NO_TARGET', reason: 'NO_TARGET' });
        assert.deepStrictEqual(events.map((e) => e.kind), ['ack']);
    });
} finally {
    server.stop();
    __unregisterForTests(board);
    unbindBoardHandle();
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
