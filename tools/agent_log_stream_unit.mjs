import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AgentProcess } from '../src/process/agent_process.js';

const directory = mkdtempSync(join(tmpdir(), 'agent-log-lifecycle-'));
const keys = ['MC_LOG_DIR', 'MC_LOG_MAX_BYTES', 'MC_LOG_KEEP'];
const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const warnings = [];
const warn = console.warn;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
    process.env.MC_LOG_DIR = directory;
    process.env.MC_LOG_MAX_BYTES = '16';
    process.env.MC_LOG_KEEP = '2';
    console.warn = (...args) => warnings.push(args.join(' '));
    const manager = new AgentProcess('log_stream_test', 8091);
    manager._spawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        child.pid = 123;
        return child;
    };
    manager._onChildExit = () => { manager.running = false; };
    manager.start();
    manager.process.stdout.emit('data', 'x'.repeat(60));
    manager.process.emit('exit', 0, null);
    manager.process.emit('close', 0, null);
    const file = join(directory, 'agent-log_stream_test.log');
    let text = '';
    for (let i = 0; i < 100; i++) {
        await delay(5);
        try { text = readFileSync(file, 'utf8'); } catch { /* asynchronous open */ }
        if (text === 'x'.repeat(12)) break;
    }
    assert.equal(text, 'x'.repeat(12));
    assert.equal(readdirSync(directory).length, 3);
    console.log('PASS child close flushes its bounded rotating log');

    const badName = 'log_error';
    mkdirSync(join(directory, `agent-${badName}.log`));
    const broken = new AgentProcess(badName, 8091);
    broken._spawn = manager._spawn;
    broken.start();
    broken.process.stdout.emit('data', 'log error fixture');
    for (let i = 0; i < 100 && !warnings.length; i++) await delay(5);
    assert.ok(warnings.length, 'an asynchronous log error must be handled');
    assert.doesNotThrow(() => broken.process.stdout.emit('data', ''));
    broken.process.emit('close', 0, null);
    console.log('PASS file logging failure leaves child output handling operational');

    manager._spawn = () => { throw new Error('spawn failed synchronously'); };
    assert.throws(() => manager.start(), /spawn failed/);
    await delay(30);
    console.log('PASS synchronous spawn failure closes its log without unhandled errors');
} finally {
    console.warn = warn;
    for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    }
    rmSync(directory, { recursive: true, force: true });
}
