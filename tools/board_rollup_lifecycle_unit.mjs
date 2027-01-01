import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBoard, addJob, getJob, rollupParent } from '../src/agent/library/board_store.js';

const dir = mkdtempSync(join(tmpdir(), 'board-rollup-lifecycle-'));
const handle = openBoard(dir);
let failures = 0;
try {
    for (const [states, wanted] of [[['blocked', 'pending'], 'running'], [['done', 'cancelled'], 'cancelled']]) {
        const parent = addJob(handle.db, { skill: 'first_night', state: 'running' });
        for (const state of states) addJob(handle.db, { skill: 'obtain', parentId: parent.id, state });
        rollupParent(handle.db, parent.id);
        try {
            assert.equal(getJob(handle.db, parent.id).state, wanted);
            console.log(`PASS child states ${states.join(',')} leave parent ${wanted}`);
        } catch (error) {
            failures++;
            console.error(`FAIL child states ${states.join(',')} ${error.message}`);
        }
    }
} finally {
    handle.db.close();
    rmSync(dir, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
