/** W3.1: identity-status wire contract stays compatible and never exposes code plaintext. */
import assert from 'node:assert/strict';
import {
    IdentityStatusRequest,
    IdentityStatusResponse,
} from '../src/api/identity.js';

let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

const success = {
    ok: true,
    agent: 'botA',
    mode: {
        onlineMode: false,
        source: 'server.properties',
        effective: 'session',
        uuidTrusted: false,
        sessionMinutes: 60,
        reason: 'offline',
    },
    modeError: null,
    corrupt: false,
    backup: null,
    codesCorrupt: false,
    codesBackup: null,
    pendingCodes: [{ expiresAt: 123, sessionId: 'socket-1' }],
    bindings: [{
        uuid: 'uuid-1', name: 'Zed', level: 'owner', boundAt: 1,
        expiresAt: 0, expired: false, weak: true,
    }],
    people: [{
        id: 'p1', name: 'Zed', aliases: [], state: 'active', avatars: ['botA'],
        retired_avatars: [], invited_by: null, invited_at: 0, revoked_by: null, revoked_at: 0,
    }],
    peopleTotal: 1,
    peopleCorrupt: false,
    peopleBackup: null,
    recoveries: [{ id: 'r1', person_id: 'p1', created_at: 1, expires_at: 2, created_by: 'panel' }],
    thisBotPerson: { id: 'p1', name: 'Zed', state: 'active' },
};

run('positional request is a non-empty one-tuple', () => {
    assert.equal(IdentityStatusRequest.safeParse(['botA']).success, true);
    assert.equal(IdentityStatusRequest.safeParse(['']).success, false);
    assert.equal(IdentityStatusRequest.safeParse([]).success, false);
});

run('current success wire parses', () => {
    assert.equal(IdentityStatusResponse.safeParse(success).success, true);
});

run('legacy failure wire parses', () => {
    assert.equal(IdentityStatusResponse.safeParse({ ok: false, reason: 'panel_only' }).success, true);
});

run('pendingCodes rejects accidental binding-code plaintext', () => {
    const leaked = structuredClone(success);
    leaked.pendingCodes[0].code = 'AAAA-BBBB';
    assert.equal(IdentityStatusResponse.safeParse(leaked).success, false);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);