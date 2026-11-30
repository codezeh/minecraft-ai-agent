/**
 * W1.3 board service 读路径单测：真实临时 SQLite + service 门面 + local 实现。
 *
 * 运行：node tools/board_service_unit.mjs
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BOARD_STATES } from '../src/api/board.js';
import { BAD_REQUEST } from '../src/api/protocol_codes.js';
import { board, BOARD_METHODS } from '../src/service/board.js';
import { createLocalBoardImpl } from '../src/logic/board/local.js';
import { bindBoardHandle, unbindBoardHandle } from '../src/logic/board/runtime.js';
import { execSchema } from '../src/dao/board.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';

let pass = 0;
let fail = 0;

function runCase(name, fn) {
    try {
        fn();
        pass++;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail++;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
}

const root = mkdtempSync(join(tmpdir(), 'board-service-unit-'));
const dbPath = join(root, 'board.sqlite');
const db = new DatabaseSync(dbPath);
const handle = { db, dir: root, path: dbPath };

execSchema(db);
const insert = db.prepare(`
    INSERT INTO jobs (
        id, title, skill, assignee, state, priority, args, progress, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

function addRow(id, { state, assignee = null, skill = 'mine', priority, createdAt, args = null, progress = null }) {
    insert.run(
        id,
        id,
        skill,
        assignee,
        state,
        priority,
        args == null ? null : JSON.stringify(args),
        progress == null ? null : JSON.stringify(progress),
        createdAt,
        createdAt,
    );
}

addRow('mine-ready', { state: 'ready', assignee: 'alice', priority: 90, createdAt: 1, args: { count: 2 } });
addRow('shared-ready', { state: 'ready', assignee: null, priority: 80, createdAt: 2 });
addRow('bob-ready', { state: 'ready', assignee: 'bob', skill: 'build', priority: 70, createdAt: 3 });
addRow('mine-running', { state: 'running', assignee: 'alice', skill: 'build', priority: 60, createdAt: 4, progress: { count: 1 } });
addRow('alice-done', { state: 'done', assignee: 'alice', priority: 50, createdAt: 5 });
addRow('shared-done', { state: 'done', assignee: null, priority: 40, createdAt: 6 });
addRow('bob-paused', { state: 'paused', assignee: 'bob', priority: 30, createdAt: 7 });
addRow('mine-blocked', { state: 'blocked', assignee: 'alice', priority: 20, createdAt: 8 });
addRow('mine-claimed', { state: 'claimed', assignee: 'alice', skill: 'build', priority: 10, createdAt: 9 });

bindBoardHandle(handle);
registerService(board, createLocalBoardImpl({ mode: 'local', source: 'unit', reason: 'unit', networkConfig: null }), {
    implName: 'board/local-unit',
});

try {
    runCase('service 方法清单精确为 listJobs/getJob/addJob/setState/countJobs', () => {
        assert.deepStrictEqual([...BOARD_METHODS], ['listJobs', 'getJob', 'addJob', 'setState', 'countJobs']);
        assert.deepStrictEqual(Object.keys(board), ['listJobs', 'getJob', 'addJob', 'setState', 'countJobs']);
    });

    runCase('listJobs 默认 scope=mine，只返回 assignee 为 mine 的单', () => {
        const result = board.listJobs({ mine: 'alice' });
        assert.equal(result.scope, 'mine');
        assert.deepStrictEqual(result.jobs.map((job) => job.id), [
            'mine-ready', 'mine-running', 'alice-done', 'mine-blocked', 'mine-claimed',
        ]);
        assert.equal(Object.hasOwn(result, 'items'), false);
        assert.equal(Object.hasOwn(result, 'total'), false);
    });

    runCase('listJobs claimable 为共享单或 mine，且强制 openOnly', () => {
        const result = board.listJobs({ scope: 'claimable', mine: 'alice' });
        assert.equal(result.scope, 'claimable');
        assert.deepStrictEqual(result.jobs.map((job) => job.id), [
            'mine-ready', 'shared-ready', 'mine-running', 'mine-blocked', 'mine-claimed',
        ]);
    });

    runCase('listJobs all 返回全部，state 优先于 states', () => {
        const all = board.listJobs({ scope: 'all' });
        assert.equal(all.scope, 'all');
        assert.deepStrictEqual(all.jobs.map((job) => job.id), [
            'mine-ready', 'shared-ready', 'bob-ready', 'mine-running', 'alice-done',
            'shared-done', 'bob-paused', 'mine-blocked', 'mine-claimed',
        ]);

        const running = board.listJobs({ scope: 'all', state: 'running', states: ['ready', 'done'] });
        assert.deepStrictEqual(running.jobs.map((job) => job.id), ['mine-running']);
    });

    runCase('listJobs 无 state 时使用 states，并组合 skill/openOnly/limit', () => {
        const ready = board.listJobs({ scope: 'all', states: ['ready'] });
        assert.deepStrictEqual(ready.jobs.map((job) => job.id), ['mine-ready', 'shared-ready', 'bob-ready']);

        const mineOpen = board.listJobs({ scope: 'all', skill: 'mine', openOnly: true });
        assert.deepStrictEqual(mineOpen.jobs.map((job) => job.id), [
            'mine-ready', 'shared-ready', 'bob-paused', 'mine-blocked',
        ]);

        const limited = board.listJobs({ scope: 'all', limit: 2 });
        assert.deepStrictEqual(limited.jobs.map((job) => job.id), ['mine-ready', 'shared-ready']);
    });

    runCase('listJobs claimable 缺 mine 或 scope 非法时返回稳定 BAD_REQUEST', () => {
        for (const query of [{ scope: 'claimable' }, { scope: 'not-a-scope' }]) {
            assert.throws(
                () => board.listJobs(query),
                (err) => err?.code === BAD_REQUEST,
            );
        }
    });

    runCase('getJob 命中时返回 mapper DTO，未命中返回 null', () => {
        const job = board.getJob('mine-ready');
        assert.equal(job.id, 'mine-ready');
        assert.deepStrictEqual(job.args, { count: 2 });
        assert.deepStrictEqual(job.lease, { owner: null, until: null });
        assert.equal(Object.hasOwn(job, 'lease_owner'), false);
        assert.equal(board.getJob('missing-job'), null);
    });

    runCase('countJobs 用全部 BOARD_STATES 补齐 0 值', () => {
        const counts = board.countJobs();
        assert.deepStrictEqual(counts, {
            pending: 0,
            ready: 3,
            claimed: 1,
            running: 1,
            paused: 1,
            blocked: 1,
            done: 2,
            failed: 0,
            cancelled: 0,
        });
        assert.deepStrictEqual(Object.keys(counts), [...BOARD_STATES]);
        assert.equal(Object.values(counts).every((n) => typeof n === 'number'), true);
    });
    runCase('addJob 补 id/默认状态/默认尝试次数并返回 mapper DTO', () => {
        const job = board.addJob({ skill: 'mine', args: { block: 'stone' }, priority: 4 });
        assert.match(job.id, /^j_\d{8}_\d{4}_[a-z0-9]{3,4}$/);
        assert.equal(job.state, 'ready');
        assert.equal(job.maxAttempts, 3);
        assert.deepStrictEqual(job.args, { block: 'stone' });
        assert.equal(job.createdAt, job.updatedAt);
    });

    runCase('setState 合法转移返回更新后的 job，并清掉租约', () => {
        db.prepare("UPDATE jobs SET lease_owner='alice', lease_until=? WHERE id='mine-blocked'").run(Date.now() + 60000);
        const result = board.setState({ id: 'mine-blocked', state: 'ready' });
        assert.equal(result.ok, true);
        assert.equal(result.job.state, 'ready');
        assert.deepStrictEqual(result.job.lease, { owner: null, until: null });
    });

    runCase('setState 的 attemptSeq 不匹配时返回 LEASE_STALE 且不改状态', () => {
        db.prepare("UPDATE jobs SET checkpoint=? WHERE id='mine-ready'").run(JSON.stringify({ attemptSeq: 1 }));
        const stale = board.setState({ id: 'mine-ready', state: 'paused', attemptSeq: 2 });
        assert.equal(stale.ok, false);
        assert.equal(stale.code, 'LEASE_STALE');
        assert.equal(board.getJob('mine-ready').state, 'ready');

        const fresh = board.setState({ id: 'mine-ready', state: 'paused', attemptSeq: 1 });
        assert.equal(fresh.ok, true);
        assert.equal(fresh.job.state, 'paused');
    });

    runCase('setState 对未知状态、非法转移和不存在目标返回稳定错误', () => {
        const unknown = board.setState({ id: 'mine-ready', state: 'waiting' });
        assert.equal(unknown.ok, false);
        assert.equal(unknown.code, 'INTERNAL');

        const illegal = board.setState({ id: 'mine-ready', state: 'done' });
        assert.equal(illegal.ok, false);
        assert.equal(illegal.code, 'INTERNAL');

        const missing = board.setState({ id: 'missing-job', state: 'ready' });
        assert.equal(missing.ok, false);
        assert.equal(missing.code, 'NO_TARGET');
    });


} finally {
    __unregisterForTests(board);
    unbindBoardHandle();
    try { db.close(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);

