/**
 * W1 set-state 接线测试：真实 socket handler → controller → service → logic。
 *
 * 锁定迁移风险：
 *   ① board:set-state 走 controller/service，不是旧的直接 board_store 分支；
 *   ② socket adapter 的身份、assignee 与租约归属校验没有因为迁移而丢失；
 *   ③ adapter 注入的时钟会传到 logic，不被 Date.now() 偷换。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addJob, getJob, openBoard } from '../src/agent/library/board_store.js';
import { attachBoardServer } from '../src/agent/library/board_server.js';

const root = mkdtempSync(join(tmpdir(), 'board-set-state-unit-'));
const opened = openBoard(root);
const db = opened.db;
const handlers = new Map();
const serverSocket = { on: (event, fn) => handlers.set(event, fn), data: { role: 'panel', boardBots: new Set() } };
const io = { on: (event, fn) => { if (event === 'connection') fn(serverSocket); }, emit() {} };
let testNow = 1000;
const server = attachBoardServer({
    io,
    db,
    registry: new Map(),
    validateArgs: () => ({ ok: true, args: {} }),
    now: () => testNow,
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

async function call(event, payload) {
    return new Promise((resolve) => {
        const handler = handlers.get(event);
        assert.ok(handler, `${event} handler missing`);
        handler(payload, resolve);
    });
}

try {
    const panelJob = addJob(db, {
        id: 'j-set-panel', skill: 'collect', args: {}, state: 'ready', assignee: null,
    });

    await check('panel 可以取消共享单，且使用 adapter 注入的时钟', async () => {
        const ack = await call('board:set-state', {
            id: panelJob.id,
            state: 'cancelled',
            reason: 'unit panel',
        });
        assert.equal(ack.ok, true);
        assert.equal(ack.job.state, 'cancelled');
        assert.equal(ack.job.updatedAt, testNow);
        assert.equal(getJob(db, panelJob.id).state, 'cancelled');
    });

    serverSocket.data.role = 'agent';
    serverSocket.data.agentName = 'alpha';
    serverSocket.data.boardBots = new Set(['alpha']);

    const assignedJob = addJob(db, {
        id: 'j-set-assigned', skill: 'collect', args: {}, state: 'ready', assignee: 'beta',
    });
    await check('agent 不能修改分配给别人的无租约单，返回 NO_PERMISSION', async () => {
        const ack = await call('board:set-state', { id: assignedJob.id, state: 'cancelled' });
        assert.equal(ack.ok, false);
        assert.equal(ack.code, 'NO_PERMISSION');
        assert.equal(getJob(db, assignedJob.id).state, 'ready');
    });

    // 用直接从库里造出的活租约模拟“另一只 bot 正在跑”，避免测试依赖 claim 的调度细节。
    const ownedJob = addJob(db, {
        id: 'j-set-owned', skill: 'collect', args: {}, state: 'claimed', assignee: 'alpha',
    });
    db.prepare("UPDATE jobs SET lease_owner='beta', lease_until=? WHERE id=?").run(testNow + 60000, ownedJob.id);
    await check('agent 不能修改别人持有的活租约单，返回 LEASE_LOST', async () => {
        const ack = await call('board:set-state', { id: ownedJob.id, state: 'cancelled' });
        assert.equal(ack.ok, false);
        assert.equal(ack.code, 'LEASE_LOST');
        assert.equal(getJob(db, ownedJob.id).state, 'claimed');
    });
} finally {
    server.stop();
    try { db.close(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
