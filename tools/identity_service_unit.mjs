/** W3: identity panel writes go through the local service without changing wire semantics. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalIdentityImpl } from '../src/logic/identity/local.js';

const root = mkdtempSync(join(tmpdir(), 'identity-service-unit-'));
const prevRoot = process.env.MC_BOTS_ROOT;
process.env.MC_BOTS_ROOT = root;

let pass = 0, fail = 0;
const run = (name, fn) => {
    try { fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

try {
    const identityStore = await import('../src/mindcraft/identity_store.js');
    const peopleStore = await import('../src/mindcraft/people_store.js');
    const offline = await import('../src/mindcraft/offline_identity_risk.js');
    const identityAuthority = await import('../src/mindcraft/identity_authority.js');

    const audit = [];
    const deps = {
        ...identityStore,
        ...peopleStore,
        ...identityAuthority,
        readServerOnlineMode: offline.readServerOnlineMode,
        resolveIdentityPolicy: offline.resolveIdentityPolicy,
        rootSettings: { identity_binding: { offline_owner_mode: 'session', offline_session_minutes: 60 } },
        recordIdentityEvent: (...args) => audit.push(args),
        log: () => {},
        warn: () => {},
    };
    const impl = createLocalIdentityImpl(deps);
    const AGENT = 'botService';

    let firstCode = null;
    run('issueBindingCode writes one code and returns only the issuance receipt', () => {
        const out = impl.issueBindingCode({ agentName: AGENT, sessionId: 's1' }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.equal(out.agent, AGENT);
        assert.match(out.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        assert.equal(out.ttlMs, identityStore.DEFAULT_CODE_TTL_MS);
        assert.equal(typeof out.expiresAt, 'number');
        firstCode = out.code;
        assert.equal(audit.at(-1)[0], 'identity.invite');
    });

    run('status never returns the pending binding-code plaintext', () => {
        const out = impl.status({ agentName: AGENT });
        assert.equal(out.ok, true);
        assert.equal(out.pendingCodes.length, 1);
        assert.equal(Object.hasOwn(out.pendingCodes[0], 'code'), false);
        assert.equal(JSON.stringify(out).includes(firstCode), false);
    });

    let personId = null;
    run('bindPlayer creates the authoritative person and the per-agent binding', () => {
        const out = impl.bindPlayer({
            agentName: AGENT, playerName: 'Zed', uuid: 'uuid-zed', level: 'owner',
        }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.equal(out.name, 'Zed');
        assert.equal(out.level, 'owner');
        const status = impl.status({ agentName: AGENT });
        assert.equal(status.bindings.some((b) => b.uuid === 'uuid-zed' && b.level === 'owner'), true);
        assert.equal(status.peopleTotal, 1);
        personId = status.people[0].id;
        assert.equal(status.thisBotPerson.id, personId);
    });

    run('unbind removes only the per-agent binding cache', () => {
        const out = impl.unbind({ agentName: AGENT, uuid: 'uuid-zed' }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.equal(out.removed, 1);
        const status = impl.status({ agentName: AGENT });
        assert.equal(status.bindings.length, 0);
        assert.equal(status.peopleTotal, 1);
    });

    let recoveryCode = null;
    run('recovery issue stores only a hash and returns the plaintext once', () => {
        const out = impl.issueRecoveryCode({ personId }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.match(out.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        recoveryCode = out.code;
        const raw = readFileSync(peopleStore.peopleFileOf(), 'utf8');
        assert.equal(raw.includes(recoveryCode), false);
        assert.equal(impl.status({ agentName: AGENT }).recoveries.length, 1);
    });

    run('recovery revoke removes the unused recovery code', () => {
        const out = impl.revokeRecoveryCodes({ personId }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.equal(out.removed, 1);
        assert.equal(impl.status({ agentName: AGENT }).recoveries.length, 0);
    });

    run('relink changes people ownership but does not recreate a binding cache', () => {
        const out = impl.relinkAvatar({ agentName: AGENT, personId }, { sourceIp: '127.0.0.1' });
        assert.equal(out.ok, true);
        assert.equal(out.person, 'Zed');
        const status = impl.status({ agentName: AGENT });
        assert.equal(status.thisBotPerson.id, personId);
        assert.equal(status.bindings.length, 0);
    });

    run('claim consumes the code and writes people + identity cache on the server path', () => {
        const out = impl.claim({ agentName: AGENT, code: firstCode, playerName: 'Zed', uuid: 'uuid-zed' });
        assert.equal(out.ok, true);
        assert.equal(out.level, 'owner');
        assert.equal(out.weak, false);
        const status = impl.status({ agentName: AGENT });
        assert.equal(status.bindings.some((b) => b.uuid === 'uuid-zed'), true);
        assert.equal(status.peopleTotal, 1);
        assert.equal(status.pendingCodes.length, 0);
    });

    run('claim is single-use and never reports success on replay', () => {
        const out = impl.claim({ agentName: AGENT, code: firstCode, playerName: 'Zed', uuid: 'uuid-zed' });
        assert.equal(out.ok, false);
        assert.ok(['invalid', 'no-codes'].includes(out.reason));
    });

    run('recordInvite/recordRevoke are server-side people writes with owner recheck', () => {
        const denied = impl.recordInvite({
            agentName: AGENT, playerName: 'IntruderTarget', actorName: 'Mallory', uuid: 'uuid-mallory',
        });
        assert.equal(denied.ok, false);
        assert.equal(impl.status({ agentName: AGENT }).people.some((p) => p.name === 'IntruderTarget'), false);

        const invited = impl.recordInvite({
            agentName: AGENT, playerName: 'FriendA', actorName: 'Zed', uuid: 'uuid-zed',
        });
        assert.equal(invited.ok, true);
        assert.equal(invited.created, true);
        const friend = impl.status({ agentName: AGENT }).people.find((p) => p.name === 'FriendA');
        assert.equal(friend.state, 'active');
        assert.equal(friend.invited_by, 'Zed');

        const revoked = impl.recordRevoke({
            agentName: AGENT, playerName: 'FriendA', actorName: 'Zed', uuid: 'uuid-zed',
        });
        assert.equal(revoked.ok, true);
        assert.equal(revoked.changed, true);
        assert.equal(impl.status({ agentName: AGENT }).people.find((p) => p.name === 'FriendA').state, 'revoked');
    });

    run('recover consumes a person recovery code and writes the target agent cache', () => {
        const issued = impl.issueRecoveryCode({ personId }, { sourceIp: '127.0.0.1' });
        assert.equal(issued.ok, true);
        const out = impl.recover({
            agentName: 'botRecover', code: issued.code, playerName: 'Zed', uuid: 'uuid-recover',
        });
        assert.equal(out.ok, true);
        assert.equal(out.person.id, personId);
        assert.equal(out.retired, 0);
        const status = impl.status({ agentName: 'botRecover' });
        assert.equal(status.bindings.some((b) => b.uuid === 'uuid-recover' && b.level === 'owner'), true);
        assert.equal(status.thisBotPerson.id, personId);
    });

    run('revokeSessionCodes clears only that panel session across supplied agents', () => {
        const issued = impl.issueBindingCode({ agentName: AGENT, sessionId: 'disconnect-me' });
        assert.equal(issued.ok, true);
        const out = impl.revokeSessionCodes({ sessionId: 'disconnect-me', agentNames: [AGENT] });
        assert.equal(out.ok, true);
        assert.equal(out.removed, 1);
        const status = impl.status({ agentName: AGENT });
        assert.equal(status.pendingCodes.some((c) => c.sessionId === 'disconnect-me'), false);
    });
} finally {
    if (prevRoot === undefined) delete process.env.MC_BOTS_ROOT;
    else process.env.MC_BOTS_ROOT = prevRoot;
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);