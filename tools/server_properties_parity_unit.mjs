import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultRconConfig, parseProperties, serverPropertiesCandidates } from '../src/agent/server_props.js';
import * as authority from '../src/mindcraft/offline_identity_risk.js';
import * as config from '../src/logic/config/policy.js';

const root = mkdtempSync(join(tmpdir(), 'server-properties-parity-'));
const variables = ['MC_SERVER_PROPS', 'MC_SERVER_PROPERTIES', 'MC_SERVER_DIR', 'MINDCRAFT_DATA_ROOT'];
const saved = Object.fromEntries(variables.map(key => [key, process.env[key]]));
let failures = 0;
function test(name, run) {
    try { run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${error.message}`); }
}
try {
    for (const key of variables) delete process.env[key];
    const file = join(root, 'data/server/server.properties');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'enable-rcon=true\nrcon.port=25575\nrcon.password=fixture\nonline-mode=false\n');
    test('RCON locates the current data/server layout before legacy locations', () => {
        assert.equal(defaultRconConfig({ root })?.file, file);
        assert.equal(serverPropertiesCandidates({ root })[0], file);
    });
    test('the configuration page and identity authority use the same default path', () => {
        assert.equal(config.serverPropertiesPath(), authority.serverPropertiesPath());
    });
    for (const [text, expected] of [
        ['online-mode=true\r\nonline-mode=false\r\n', false],
        ['# online-mode=true\n! comment\nonline-mode = TRUE\n', true],
        ['online-mode=unexpected\n', false],
        ['online-mode:false\n', false],
        ['online\\u002dmode = false\n', false],
    ]) {
        test(`identity and config follow final Java properties values ${JSON.stringify(text)}`, () => {
            writeFileSync(file, text);
            assert.equal(authority.readServerOnlineMode({ propsPath: file }).onlineMode, expected);
            assert.equal(config.readServerOnlineMode({ propsPath: file }).onlineMode, expected);
        });
    }
    test('property parsing handles continuation, escaped separators and duplicate keys', () => {
        const values = parseProperties('key=one\nkey:two\nmessage=first\\\n  second\nescaped\\:key : a\\=b\n');
        assert.equal(values.key, 'two');
        assert.equal(values.message, 'firstsecond');
        assert.equal(values['escaped:key'], 'a=b');
    });
    test('a continuation at end of file and CR-only lines retain their final values', () => {
        assert.equal(parseProperties('one=first\rtwo=second\r').two, 'second');
        assert.equal(parseProperties('key=value\\').key, 'value');
    });
    test('a comment ending in a backslash cannot consume the next property', () => {
        assert.equal(parseProperties('# copied from C:\\world\\\nonline-mode=true\n')['online-mode'], 'true');
    });
    test('both file override names affect RCON and identity', () => {
        process.env.MC_SERVER_PROPERTIES = file;
        assert.equal(defaultRconConfig({ root })?.file, file);
        assert.equal(config.serverPropertiesPath(), file);
        delete process.env.MC_SERVER_PROPERTIES;
        process.env.MC_SERVER_PROPS = file;
        assert.equal(authority.serverPropertiesPath(), file);
    });
    test('a moved data root applies consistently to all property readers', () => {
        delete process.env.MC_SERVER_PROPS;
        process.env.MINDCRAFT_DATA_ROOT = join(root, 'elsewhere');
        const expected = join(root, 'elsewhere/server/server.properties');
        assert.equal(serverPropertiesCandidates({ root })[0], expected);
        assert.equal(authority.serverPropertiesPath(), expected);
    });
    test('an explicit missing file cannot fall back to another server configuration', () => {
        delete process.env.MINDCRAFT_DATA_ROOT;
        const missing = join(root, 'missing.properties');
        process.env.MC_SERVER_PROPERTIES = missing;
        assert.equal(authority.serverPropertiesPath(), missing);
        assert.equal(defaultRconConfig({ root }), null);
        assert.equal(authority.readServerOnlineMode().onlineMode, null);
        delete process.env.MC_SERVER_PROPERTIES;
    });
    test('identity probing never treats a test server as the main server', () => {
        const data = join(root, 'test-only');
        process.env.MINDCRAFT_DATA_ROOT = data;
        mkdirSync(join(data, 'server-test'), { recursive: true });
        writeFileSync(join(data, 'server-test/server.properties'), 'online-mode=true\n');
        assert.equal(authority.serverPropertiesPath(), join(data, 'server/server.properties'));
        assert.equal(authority.readServerOnlineMode().onlineMode, null);
    });
} finally {
    for (const key of variables) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
