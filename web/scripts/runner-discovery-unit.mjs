import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const directory = mkdtempSync(path.join(tmpdir(), 'web-unit-discovery-'))
try {
  copyFileSync(path.join(import.meta.dirname, 'run-unit.mjs'), path.join(directory, 'run-unit.mjs'))
  for (const name of ['alpha-unit.mjs', 'beta-unit.mjs', 'offline-audit-web-batch2.mjs', 'offline-audit-web001.mjs']) {
    writeFileSync(path.join(directory, name), `console.log('PASS ${name}');`)
  }
  const result = spawnSync(process.execPath, [path.join(directory, 'run-unit.mjs')], { encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /PASS alpha-unit.mjs/)
  assert.match(result.stdout, /PASS beta-unit.mjs/)
  assert.match(result.stdout, /All 4 unit scripts passed/)
  console.log('PASS new frontend unit scripts are automatically discovered by the real runner')
} finally { rmSync(directory, { recursive: true, force: true }) }
