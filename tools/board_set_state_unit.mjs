/**
 * W1 set-state 接线测试：真实 socket handler → controller → service → logic。
 *
 * 这里不测状态机细节（board_service_unit 已覆盖），只锁定两件迁移风险：
 *   ① board:set-state 确实走 controller/service，不是旧的直接 board_store 分支；
 *   ② socket adapter 的身份/租约归属校验没有因为迁移而丢失。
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
const server = attachBoardServer({ io, db, registry: new Map(), validateArgs: () => ({ ok: true, args: {} }) });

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

    await check('panel 可以取消共享单，ack 返回更新后的 job', async () => {
        const ack = await call('board:set-state', {
            id: panelJob.id,
            state: 'cancelled',
            reason: 'unit panel',
        });
        assert.equal(ack.ok, true);
        assert.equal(ack.job.state, 'cancelled');
        assert.equal(getJob(db, panelJob.id).state, 'cancelled');
    });

    // 用直接从库里造出的活租约模拟“另一只 bot 正在跑”，避免测试依赖 claim 的调度细节。
    const ownedJob = addJob(db, {
        id: 'j-set-owned', skill: 'collect', args: {}, state: 'claimed', assignee: 'beta',
    });
    db.prepare("UPDATE jobs SET lease_owner='beta', lease_until=? WHERE id=?").run(Date.now() + 60000, ownedJob.id);
    serverSocket.data.role = 'agent';
    serverSocket.data.agentName = 'alpha';
    serverSocket.data.boardBots = new Set(['alpha']);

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
