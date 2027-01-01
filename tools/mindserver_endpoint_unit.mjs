import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolveMindserverPort } from '../src/utils/mindserver_endpoint.js';

assert.equal(resolveMindserverPort({}, 8091), 8091);
assert.equal(resolveMindserverPort({ SETTINGS_JSON: '{"mindserver_port":18474}' }, 8091), 18474);
assert.equal(resolveMindserverPort({ MINDSERVER_PORT: '18473', SETTINGS_JSON: '{"mindserver_port":18474}' }, 8091), 18473);
for (const port of ['0', '65536', '8091x', '1.5']) assert.throws(() => resolveMindserverPort({ MINDSERVER_PORT: port }, 8091));
for (const port of [true, [8091], '0x2000']) {
    assert.throws(() => resolveMindserverPort({ SETTINGS_JSON: JSON.stringify({ mindserver_port: port }) }, 8091));
}
console.log('PASS management port resolution shares defaults, JSON overrides, environment precedence and validation');

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('./mindserver_endpoint.mjs', import.meta.url));
let status = 401;
const server = http.createServer((_request, response) => { response.writeHead(status); response.end('test'); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const env = { ...process.env, MINDSERVER_PORT: String(server.address().port) };
try {
    const configured = await execute(process.execPath, [cli, '--port'], { env });
    assert.equal(configured.stdout.trim(), env.MINDSERVER_PORT);
    await execute(process.execPath, [cli, '--health'], { env });
    console.log('PASS health checks reach the configured port and accept the authentication gate');
    status = 500;
    await assert.rejects(execute(process.execPath, [cli, '--health'], { env }));
    console.log('PASS health checks reject an unhealthy server');
} finally {
    await new Promise((resolve) => server.close(resolve));
}
