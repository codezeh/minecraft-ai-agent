import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const directory = mkdtempSync(path.join(tmpdir(), 'web-source-eol-'))
const root = path.resolve(import.meta.dirname, '../..')
try {
  mkdirSync(path.join(directory, 'src'))
  for (const name of ['index.html', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']) {
    writeFileSync(path.join(directory, name), '{}\n')
  }
  writeFileSync(path.join(directory, 'src/main.ts'), 'export const value = 1\n')
  const run = () => spawnSync(process.execPath, [path.join(root, 'scripts/check-web-source.mjs'), '--root', directory], { encoding: 'utf8' })
  let result = run()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  console.log('PASS canonical frontend source passes the release byte check')
  writeFileSync(path.join(directory, 'src/main.ts'), 'export const value = 1\r\n')
  result = run()
  assert.equal(result.status, 1)
  assert.match(result.stdout + result.stderr, /src\/main\.ts/)
  assert.match(result.stdout + result.stderr, /LF|CRLF/)
  console.log('PASS CRLF source is rejected before a machine-specific build can be published')
  writeFileSync(path.join(directory, 'src/main.ts'), 'export const value = 1\n')
  writeFileSync(path.join(directory, 'src/icon.png'), Buffer.from([0, 13, 10, 255]))
  assert.equal(run().status, 0, 'binary assets must remain byte-preserved')
  console.log('PASS binary frontend assets are excluded from text line-ending checks')
} finally { rmSync(directory, { recursive: true, force: true }) }
