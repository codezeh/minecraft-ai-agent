import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardClient } from '../src/agent/library/board_client.js';
import { openBoard, addJob, claimFor, getJob } from '../src/agent/library/board_store.js';

let failures = 0;
function test(name, run) {
    try { run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${error.message}`); }
}

test('updating active mirror entries does not scan the complete cache', () => {
    const client = new BoardClient({ terminalCacheMax: 2 });
    for (let i = 0; i < 100; i++) client._rememberJob({ id: `active-${i}`, state: 'running' });
    let scanned = 0;
    const values = client._byId.values.bind(client._byId);
    client._byId.values = () => { scanned++; return values(); };
    for (let i = 0; i < 100; i++) client._rememberJob({ id: `active-${i}`, state: 'running' });
    assert.equal(scanned, 0, 'active updates must not enumerate the mirror');
});

test('terminal eviction follows latest updates and permits a task to resume', () => {
    const client = new BoardClient({ terminalCacheMax: 2 });
    client._rememberJob({ id: 'first', state: 'done' });
    client._rememberJob({ id: 'second', state: 'done' });
    client._rememberJob({ id: 'first', state: 'ready' });
    client._rememberJob({ id: 'third', state: 'done' });
    assert.ok(client.get('first'));
    client._rememberJob({ id: 'fourth', state: 'done' });
    assert.equal(client.get('second'), null);
    assert.ok(client.get('first'));
    assert.ok(client.get('third'));
    assert.ok(client.get('fourth'));
});

const directory = mkdtempSync(join(tmpdir(), 'board-queue-efficiency-'));
const { db } = openBoard(directory);
try {
    test('one claim batches candidate and dependency reads', () => {
        const prerequisite = addJob(db, { id: 'prerequisite', skill: 'obtain', priority: 1 }, { now: 1 });
        for (let i = 0; i < 120; i++) addJob(db, {
            id: `waiting-${i}`, skill: 'craft', priority: 9, dependsOn: [prerequisite.id],
        }, { now: i + 2 });
        let statements = 0;
        const counted = new Proxy(db, { get(target, property) {
            if (property === 'prepare') return (...args) => { statements++; return target.prepare(...args); };
            const value = target[property];
            return typeof value === 'function' ? value.bind(target) : value;
        } });
        const result = claimFor(counted, 'Alice', { now: 1000 });
        assert.equal(result.id, prerequisite.id);
        assert.ok(statements <= 8, `claim executed ${statements} statements for a single prerequisite`);
        assert.equal(claimFor(db, 'Bob', { now: 1000 }), null);
    });
    test('a prerequisite converged during the same claim pass releases its dependent', () => {
        const complete = addJob(db, { id: 'already-complete', skill: 'obtain', priority: 9, progress: { count: 3, want: 3 } }, { now: 1 });
        const dependent = addJob(db, { id: 'new-dependent', skill: 'craft', priority: 8, dependsOn: [complete.id] }, { now: 2 });
        assert.equal(claimFor(db, 'Carol', { now: 1001 }).id, dependent.id);
        assert.equal(getJob(db, complete.id).state, 'done');
    });
    test('an immediately runnable task does not deserialize an entire backlog', () => {
        for (let i = 0; i < 300; i++) addJob(db, { id: `later-${i}`, skill: 'obtain', priority: 1, assignee: 'Dan' });
        addJob(db, { id: 'run-now', skill: 'obtain', priority: 9, assignee: 'Dan' });
        let loadedRows = 0;
        const counted = new Proxy(db, { get(target, property) {
            if (property === 'prepare') return sql => {
                const statement = target.prepare(sql);
                return new Proxy(statement, { get(query, method) {
                    if (method === 'all') return (...args) => {
                        const rows = query.all(...args);
                        if (/SELECT \* FROM jobs/i.test(sql)) loadedRows += rows.length;
                        return rows;
                    };
                    const value = query[method];
                    return typeof value === 'function' ? value.bind(query) : value;
                } });
            };
            const value = target[property];
            return typeof value === 'function' ? value.bind(target) : value;
        } });
        assert.equal(claimFor(counted, 'Dan').id, 'run-now');
        assert.ok(loadedRows <= 128, `loaded ${loadedRows} complete tasks for an immediate claim`);
    });
    test('a malformed historical dependency cannot poison an otherwise runnable claim batch', () => {
        addJob(db, { id: 'malformed-history', skill: 'craft', priority: 1, assignee: 'Erin', dependsOn: [{ unexpected: 'legacy value' }] });
        addJob(db, { id: 'valid-first', skill: 'obtain', priority: 9, assignee: 'Erin' });
        assert.equal(claimFor(db, 'Erin').id, 'valid-first');
        assert.equal(claimFor(db, 'Erin'), null);
    });
} finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
