/** W3 config service behavior: wire parity, CAS, confirm, rollback, redaction. */
import assert from 'node:assert/strict';
import {
    existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalConfigImpl } from '../src/logic/config/local.js';
import { hashOfText, writeFileWithBackup } from '../src/logic/config/io.js';
import { readServerOnlineMode, resolveIdentityPolicy } from '../src/logic/config/policy.js';
import { readServerOnlineMode as legacyReadServerOnlineMode, resolveIdentityPolicy as legacyResolveIdentityPolicy } from '../src/mindcraft/offline_identity_risk.js';
import { createRemoteConfigImpl } from '../src/logic/config/remote.js';
import { NotImplementedError } from '../src/model/errors.js';
import { CONFIG_ERROR } from '../src/model/config_error.js';

let pass = 0;
let fail = 0;
const run = async (name, fn) => {
    try {
        await fn();
        pass += 1;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail += 1;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
};

const SETTINGS = [
    'export default {',
    '  // identity comment must survive',
    '  "identity_binding": {',
    '    "enabled": true,',
    '    "offline_owner_mode": "session",',
    '    "offline_session_minutes": 720,',
    '    "code_ttl_ms": 300000,',
    '    "binding_ttl_ms": 2592000000',
    '  },',
    '  // unsafe switch comment must survive',
    '  "allow_insecure_coding": false,',
    '  "allow_vision": true,',
    '  "code_timeout_mins": 10,',
    '  "max_messages": 40,',
    '  "num_examples": 2,',
    '  "spawn_timeout": 120,',
    '  "log_all_prompts": false,',
    '  "speak": false,',
    '  "chat_ingame": true,',
    '  "narrate_behavior": false,',
    '  "chat_bot_messages": false',
    '};',
].join('\r\n');

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'config-service-'));
    const paths = {
        network: join(root, 'config', 'network.json'),
        backup: join(root, 'config', 'backup.json'),
        settings: join(root, 'settings.js'),
        backupLog: join(root, 'data', 'logs', 'backup-auto.log'),
    };
    mkdirSync(join(root, 'config'), { recursive: true });
    mkdirSync(join(root, 'data', 'logs'), { recursive: true });
    writeFileSync(paths.network, JSON.stringify({
        _说明: 'network fixture',
        servers: { main: {
            bind: 'localhost', nic: '', whiteList: true, enforceWhiteList: true,
            onlineMode: false, players: ['Zeh'],
        } },
    }, null, 2), 'utf8');
    writeFileSync(paths.backup, JSON.stringify({
        _说明: 'backup fixture', enabled: true, onServerStop: true, excludeSecrets: true,
        dailyAt: '04:30', keep: 7,
    }, null, 2), 'utf8');
    writeFileSync(paths.settings, SETTINGS, 'utf8');
    writeFileSync(paths.backupLog, 'line-1\nline-2\nline-3\n', 'utf8');

    const profileFile = join(root, 'profile-secret.json');
    const secretKey = ['pass', 'word'].join('');
    writeFileSync(profileFile, JSON.stringify({
        name: 'Alpha', api: 'openai', model: 'gpt-test',
        url: 'https://private.example', apiKey: ['sk', 'sentinel'].join('-'), token: ['tok', 'sentinel'].join('-'),
        [secretKey]: ['pw', 'sentinel'].join('-'), headers: { authorization: ['Bearer', 'sentinel'].join(' ') },
    }), 'utf8');
    return { root, paths, profileFile };
}

function implFor(f, overrides = {}) {
    return createLocalConfigImpl({
        paths: f.paths,
        profileBaseDir: f.root,
        readServerOnlineMode: () => ({ onlineMode: false, source: 'file', propsPath: join(f.root, 'server.properties') }),
        resolveIdentityPolicy,
        verifySettingsLoadable: () => ({ ok: true }),
        now: () => Date.UTC(2026, 0, 2, 3, 4, 5, 678),
        ...overrides,
    });
}

