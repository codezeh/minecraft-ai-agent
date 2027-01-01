import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const directory = mkdtempSync(join(tmpdir(), 'rotating-log-test-'));
try {
    const { createRotatingLog } = await import('../src/infra/rotating_log.js');
    const file = join(directory, 'output.log');
    const log = createRotatingLog(file, { maxBytes: 8, keep: 2 });
    for (const text of ['abcdefgh', 'ijklmnop', 'qrstuvwx', 'yz']) log.write(text);
    log.end();
    await finished(log);
    assert.equal(readFileSync(file, 'utf8'), 'yz');
    assert.equal(readFileSync(file + '.1', 'utf8'), 'qrstuvwx');
    assert.equal(readFileSync(file + '.2', 'utf8'), 'ijklmnop');
    assert.equal(readdirSync(directory).length, 3);
    console.log('PASS log rotation bounds each file and retains the most recent archives');

    const large = createRotatingLog(join(directory, 'large.log'), { maxBytes: 16, keep: 1 });
    large.end('x'.repeat(100));
    await finished(large);
    assert.ok(statSync(join(directory, 'large.log')).size <= 16);
    assert.ok(statSync(join(directory, 'large.log.1')).size <= 16);
    console.log('PASS a single oversized log chunk cannot exceed the configured file limit');

    const previous = join(directory, 'previous.log');
    writeFileSync(previous, 'old data'.repeat(100));
    const resumed = createRotatingLog(previous, { maxBytes: 16, keep: 2 });
    resumed.end('new');
    await finished(resumed);
    for (const name of readdirSync(directory).filter(name => name.startsWith('previous.log'))) {
        assert.ok(statSync(join(directory, name)).size <= 16, 'preexisting oversized files must not evade retention');
    }
    console.log('PASS preexisting oversized logs are bounded when logging resumes');

    const wrapper = new URL('./run_logged_process.mjs', import.meta.url);
    const result = spawn(process.execPath, [wrapper.pathname.startsWith('/') && process.platform === 'win32'
        ? decodeURIComponent(wrapper.pathname.slice(1)) : decodeURIComponent(wrapper.pathname),
    join(directory, 'child.log'), join(directory, 'child.err.log'), process.execPath, '-e',
    'process.stdout.write("out".repeat(100)); process.stderr.write("error"); process.exitCode=7;'], {
        env: { ...process.env, MC_LOG_MAX_BYTES: '32', MC_LOG_KEEP: '2' }, stdio: 'ignore', windowsHide: true,
    });
    const code = await new Promise((resolve, reject) => { result.once('exit', resolve); result.once('error', reject); });
    assert.equal(code, 7);
    assert.equal(readFileSync(join(directory, 'child.err.log'), 'utf8'), 'error');
    for (const name of readdirSync(directory).filter(name => name.startsWith('child.log'))) assert.ok(statSync(join(directory, name)).size <= 32);
    console.log('PASS the process logger captures bounded output and preserves the child exit code');

    const startupFile = join(directory, 'startup.log');
    writeFileSync(startupFile, 'Done (old launch)!');
    const fresh = spawn(process.execPath, [process.platform === 'win32'
        ? decodeURIComponent(wrapper.pathname.slice(1)) : decodeURIComponent(wrapper.pathname),
    startupFile, join(directory, 'startup.err.log'), process.execPath, '-e', 'process.stdout.write("new launch");'],
    { stdio: 'ignore', windowsHide: true });
    assert.equal(await new Promise((resolve, reject) => { fresh.once('exit', resolve); fresh.once('error', reject); }), 0);
    assert.equal(readFileSync(startupFile, 'utf8'), 'new launch');
    assert.equal(readFileSync(startupFile + '.1', 'utf8'), 'Done (old launch)!');
    console.log('PASS new process logs cannot expose a previous launch readiness marker');
} finally { rmSync(directory, { recursive: true, force: true }); }
