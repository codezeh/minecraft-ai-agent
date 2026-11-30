/** W3 config HTTP contract: stable group names and envelope shapes. */
import assert from 'node:assert/strict';
import {
    CONFIG_GROUPS, ConfigErrorResponse, ConfigGroup, ConfigResponse, ConfigUpdateBody,
} from '../src/api/config.js';
import {
    CONFIG_ERROR, CONFIG_PATHS, ConfigError, GROUP_META, fileMtime, readConfig, updateConfigGroup,
} from '../src/mindcraft/config_center.js';

let pass = 0;
let fail = 0;
const run = (name, fn) => {
    try {
        fn();
        pass += 1;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail += 1;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
};

run('config groups stay in the existing wire order', () => {
    assert.deepEqual(CONFIG_GROUPS, ['network', 'identity', 'backup', 'runtime']);
    assert.equal(ConfigGroup.safeParse('network').success, true);
    assert.equal(ConfigGroup.safeParse('bogus').success, false);
});

run('GET response accepts all four groups plus meta', () => {
    const parsed = ConfigResponse.safeParse({
        network: { bind: 'localhost', nic: '', whiteList: true, enforceWhiteList: true, onlineMode: false, players: [] },
        identity: { enabled: true },
        backup: { enabled: true, onServerStop: true, excludeSecrets: true, dailyAt: '04:30', keep: 7 },
        runtime: { allow_vision: true },
        meta: {
            groups: {
                network: { title: 'n', source: 's', apply: 'a', applyText: 't', detail: 'd' },
                identity: { title: 'n', source: 's', apply: 'a', applyText: 't', detail: 'd' },
                backup: { title: 'n', source: 's', apply: 'a', applyText: 't', detail: 'd' },
                runtime: { title: 'n', source: 's', apply: 'a', applyText: 't', detail: 'd' },
            },
            policy: { effective: 'session', uuidTrusted: false, sessionMinutes: 720, reason: 'r' },
            pendingApply: { network: false },
            backupLogTail: { exists: false, lines: [] },
            agents: [],
            profiles: [],
        },
    });
    assert.equal(parsed.success, true);
});

run('PUT body keeps confirm as a transport marker', () => {
    const parsed = ConfigUpdateBody.safeParse({ whiteList: true, confirm: true });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.confirm, true);
});

run('error response keeps the existing error/message pair', () => {
    const parsed = ConfigErrorResponse.safeParse({ error: 'CONFIG_CONFLICT', message: 'stale' });
    assert.equal(parsed.success, true);
});

run('legacy config_center remains a compatibility facade', () => {
    assert.equal(typeof readConfig, 'function');
    assert.equal(typeof updateConfigGroup, 'function');
    assert.equal(typeof fileMtime, 'function');
    assert.equal(GROUP_META.network.apply, 'restart-server');
    assert.equal(CONFIG_PATHS.network.replace(/\\/g, '/').endsWith('config/network.json'), true);
    assert.equal(CONFIG_ERROR.CONFLICT, 'CONFIG_CONFLICT');
    assert.equal(new ConfigError(CONFIG_ERROR.CONFLICT, 'x').code, 'CONFIG_CONFLICT');
});
console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);