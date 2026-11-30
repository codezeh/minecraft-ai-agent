/** W3b: identity claim/recover RPC wire contracts stay strict and command-compatible. */
import assert from 'node:assert/strict';
import {
    IdentityClaimRequest,
    IdentityClaimResponse,
    IdentityRecoverRequest,
    IdentityRecoverResponse,
    IdentityRecordInviteRequest,
    IdentityRecordInviteResponse,
    IdentityRecordRevokeRequest,
    IdentityRecordRevokeResponse,
} from '../src/api/identity.js';

let pass = 0;
let fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

run('claim request is strict and has no client-supplied agentName', () => {
    const ok = IdentityClaimRequest.safeParse({ code: 'AAAA-BBBB', playerName: 'Zed', uuid: 'uuid-zed' });
    assert.equal(ok.success, true);
    const spoof = IdentityClaimRequest.safeParse({ code: 'AAAA-BBBB', playerName: 'Zed', uuid: null, agentName: 'victim' });
    assert.equal(spoof.success, false);
});

run('claim success wire parses', () => {
    assert.equal(IdentityClaimResponse.safeParse({
        ok: true, agent: 'botA', name: 'Zed', uuid: 'uuid-zed',
        level: 'owner', weak: false, sessionId: 'panel-1',
    }).success, true);
});

run('claim failure allows only actionable detail fields', () => {
    assert.equal(IdentityClaimResponse.safeParse({ ok: false, reason: 'avatar-taken', ownerName: 'Fay' }).success, true);
    assert.equal(IdentityClaimResponse.safeParse({ ok: false, reason: 'bad', token: 'secret' }).success, false);
});

run('recover request/success wire parse', () => {
    assert.equal(IdentityRecoverRequest.safeParse({ code: 'AAAA-BBBB-CCCC', playerName: 'Zed', uuid: null }).success, true);
    assert.equal(IdentityRecoverResponse.safeParse({
        ok: true, agent: 'botA', name: 'Zed', uuid: null, level: 'owner',
        person: { id: 'p1', name: 'Zed' }, retired: 1,
    }).success, true);
});

run('recover partial failure can report the person already linked', () => {
    assert.equal(IdentityRecoverResponse.safeParse({
        ok: false, reason: 'identity-write-failed', detail: 'lock-busy',
        person: { id: 'p1', name: 'Zed' }, retired: 1,
    }).success, true);
});

run('invite/revoke record contracts reject spoofed agentName', () => {
    const payload = { playerName: 'Bob', actorName: 'Zed', uuid: 'uuid-zed' };
    assert.equal(IdentityRecordInviteRequest.safeParse(payload).success, true);
    assert.equal(IdentityRecordRevokeRequest.safeParse(payload).success, true);
    assert.equal(IdentityRecordInviteRequest.safeParse({ ...payload, agentName: 'victim' }).success, false);
});

run('invite/revoke success wires parse', () => {
    assert.equal(IdentityRecordInviteResponse.safeParse({
        ok: true, player: { id: 'p1', name: 'Bob' }, created: true,
    }).success, true);
    assert.equal(IdentityRecordRevokeResponse.safeParse({
        ok: true, changed: true, person: { id: 'p1', name: 'Bob' },
    }).success, true);
    assert.equal(IdentityRecordRevokeResponse.safeParse({
        ok: true, changed: false, person: null,
    }).success, true);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);