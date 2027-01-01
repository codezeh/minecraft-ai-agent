import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { createRotatingLog } from '../src/infra/rotating_log.js';

let [stdoutFile, stderrFile, executable, ...args] = process.argv.slice(2);
if (stdoutFile === '--base64') {
    const config = JSON.parse(Buffer.from(stderrFile, 'base64').toString('utf8'));
    stdoutFile = config.stdout;
    stderrFile = config.stderr;
    executable = config.executable;
    args = config.arguments;
}
if (!stdoutFile || !stderrFile || !executable) {
    console.error('Usage: node run_logged_process.mjs <stdout file> <stderr file> <executable> [arguments]');
    process.exitCode = 2;
} else {
    const logs = [createRotatingLog(stdoutFile, { rotateOnOpen: true }), createRotatingLog(stderrFile, { rotateOnOpen: true })];
    let child;
    for (const log of logs) log.on('error', error => {
        console.error(`File logging disabled: ${error?.code ?? error?.message ?? 'write failed'}`);
        if (child) {
            for (const source of [child.stdout, child.stderr]) {
                source.unpipe(log);
                source.resume();
            }
        }
    });
    try {
        await Promise.all(logs.map(log => once(log, 'ready')));
        child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        child.stdout.pipe(logs[0], { end: false });
        child.stderr.pipe(logs[1], { end: false });
        for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { try { child.kill(signal); } catch { /* 已退出 */ } });
        const code = await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
        });
        process.exitCode = code;
    } catch (error) {
        console.error(`Process logging failed: ${error?.code ?? error?.message ?? 'unknown'}`);
        process.exitCode = 1;
    } finally {
        for (const log of logs) if (!log.destroyed) log.end();
        await Promise.allSettled(logs.map(log => finished(log)));
    }
}
