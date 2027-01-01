import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const server = http.createServer((_request, response) => { response.writeHead(503); response.end('{}'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const script = fileURLToPath(new URL('./dep_audit_brief.mjs', import.meta.url));
    const registry = `--registry=http://127.0.0.1:${server.address().port}`;
    const env = { ...process.env, npm_config_fetch_retries: '0', npm_config_fetch_timeout: '1000' };
    await assert.rejects(execute(process.execPath, [script, '--strict', '--require-online', registry], { env, timeout: 10000 }));
    console.log('PASS required dependency audits fail when the registry cannot return advisory data');
    await execute(process.execPath, [script, registry], { env, timeout: 10000 });
    console.log('PASS optional offline audits retain their explicit skip behavior');
    await assert.rejects(execute(process.execPath, [script, '--require-online', '--registry=https://example.test/"injected'], { env, timeout: 10000 }));
    console.log('PASS required audits reject invalid registry input before spawning npm');
} finally { await new Promise(resolve => server.close(resolve)); }