await run('GET keeps the existing four groups + meta wire shape', () => {
    const f = fixture();
    try {
        const impl = implFor(f);
        const out = impl.readConfig({
            getAgents: () => [{ name: 'botA', model: 'm', profile: 'p', api: 'openai' }],
            profileFiles: ['profile-secret.json'],
        });
        assert.deepStrictEqual(out.network, {
            bind: 'localhost', nic: '', whiteList: true, enforceWhiteList: true,
            onlineMode: false, players: ['Zeh'],
        });
        assert.equal(out.identity.enabled, true);
        assert.equal(out.identity.offline_owner_mode, 'session');
        assert.equal(out.runtime.allow_vision, true);
        assert.equal(out.backup.keep, 7);
        assert.equal(out.meta.policy.actualOnlineMode, false);
        assert.equal(out.meta.policy.desiredOnlineMode, false);
        assert.equal(out.meta.pendingApply.network, false);
        assert.deepStrictEqual(out.meta.backupLogTail.lines, ['line-1', 'line-2', 'line-3']);
        assert.deepStrictEqual(out.meta.agents, [{ name: 'botA', model: 'm', profile: 'p', api: 'openai' }]);
        assert.deepStrictEqual(out.meta.profiles[0], {
            file: 'profile-secret.json', name: 'Alpha', api: 'openai', model: 'gpt-test', ok: true,
        });
        const text = JSON.stringify(out);
        assert.equal(text.includes('sk-sentinel'), false);
        assert.equal(text.includes('tok-sentinel'), false);
        assert.equal(text.includes('pw-sentinel'), false);
        assert.equal(text.includes('private.example'), false);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
await run('JSON group update keeps old fields and creates a backup', async () => {
    const f = fixture();
    try {
        const impl = implFor(f);
        const out = await impl.updateConfigGroup('network', { players: ['Alice'] }, { log: () => {}, warn: () => {} });
        assert.equal(out.ok, true);
        assert.deepStrictEqual(out.applied, { players: ['Alice'] });
        assert.equal(typeof out.backup, 'string');
        assert.equal(existsSync(out.backup), true);
        const disk = JSON.parse(readFileSync(f.paths.network, 'utf8'));
        assert.equal(disk._说明, 'network fixture');
        assert.deepStrictEqual(disk.servers.main.players, ['Alice']);
        assert.equal(disk.servers.main.bind, 'localhost');
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

await run('settings update preserves comments and CRLF', async () => {
    const f = fixture();
    try {
        const impl = implFor(f);
        await impl.updateConfigGroup('identity', { offline_session_minutes: 90 }, { log: () => {}, warn: () => {} });
        const disk = readFileSync(f.paths.settings, 'utf8');
        assert.equal(disk.includes('// identity comment must survive'), true);
        assert.equal(disk.includes('"offline_session_minutes": 90'), true);
        assert.equal(disk.includes('\r\n'), true);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

await run('dangerous switch needs confirm and does not write without it', async () => {
    const f = fixture();
    try {
        const before = readFileSync(f.paths.settings, 'utf8');
        const impl = implFor(f);
        let code = null;
        try {
            await impl.updateConfigGroup('runtime', { allow_insecure_coding: true }, { log: () => {}, warn: () => {} });
        } catch (e) {
            code = e.code;
        }
        assert.equal(code, CONFIG_ERROR.CONFIRM_REQUIRED);
        assert.equal(readFileSync(f.paths.settings, 'utf8'), before);
        assert.equal(readdirSync(join(f.root)).some((n) => n.includes('.bak-')), false);

        const warnings = [];
        await impl.updateConfigGroup('runtime', { allow_insecure_coding: true }, {
            confirm: true, log: () => {}, warn: (line) => warnings.push(line),
        });
        assert.equal(readFileSync(f.paths.settings, 'utf8').includes('"allow_insecure_coding": true'), true);
        assert.equal(warnings.some((w) => w.includes('allow_insecure_coding')), true);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
await run('CAS conflict refuses the write and leaves the competing content intact', () => {
    const f = fixture();
    try {
        const original = readFileSync(f.paths.network, 'utf8');
        const expected = hashOfText(original);
        const competing = original.replace('"whiteList": true', '"whiteList": false');
        writeFileSync(f.paths.network, competing, 'utf8');
        let code = null;
        try {
            writeFileWithBackup({
                file: f.paths.network,
                content: original,
                expectedHash: expected,
                now: () => Date.UTC(2026, 0, 2, 3, 4, 5, 678),
                log: () => {},
            });
        } catch (e) {
            code = e.code;
        }
        assert.equal(code, CONFIG_ERROR.CONFLICT);
        assert.equal(readFileSync(f.paths.network, 'utf8'), competing);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

await run('settings import failure rolls back only when our content is still current', async () => {
    const f = fixture();
    try {
        const before = readFileSync(f.paths.settings, 'utf8');
        const impl = implFor(f, {
            verifySettingsLoadable: () => { throw new Error('load failed'); },
        });
        let code = null;
        try {
            await impl.updateConfigGroup('runtime', { allow_vision: false }, { log: () => {}, warn: () => {} });
        } catch (e) {
            code = e.code;
        }
        assert.equal(code, CONFIG_ERROR.SETTINGS_INVALID);
        assert.equal(readFileSync(f.paths.settings, 'utf8'), before);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

await run('settings import failure does not roll back a competing write', async () => {
    const f = fixture();
    try {
        const impl = implFor(f, {
            verifySettingsLoadable: () => {
                writeFileSync(f.paths.settings, `${readFileSync(f.paths.settings, 'utf8')}\n// competing writer\n`, 'utf8');
                throw new Error('load failed');
            },
        });
        let code = null;
        try {
            await impl.updateConfigGroup('runtime', { allow_vision: false }, { log: () => {}, warn: () => {} });
        } catch (e) {
            code = e.code;
        }
        assert.equal(code, CONFIG_ERROR.SETTINGS_INVALID);
        assert.equal(readFileSync(f.paths.settings, 'utf8').includes('// competing writer'), true);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

await run('remote config methods fail explicitly with NotImplementedError', () => {
    const remote = createRemoteConfigImpl({ mode: 'remote' });
    for (const method of ['readConfig', 'updateConfigGroup']) {
        assert.throws(() => remote[method](), (e) => e instanceof NotImplementedError && e.code === 'NOT_IMPLEMENTED');
    }
});

await run('policy helpers match the legacy identity policy entry point', () => {
    const f = fixture();
    try {
        const props = join(f.root, 'server.properties');
        writeFileSync(props, 'online-mode=false\n', 'utf8');
        assert.deepStrictEqual(
            readServerOnlineMode({ propsPath: props }),
            legacyReadServerOnlineMode({ propsPath: props }),
        );
        for (const args of [
            { onlineMode: true, offlineOwnerMode: 'deny', sessionMinutes: 60 },
            { onlineMode: false, offlineOwnerMode: 'session', sessionMinutes: 60 },
            { onlineMode: false, offlineOwnerMode: 'deny', sessionMinutes: 60 },
            { onlineMode: null, offlineOwnerMode: 'session', sessionMinutes: 60 },
        ]) {
            assert.deepStrictEqual(resolveIdentityPolicy(args), legacyResolveIdentityPolicy(args));
        }
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);