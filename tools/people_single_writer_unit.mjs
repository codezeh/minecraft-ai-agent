/** W3c: the agent command layer has no people-table writer; mindserver service owns it. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const command = read('agent/commands/identity.js');
const logic = read('logic/identity/local.js');
const controller = read('controller/identity_controller.js');

let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

run('agent command does not import or call people_store writers', () => {
    assert.doesNotMatch(command, /people_store\.js/);
    assert.doesNotMatch(command, /\bmutatePeople\s*\(/);
    assert.doesNotMatch(command, /\bensurePerson\s*\(/);
    assert.doesNotMatch(command, /\bfindPerson\s*\(/);
    assert.doesNotMatch(command, /\bPERSON_STATE\b/);
});

run('agent command sends invite/revoke records through RPC', () => {
    assert.match(command, /rpc\.recordInvite\(/);
    assert.match(command, /rpc\.recordRevoke\(/);
    assert.match(command, /actorName:\s*gate\.who\.name/);
});

run('identity service owns invite/revoke people mutations with owner recheck', () => {
    assert.match(logic, /recordInvite\(\{ agentName, playerName, actorName/);
    assert.match(logic, /recordRevoke\(\{ agentName, playerName, actorName/);
    assert.match(logic, /resolveIdentityAuthority/);
    assert.match(logic, /d\.mutatePeople\(\(store\) =>/);
});

run('controller exposes only agent-only invite/revoke record RPC', () => {
    assert.match(controller, /socket\.on\('identity-record-invite'/);
    assert.match(controller, /socket\.on\('identity-record-revoke'/);
    assert.match(controller, /identityService\.recordInvite\(/);
    assert.match(controller, /identityService\.recordRevoke\(/);
    assert.match(controller, /handleIdentityRpc\('identity-record-invite'/);
    assert.match(controller, /handleIdentityRpc\('identity-record-revoke'/);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);