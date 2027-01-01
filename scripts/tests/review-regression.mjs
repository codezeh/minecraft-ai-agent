import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '../..')
const requireWeb = createRequire(path.join(root, 'web/package.json'))
const requireChild = createRequire(path.join(root, 'mindcraft/package.json'))
const { build } = requireWeb('esbuild')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-review-regression-'))
const env = { ...process.env, MINDSERVER_PORT: '18473', SETTINGS_JSON: '{"mindserver_port":18474}', MINDSERVER_TOKEN: 'offline-test-token' }
let failed = 0
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name} ${error.message}`) }
}
try {
  await test('stop-all connects to the same configured port as the runtime', async () => {
    const built = await build({
      entryPoints: [path.join(root, 'web/scripts/stop-all.mjs')], bundle: true,
      format: 'esm', platform: 'node', write: false, logLevel: 'silent',
      plugins: [{ name: 'offline-transport', setup(builder) {
        builder.onResolve({ filter: /^socket\.io-client$/ }, () => ({ path: 'offline-client', namespace: 'offline' }))
        builder.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({
          contents: 'export function io(url) { console.log(JSON.stringify({url})); process.exit(0); }',
          loader: 'js',
        }))
      } }],
    })
    const entry = path.join(tmp, 'stop-all.mjs')
    fs.writeFileSync(entry, built.outputFiles[0].text)
    const out = execFileSync(process.execPath, [entry], { cwd: tmp, env, encoding: 'utf8' })
    const captured = out.split(/\r?\n/).find(line => line.startsWith('{"url"'))
    assert.equal(JSON.parse(captured).url, 'http://127.0.0.1:18473')
  })
  await test('development proxies use the configured management endpoint', async () => {
    const previous = process.env.MINDSERVER_PORT
    process.env.MINDSERVER_PORT = '18473'
    try {
      const vite = await import(pathToFileURL(requireWeb.resolve('vite')).href)
      const loaded = await vite.loadConfigFromFile({ command: 'serve', mode: 'test' }, path.join(root, 'web/vite.config.ts'))
      for (const route of ['/socket.io', '/api', '/assets']) {
        assert.equal(loaded.config.server.proxy[route].target, 'http://127.0.0.1:18473')
      }
    } finally {
      if (previous === undefined) delete process.env.MINDSERVER_PORT
      else process.env.MINDSERVER_PORT = previous
    }
  })
  await test('stop-all completes shutdown and exit verification on a custom port', async () => {
    const { Server } = requireChild('socket.io')
    const server = http.createServer()
    const io = new Server(server)
    const events = []
    io.on('connection', (socket) => {
      socket.on('server-stop', (ack) => { events.push('server-stop'); ack({ ok: false, reason: 'not_running' }) })
      socket.on('shutdown', () => { events.push('shutdown'); io.close() })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const result = await promisify(execFile)(process.execPath, [path.join(root, 'web/scripts/stop-all.mjs')], {
        cwd: tmp, env: { ...env, MINDSERVER_PORT: String(server.address().port) }, timeout: 20000,
      })
      assert.deepEqual(events, ['server-stop', 'shutdown'])
      assert.match(result.stdout, /完成/)
    } finally {
      io.close()
      server.close()
    }
  })
  await test('backup validation supports moving a backup to another data root', () => {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(root, 'scripts/tests/backup-portability-regression.ps1')], { encoding: 'utf8' })
    assert.match(out, /PASS a relocated backup verifies/)
  })
  await test('pushing main selects the unified CI workflow', () => {
    const yaml = requireChild('js-yaml')
    const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'))
    assert.ok(workflow.on.push.branches.includes('main'))
  })
  await test('PowerShell child logging preserves arguments and rotates files', () => {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(root, 'scripts/tests/logged-process-regression.ps1')], { encoding: 'utf8' })
    assert.match(out, /PASS PowerShell logging/)
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
process.exitCode = failed ? 1 : 0
