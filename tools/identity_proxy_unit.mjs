/** W3b: agent proxy only issues identity RPC when the control-plane channel is live. */
import assert from 'node:assert/strict';
import { serverProxy } from '../src/agent/mindserver_proxy.js';

let pass = 0, fail = 0;
const run = async (name, fn) => {
    try { await fn(); pass++; console.log(`PASS ${name}`); }
    catch (e) { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); }
};

await run('disconnected proxy fails closed without touching a socket', async () => {
    serverProxy.connected = false;
    serverProxy.socket = null;
    assert.deepStrictEqual(await serverProxy.claimIdentity({ code: 'x' }), { ok: false, reason: 'mindserver_unavailable' });
});

await run('claim sends the exact event/payload and resolves the ack', async () => {
    let seen = null;
    serverProxy.connected = true;
    serverProxy.socket = {
        connected: true,
        emit(event, payload, cb) { seen = { event, payload }; cb({ ok: true, marker: 'ack' }); },
    };
    const payload = { code: 'AAAA-BBBB', playerName: 'Zed', uuid: 'uuid-zed' };
    assert.deepStrictEqual(await serverProxy.claimIdentity(payload), { ok: true, marker: 'ack' });
    assert.deepStrictEqual(seen, { event: 'identity-claim', payload });
});

await run('recover uses its distinct event', async () => {
    let event = null;
    serverProxy.connected = true;
    serverProxy.socket = {
        connected: true,
        emit(name, _payload, cb) { event = name; cb({ ok: true }); },
    };
    assert.deepStrictEqual(await serverProxy.recoverIdentity({ code: 'REC' }), { ok: true });
    assert.equal(event, 'identity-recover');
});

await run('invite/revoke use their distinct record events', async () => {
    const seen = [];
    serverProxy.connected = true;
    serverProxy.socket = {
        connected: true,
        emit(name, _payload, cb) { seen.push(name); cb({ ok: true }); },
    };
    assert.deepStrictEqual(await serverProxy.recordInvite({ playerName: 'Bob' }), { ok: true });
    assert.deepStrictEqual(await serverProxy.recordRevoke({ playerName: 'Bob' }), { ok: true });
    assert.deepStrictEqual(seen, ['identity-record-invite', 'identity-record-revoke']);
});

await run('bad ack / emit failure / timeout become semantic failures', async () => {
    serverProxy.connected = true;
    serverProxy.socket = { connected: true, emit(_e, _p, cb) { cb(null); } };
    assert.deepStrictEqual(await serverProxy.claimIdentity({}), { ok: false, reason: 'bad_ack' });

    serverProxy.socket = { connected: true, emit() { throw new Error('gone'); } };
    const emitted = await serverProxy.claimIdentity({});
    assert.equal(emitted.reason, 'emit_error');
    assert.match(emitted.detail, /gone/);

    serverProxy.socket = { connected: true, emit() {} };
    const keepAlive = setTimeout(() => {}, 100);
    try {
        assert.deepStrictEqual(await serverProxy._identityRequest('identity-claim', {}, 10), { ok: false, reason: 'timeout' });
    } finally {
        clearTimeout(keepAlive);
    }
});

serverProxy.connected = false;
serverProxy.socket = null;
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);