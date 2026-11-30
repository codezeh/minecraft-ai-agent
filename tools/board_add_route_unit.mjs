/**
 * board:add 接线守卫：真实 handler 必须经 controller → service 落库。
 *
 * 用已注册的 spy service 替代 local 实现，防止“测试看起来通过、handler 却仍直接调
 * board_store.addJob”的假接线。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openBoard } from '../src/agent/library/board_store.js';
import { attachBoardServer } from '../src/agent/library/board_server.js';
import { board } from '../src/service/board.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import { unbindBoardHandle } from '../src/logic/board/runtime.js';

const root = mkdtempSync(join(tmpdir(), 'board-add-route-unit-'));
const opened = openBoard(root);
const calls = [];
const events = [];
const sentinel = { id: 'j-spy-added', state: 'ready', priority: 5 };
const spy = {
    listJobs() { return { jobs: [], scope: 'all' }; },
    getJob() { return null; },
    countJobs() { return {}; },
    setState() { throw new Error('not used'); },
    addJob(input, context) {
        calls.push({ input, context });
        return sentinel;
    },
};
registerService(board, spy, { implName: 'board/add-spy' });

const handlers = new Map();
const serverSocket = { on: (event, fn) => handlers.set(event, fn), data: { role: 'panel', boardBots: new Set() } };
const io = { on: (event, fn) => { if (event === 'connection') fn(serverSocket); }, emit() {} };
const server = attachBoardServer({
    io,
    db: opened.db,
    registry: new Map([['collect', {}]]),
    validateArgs: () => ({ ok: true, args: {} }),
    now: () => 999,
    broadcast: (event, payload) => events.push({ kind: 'changed', event, payload }),
});

const ack = await new Promise((resolve) => {
    handlers.get('board:add')({ skill: 'collect', args: {}, priority: 5 }, (result) => {
        events.push({ kind: 'ack', result });
        resolve(result);
    });
});

let pass = 0;
let fail = 0;
try {
    assert.equal(board.__implName(), 'board/add-spy');
    assert.deepStrictEqual(ack, { ok: true, id: 'j-spy-added', job: sentinel });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input.skill, 'collect');
    assert.deepStrictEqual(calls[0].context, { now: 999 });
    assert.deepStrictEqual(events[0], {
        kind: 'changed',
        event: 'board:changed',
        payload: { id: 'j-spy-added', state: 'ready', priority: 5, reason: 'added' },
    });
    assert.equal(events[1].kind, 'ack');
    pass = 1;
    console.log('PASS board:add 经 controller → spy service，且先广播后 ack');
} catch (e) {
    fail = 1;
    console.log(`FAIL board:add 接线: ${e?.message ?? e}`);
} finally {
    server.stop();
    __unregisterForTests(board);
    unbindBoardHandle();
    try { opened.db.close(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
