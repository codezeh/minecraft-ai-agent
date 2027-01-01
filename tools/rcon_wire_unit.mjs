import assert from 'node:assert/strict';
import net from 'node:net';
import { rcon as libraryRcon } from '../src/agent/library/rcon_client.js';
import { rcon as controlRcon } from '../src/mindcraft/proc_control.js';
import { resolveRconCreds } from '../src/agent/library/rcon_client.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function packet(id, type, body = '') {
    const bytes = Buffer.from(body);
    const result = Buffer.alloc(bytes.length + 14);
    result.writeInt32LE(bytes.length + 10, 0);
    result.writeInt32LE(id, 4);
    result.writeInt32LE(type, 8);
    bytes.copy(result, 12);
    return result;
}
async function scenario(call, mode) {
    const sockets = new Set();
    const commands = [];
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => sockets.delete(socket));
        let buffer = Buffer.alloc(0);
        socket.on('data', bytes => {
            buffer = Buffer.concat([buffer, bytes]);
            while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE(0) + 4) {
                const length = buffer.readInt32LE(0);
                const id = buffer.readInt32LE(4);
                const type = buffer.readInt32LE(8);
                const body = buffer.subarray(12, length + 2).toString();
                buffer = buffer.subarray(length + 4);
                if (type === 3) {
                    if (mode === 'invalid') { const bad = Buffer.alloc(4); bad.writeInt32LE(-1); socket.write(bad); continue; }
                    if (mode === 'closed') { socket.end(); continue; }
                    const auth = Buffer.concat([packet(id, 0), packet(mode === 'denied' ? -1 : id, 2)]);
                    if (mode === 'fragmented') {
                        socket.write(auth.subarray(0, 3));
                        setTimeout(() => { if (!socket.destroyed) socket.write(auth.subarray(3)); }, 5);
                    } else socket.write(auth);
                } else if (type === 2) {
                    commands.push(body);
                    socket.write(Buffer.concat([packet(77, 0, 'ignore'), packet(id, 0, 'done') ]));
                }
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const password = ['local', 'fixture'].join('-');
        const pending = call('list', { port: server.address().port, password, timeout: 300 });
        if (['denied', 'invalid', 'closed'].includes(mode)) {
            await assert.rejects(pending);
            assert.deepEqual(commands, []);
        } else {
            assert.equal(await pending, 'done');
            assert.deepEqual(commands, ['list']);
        }
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
}
let failed = 0;
{
    const root = mkdtempSync(join(tmpdir(), 'rcon-config-selection-'));
    const originalPassword = process.env.RCON_PASSWORD;
    delete process.env.RCON_PASSWORD;
    try {
        mkdirSync(join(root, 'data/server'), { recursive: true });
        writeFileSync(join(root, 'data/server/server.properties'), 'enable-rcon=true\nrcon.port=25575\nrcon.password=main-fixture\n');
        assert.equal(resolveRconCreds({ port: 29999, root }).password, '', 'a different port must not receive the main server credential');
        console.log('PASS an unknown RCON port cannot inherit the main server credential');
    } catch (error) { failed++; console.error(`FAIL RCON credential selection ${error.message}`); }
    finally {
        if (originalPassword === undefined) delete process.env.RCON_PASSWORD; else process.env.RCON_PASSWORD = originalPassword;
        rmSync(root, { recursive: true, force: true });
    }
}
for (const [name, call] of [['library', libraryRcon], ['control', controlRcon]]) {
    for (const mode of ['coalesced', 'fragmented', 'denied', 'invalid', 'closed']) {
        try { await scenario(call, mode); console.log(`PASS ${name} RCON ${mode}`); }
        catch (error) { failed++; console.error(`FAIL ${name} RCON ${mode} ${error.message}`); }
    }
}
process.exitCode = failed ? 1 : 0;
