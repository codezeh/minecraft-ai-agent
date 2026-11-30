/**
 * W2A.1: panel job protocol is a pure model leaf; legacy path must remain compatible.
 *
 * Run: node tools/job_protocol_entity_unit.mjs
 */
import assert from 'node:assert/strict';
import * as entity from '../src/model/entity/panel_job.js';
import * as legacy from '../src/agent/library/panel_job_protocol.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
    try {
        fn();
        pass++;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail++;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
}

check('states/terminal set are unchanged', () => {
    assert.deepEqual(Object.values(entity.JOB_STATE), ['accepted', 'running', 'succeeded', 'failed', 'cancelled']);
    assert.deepEqual(entity.TERMINAL_STATES, ['succeeded', 'failed', 'cancelled']);
});
check('legacy path re-exports the same constants', () => {
    assert.strictEqual(legacy.JOB_STATE, entity.JOB_STATE);
    assert.strictEqual(legacy.TERMINAL_STATES, entity.TERMINAL_STATES);
    assert.strictEqual(legacy.JOB_ID_RE, entity.JOB_ID_RE);
    assert.strictEqual(legacy.MAX_JOBS, entity.MAX_JOBS);
});
check('classification and id generation have parity', () => {
    const input = '!collectBlocks("oak_log",4)';
    assert.deepEqual(legacy.classifyPanelMessage(input), entity.classifyPanelMessage(input));
    assert.match(entity.newJobId(1700000000000), entity.JOB_ID_RE);
    assert.match(legacy.newJobId(1700000000000), entity.JOB_ID_RE);
});
check('side-effect command table is preserved', () => {
    assert.deepEqual(legacy.SIDE_EFFECT_COMMANDS, entity.SIDE_EFFECT_COMMANDS);
    assert.deepEqual(legacy.NOT_SIDE_EFFECT_COMMANDS, entity.NOT_SIDE_EFFECT_COMMANDS);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
