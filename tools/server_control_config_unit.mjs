import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { getStatus } from '../src/mindcraft/proc_control.js';

const directory = mkdtempSync(join(tmpdir(), 'server-control-config-'));
const saved = process.env.MC_SERVER_PROPERTIES;
const server = net.createServer(socket => socket.end());
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const port = server.address().port;
    const properties = join(directory, 'server.properties');
    writeFileSync(properties, `server-port=${port}\nenable-rcon=false\n`);
    process.env.MC_SERVER_PROPERTIES = properties;
    const result = await getStatus();
    assert.equal(result.port, port);
    assert.equal(result.listening, true);
    assert.equal(result.externallyStarted, true);
    console.log('PASS server control probes the configured Minecraft port instead of a hard-coded default');
} finally {
    if (saved === undefined) delete process.env.MC_SERVER_PROPERTIES; else process.env.MC_SERVER_PROPERTIES = saved;
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
}
