import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardClient } from '../src/agent/library/board_client.js';
import { openBoard, addJob, claimFor, setState } from '../src/agent/library/board_store.js';
import { selectChildStates } from '../src/dao/board.js';

const directory = mkdtempSync(join(tmpdir(), 'runtime-queue-benchmark-'));
const samples = [];
function measured(name, run) {
    const durations = [];
    let details;
    for (let i = 0; i < 5; i++) {
        const start = performance.now();
        details = run();
        durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    samples.push({ name, medianMs: Number(durations[2].toFixed(3)), ...details });
}

const { db } = openBoard(directory);
try {
    measured('mirror updates with 5000 active jobs', () => {
        const client = new BoardClient();
        for (let i = 0; i < 5000; i++) client._rememberJob({ id: `active-${i}`, state: 'running' });
        for (let i = 0; i < 10000; i++) client._rememberJob({ id: `active-${i % 5000}`, state: 'running' });
        return { insertions: 15000, retained: client.list().length };
    });
    const prerequisite = addJob(db, { id: 'benchmark-prerequisite', skill: 'obtain', priority: 1, assignee: 'benchmark-bot' }, { now: 1 });
    for (let i = 0; i < 500; i++) addJob(db, {
        id: `benchmark-dependent-${i}`, skill: 'craft', priority: 9, assignee: 'benchmark-bot', dependsOn: [prerequisite.id],
    }, { now: i + 2 });
    let queries = 0;
    const counted = new Proxy(db, { get(target, property) {
        if (property === 'prepare') return (...args) => { queries++; return target.prepare(...args); };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    measured('claim behind 500 waiting tasks', () => {
        queries = 0;
        const result = claimFor(counted, 'benchmark-bot', { now: 1000 });
        const observed = queries;
        setState(db, result.id, 'ready');
        return { statements: observed, claimedId: result.id, waitingTasks: 500 };
    });
    db.exec('BEGIN');
    try {
        for (let i = 0; i < 25000; i++) addJob(db, { id: `history-${i}`, skill: 'obtain', state: 'done' });
        addJob(db, { id: 'indexed-parent', skill: 'first_night', state: 'running' });
        for (let i = 0; i < 6; i++) addJob(db, { id: `indexed-child-${i}`, parentId: 'indexed-parent', skill: 'obtain' });
        db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    measured('200 parent progress reads beside 25000 historical tasks', () => {
        for (let i = 0; i < 200; i++) selectChildStates(db, 'indexed-parent');
        return { reads: 200, historyRows: 25000, childRows: 6 };
    });
    console.log(JSON.stringify({ benchmark: 'runtime queues', node: process.version, samples }, null, 2));
} finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
