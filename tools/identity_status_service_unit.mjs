/** W3.1: identity status read path goes through service/logic. */
import assert from 'node:assert/strict';
import { createLocalIdentityImpl } from '../src/logic/identity/local.js';
import { identity, IDENTITY_METHODS } from '../src/service/identity.js';

let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};
const deps = {
    readStore: (file) => ({
        store: file.includes('codes') ? { codes: [{ code: 'x', expiresAt: 10, sessionId: 's' }] } : { bindings: [{ uuid: 'u', name: 'p', level: 'owner' }] },
        corrupt: false,
        backup: null,
    }),
    codesFileOf: (name) => `${name}/codes`,
    identityFileOf: (name) => `${name}/identity`,
    previewStatus: (store) => store.codes ? { codes: store.codes } : { bindings: store.bindings },
    readPeopleStore: () => ({ store: { people: [{ id: 'p1', name: 'owner' }], avatars: [] }, corrupt: false, backup: null }),
    peopleFileOf: () => 'people',
    previewPeople: (store) => ({ people: store.people, total: 1 }),
    previewRecoveries: () => [],
    personForAvatar: () => ({ person: { id: 'p1', name: 'owner', state: 'active' } }),
    readServerOnlineMode: () => ({ onlineMode: false, source: 'server.properties' }),
    resolveIdentityPolicy: () => ({ effective: 'session', uuidTrusted: false, sessionMinutes: 60, reason: 'offline' }),
    rootSettings: { identity_binding: { offline_owner_mode: 'session', offline_session_minutes: 60 } },
    warn: () => {},
};
const impl = createLocalIdentityImpl(deps);

run('service facade exposes status', () => {
    assert.deepStrictEqual([...IDENTITY_METHODS], [
        'status', 'issueBindingCode', 'bindPlayer', 'unbind',
        'issueRecoveryCode', 'revokeRecoveryCodes', 'relinkAvatar', 'revokeSessionCodes',
        'claim', 'recover', 'recordInvite', 'recordRevoke',
    ]);
    assert.deepStrictEqual(Object.keys(identity), [...IDENTITY_METHODS]);
});

run('status returns the existing identity-status wire fields', () => {
    assert.deepStrictEqual(impl.status({ agentName: 'botA' }), {
        ok: true,
        agent: 'botA',
        mode: { onlineMode: false, source: 'server.properties', effective: 'session', uuidTrusted: false, sessionMinutes: 60, reason: 'offline' },
        modeError: null,
        corrupt: false,
        backup: null,
        codesCorrupt: false,
        codesBackup: null,
        pendingCodes: [{ expiresAt: 10, sessionId: 's' }],
        bindings: [{ uuid: 'u', name: 'p', level: 'owner' }],
        people: [{ id: 'p1', name: 'owner' }],
        peopleTotal: 1,
        peopleCorrupt: false,
        peopleBackup: null,
        recoveries: [],
        thisBotPerson: { id: 'p1', name: 'owner', state: 'active' },
    });
});

run('mode read failure is exposed as modeError without failing status', () => {
    const bad = {
        ...deps,
        readServerOnlineMode: () => { throw new Error('properties missing'); },
    };
    const r = createLocalIdentityImpl(bad).status({ agentName: 'botA' });
    assert.equal(r.ok, true);
    assert.equal(r.mode, null);
    assert.match(r.modeError, /properties missing/);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
