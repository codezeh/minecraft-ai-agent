/** W2A.2: panel job request/response contracts. */
import assert from 'node:assert/strict';
import { SCHEMAS, listEventSchemas, parseEvent, parseEventResponse } from '../src/api/index.js';
import * as jobs from '../src/api/jobs.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
}

const frame = {
    id: 'job-1700000000000-abcdef', agent: 'alpha', command: '!collectBlocks',
    message: '!collectBlocks("oak_log",4)', state: 'running', attempt: 1,
    retryOf: null, previousFailure: null, progress: { done: 2, total: 4 },
    reason: null, detail: null, settledBy: null, executed: true,
    executedAt: 1700000000001, executedLabel: 'collectBlocks',
    createdAt: 1700000000000, updatedAt: 1700000000002,
    startedAt: 1700000000001, endedAt: null, why: null,
};

check('JobState only accepts the five real states', () => {
    for (const state of ['accepted', 'running', 'succeeded', 'failed', 'cancelled']) {
        assert.equal(jobs.JobState.safeParse(state).success, true);
    }
    assert.equal(jobs.JobState.safeParse('bogus').success, false);
});

check('JobFrame accepts a full wire snapshot and requires id', () => {
    assert.equal(jobs.JobFrame.safeParse(frame).success, true);
    const bad = { ...frame }; delete bad.id;
    const parsed = jobs.JobFrame.safeParse(bad);
    assert.equal(parsed.success, false);
    assert.ok(parsed.error.issues.some((i) => i.path.includes('id')));
});

check('positional request tuples match the real socket shapes', () => {
    assert.equal(jobs.JobListRequest.safeParse(['botA', { limit: 3 }]).success, true);
    assert.equal(jobs.JobListRequest.safeParse(['botA', null]).success, true);
    assert.equal(jobs.JobStopRequest.safeParse(['botA', 'job-1']).success, true);
    assert.equal(jobs.JobRetryRequest.safeParse(['botA', 'job-1']).success, true);
    assert.equal(jobs.JobStateRequest.safeParse(['botA', frame]).success, true);
    assert.equal(jobs.JobChangedPayload.safeParse(['botA', frame]).success, true);
});

check('list/stop/retry responses accept agent ack and service failure', () => {
    assert.equal(jobs.JobListResponse.safeParse({ ok: true, jobs: [frame] }).success, true);
    assert.equal(jobs.JobStopResponse.safeParse({ ok: true, state: 'cancelled', interrupted: true }).success, true);
    assert.equal(jobs.JobRetryResponse.safeParse({ ok: true, jobId: 'job-2', state: 'accepted' }).success, true);
    assert.equal(jobs.JobListResponse.safeParse({ ok: false, code: 'BAD_REQUEST', message: 'timeout' }).success, true);
    assert.equal(jobs.JobStopResponse.safeParse({ ok: false, reason: 'job_terminal' }).success, true);
});

check('all job events are registered and SCHEMAS exposes generated names', () => {
    const events = new Set(listEventSchemas());
    for (const event of ['job:list', 'job:stop', 'job:retry', 'job:state', 'job:changed']) {
        assert.ok(events.has(event), `${event} missing`);
    }
    for (const name of ['JobState', 'JobFrame', 'JobListRequest', 'JobListResponse', 'JobStopRequest', 'JobStopResponse', 'JobRetryRequest', 'JobRetryResponse', 'JobStateRequest', 'JobChangedPayload']) {
        assert.ok(Object.prototype.hasOwnProperty.call(SCHEMAS, name), `${name} missing from SCHEMAS`);
    }
});

check('parseEvent accepts tuples and preserves failure as data', () => {
    assert.equal(parseEvent('job:list', ['botA', { limit: 3 }]).ok, true);
    const bad = parseEvent('job:stop', ['botA', '']);
    assert.equal(bad.ok, false);
    assert.ok(bad.reason.includes('job:stop'));
});

check('job:state is a one-way event with no response contract', () => {
    assert.throws(
        () => parseEventResponse('job:state', { ok: true }),
        /没有声明 response/,
    );
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
