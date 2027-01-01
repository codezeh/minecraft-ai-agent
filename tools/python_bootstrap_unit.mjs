import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const directory = mkdtempSync(join(tmpdir(), 'python-bootstrap-'));
try {
    const loader = join(directory, 'loader.mjs');
    writeFileSync(loader, `export async function load(url, context, next) {
      if (url.endsWith('/src/mindcraft/mindcraft.js')) return { format:'module',shortCircuit:true,
        source:'export function init(...args) { console.log(JSON.stringify({init:args})); }' };
      return next(url,context);
    }`);
    const entry = fileURLToPath(new URL('../src/mindcraft-py/init-mindcraft.js', import.meta.url));
    const result = spawnSync(process.execPath, ['--experimental-loader', pathToFileURL(loader).href, entry, '--mindserver_port', '18511'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const captured = result.stdout.split(/\r?\n/).find(line => line.startsWith('{"init"'));
    assert.deepEqual(JSON.parse(captured).init, [false, 18511, false]);
    console.log('PASS Python bootstrap passes a private host, explicit port and disabled browser launch');
} finally { rmSync(directory, { recursive: true, force: true }); }
