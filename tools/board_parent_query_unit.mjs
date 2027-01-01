import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBoard, addJob } from '../src/agent/library/board_store.js';

const directory = mkdtempSync(join(tmpdir(), 'board-parent-query-'));
let db;
try {
    ({ db } = openBoard(directory));
    addJob(db, { id: 'parent', skill: 'first_night', state: 'running' });
    addJob(db, { id: 'child', parentId: 'parent', skill: 'obtain', state: 'ready' });
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT state FROM jobs WHERE parentId = ?').all('parent');
    assert.ok(plan.some(row => /SEARCH jobs/i.test(row.detail)), JSON.stringify(plan));
    assert.ok(!plan.some(row => /SCAN jobs/i.test(row.detail)), 'parent lookups must not scan unrelated task history');
    console.log('PASS parent progress queries use an index instead of scanning all task history');
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_jobs_parent'").all();
    assert.equal(indexes.length, 1);
    db.exec('DROP INDEX idx_jobs_parent');
    db.close();
    ({ db } = openBoard(directory));
    const upgraded = db.prepare('EXPLAIN QUERY PLAN SELECT state FROM jobs WHERE parentId = ?').all('parent');
    assert.ok(upgraded.some(row => /SEARCH jobs/i.test(row.detail)));
    assert.equal(db.prepare('SELECT state FROM jobs WHERE id = ?').get('child').state, 'ready');
    console.log('PASS existing databases gain the query index without changing task data');
} finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
}
