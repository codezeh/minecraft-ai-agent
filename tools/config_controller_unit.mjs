/** W3 config controller: HTTP mapping and wire response parity. */
import assert from 'node:assert/strict';
import { __unregisterForTests, registerService } from '../src/service/registry.js';
import { config } from '../src/service/config.js';
import { handleReadConfig, handleUpdateConfig } from '../src/controller/config_controller.js';
import { ConfigError, CONFIG_ERROR } from '../src/model/config_error.js';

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

const calls = [];
registerService(config, {
    readConfig(opts) {
        calls.push(['read', opts]);
        return { network: {}, identity: {}, backup: {}, runtime: {}, meta: { ok: true } };
    },
    updateConfigGroup(group, patch, io) {
        calls.push(['update', group, patch, io]);
        if (group === 'network' && patch.trigger === 'known') {
            throw new ConfigError(CONFIG_ERROR.CONFLICT, 'stale');
        }
        if (group === 'network' && patch.trigger === 'unknown') throw new Error('boom');
        return { ok: true, group, applied: { ...patch }, backup: 'bak', values: { group } };
    },
}, { implName: 'config/test' });

try {
    await run('GET returns the service body with status 200', () => {
        const out = handleReadConfig({ getAgents: () => [], profileFiles: ['p.json'], profileBaseDir: '/tmp' });
        assert.equal(out.status, 200);
        assert.deepEqual(out.body.meta, { ok: true });
        assert.deepEqual(calls.at(-1)[0], 'read');
    });

    await run('PUT rejects unknown groups before touching the service', async () => {
        calls.length = 0;
        const out = await handleUpdateConfig({ group: 'bogus', body: { any: 1 } });
        assert.deepEqual(out, {
            status: 404,
            body: { error: CONFIG_ERROR.BAD_GROUP, message: '未知配置组：bogus（只有 network / identity / backup / runtime）' },
        });
        assert.equal(calls.length, 0);
    });

    await run('PUT strips confirm from patch and returns the legacy success envelope', async () => {
        calls.length = 0;
        const body = { whiteList: true, confirm: true };
        const out = await handleUpdateConfig({ group: 'network', body });
        assert.deepEqual(out, {
            status: 200,
            body: { ok: true, group: 'network', applied: { whiteList: true }, backup: 'bak', values: { group: 'network' } },
        });
        assert.deepEqual(calls[0][2], { whiteList: true });
        assert.equal(calls[0][3].confirm, true);
        assert.equal('confirm' in calls[0][2], false);
    });

    await run('known config errors keep the existing HTTP status mapping', async () => {
        const out = await handleUpdateConfig({ group: 'network', body: { trigger: 'known' } });
        assert.equal(out.status, 409);
        assert.deepEqual(out.body, { error: CONFIG_ERROR.CONFLICT, message: 'stale' });
    });

    await run('unexpected config errors become CONFIG_INTERNAL without leaking the exception', async () => {
        const logs = [];
        const out = await handleUpdateConfig({
            group: 'network',
            body: { trigger: 'unknown' },
            logger: { error: (...args) => logs.push(args), log: () => {} },
        });
        assert.deepEqual(out, { status: 500, body: { error: 'CONFIG_INTERNAL' } });
        assert.equal(logs.length, 1);
        assert.equal(String(logs[0][0]).includes('[config] 未预期错误'), true);
    });
} finally {
    __unregisterForTests(config);
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);