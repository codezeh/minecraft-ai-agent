import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstNight } from '../src/agent/library/strat_first_night.js';
import { openBoard, addJob, claimFor, listJobs, setState } from '../src/agent/library/board_store.js';

async function runScenario({ failAt = 0, throwAt = 0, failPublishAt = 0, interruptAt = 0 } = {}) {
    const rows = new Map();
    const operations = [];
    const agent = { name: 'Alice', bot: { interrupt_code: false } };
    let adds = 0;
    let published = 0;
    const board = {
        add(row) {
            adds++;
            if (adds === throwAt) throw new Error('connection closed');
            if (adds === failAt) return { ok: false, code: 'TOO_MUCH', message: 'board limit reached' };
            const id = `job-${adds}`;
            rows.set(id, { id, ...row });
            operations.push({ kind: 'add', id, state: row.state });
            if (adds === interruptAt) agent.bot.interrupt_code = true;
            return { ok: true, data: { id, job: rows.get(id) } };
        },
        setState(id, state) {
            if (state === 'ready' && ++published === failPublishAt) return { ok: false, message: 'publish failed' };
            const row = rows.get(id);
            assert.ok(row, `unknown job ${id}`);
            row.state = state;
            operations.push({ kind: 'state', id, state });
            return { ok: true, data: { job: row } };
        },
    };
    const result = await firstNight(agent, { board, inventory: {}, timeOfDay: 14000, foodCount: 0 });
    return { result, rows, operations, adds };
}

for (const scenario of [{ failAt: 2 }, { failAt: 4 }, { throwAt: 3 }, { failPublishAt: 2 }, { interruptAt: 2 }]) {
    const { result, rows, adds } = await runScenario(scenario);
    assert.equal(result.ok, false, `failure must propagate for ${JSON.stringify(scenario)}`);
    assert.ok([...rows.values()].every((row) => row.state === 'cancelled'), 'partial job trees must be cancelled');
    if (scenario.failAt) assert.equal(adds, scenario.failAt, 'no child may be added after a rejected predecessor');
    console.log(`PASS partial first-night creation is rolled back ${JSON.stringify(scenario)}`);
}

{
    const { result, rows, operations } = await runScenario();
    assert.equal(result.ok, true);
    const lastAdd = operations.findLastIndex((op) => op.kind === 'add');
    assert.ok(operations.slice(0, lastAdd + 1).every((op) => op.kind !== 'state' || op.state !== 'ready'));
    const children = [...rows.values()].filter((row) => row.parentId);
    assert.ok(children.length > 0);
    assert.ok(children.every((row) => row.state === 'ready'));
    const table = children.find((row) => row.args?.item === 'crafting_table');
    const wood = children.find((row) => row.args?.item === 'oak_log');
    assert.deepEqual(table.dependsOn, [wood.id]);
    console.log('PASS the complete first-night tree is created before its children become runnable');
}

{
    const dir = mkdtempSync(join(tmpdir(), 'first-night-staged-board-'));
    const { db } = openBoard(dir);
    try {
        const board = {
            add(row) {
                const job = addJob(db, row);
                assert.equal(claimFor(db, 'Alice'), null, 'the scheduler cannot claim a partially created plan');
                return { ok: true, data: { id: job.id, job } };
            },
            setState(id, state) { return setState(db, id, state); },
        };
        const result = await firstNight({ name: 'Alice', bot: {} }, { board, inventory: {}, timeOfDay: 14000, foodCount: 0 });
        assert.equal(result.ok, true);
        const jobs = listJobs(db);
        assert.equal(jobs.filter((job) => job.parentId === result.data.parentId).length, 6);
        assert.ok(claimFor(db, 'Alice'), 'a complete published plan becomes claimable');
        console.log('PASS real SQLite scheduling cannot execute an incomplete first-night plan');
    } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    }
}
