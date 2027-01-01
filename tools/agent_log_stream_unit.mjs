import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { AgentProcess } from '../src/process/agent_process.js';

const original = fs.createWriteStream;
const streams = [];
fs.createWriteStream = () => {
    const stream = new EventEmitter();
    stream.ended = false;
    stream.destroyed = false;
    stream.write = () => true;
    stream.end = () => { stream.ended = true; };
    stream.destroy = () => { stream.destroyed = true; };
    streams.push(stream);
    return stream;
};
syncBuiltinESMExports();
try {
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
    const firstChild = manager.process;
    firstChild.emit('exit', 0, null);
    firstChild.emit('close', 0, null);
    assert.equal(streams[0].ended, true, 'child close must finish the log stream');
    console.log('PASS log files close when their child process closes');

    manager.start();
    assert.doesNotThrow(() => streams[1].emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' })));
    manager.process.stdout.emit('data', 'after disk failure');
    manager.process.emit('close', 0, null);
    console.log('PASS asynchronous log errors are contained');

    manager.running = false;
    manager._spawn = () => { throw new Error('spawn failed synchronously'); };
    assert.throws(() => manager.start(), /spawn failed/);
    assert.ok(streams[2].ended || streams[2].destroyed, 'synchronous spawn failure must release its log file');
    console.log('PASS synchronous spawn failures release their log file');
} finally {
    fs.createWriteStream = original;
    syncBuiltinESMExports();
}
