#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { readdirSync } from 'node:fs'

const SCRIPT_DIR = import.meta.dirname
const WEB_ROOT = path.resolve(SCRIPT_DIR, '..')
const TESTS = [...new Set([
  ...readdirSync(SCRIPT_DIR).filter(name => name.endsWith('-unit.mjs') && name !== 'run-unit.mjs'),
  'offline-audit-web-batch2.mjs',
  'offline-audit-web001.mjs',
])].sort()

const failures = []
for (const test of TESTS) {
  console.log(`\n===== ${test} =====`)
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, test)], {
    cwd: WEB_ROOT,
    stdio: 'inherit',
  })
  if (result.error || result.status !== 0) {
    const status = result.error?.message
      ?? (result.signal ? `signal ${result.signal}` : `exit ${result.status}`)
    failures.push(`${test}: ${status}`)
  }
}

if (failures.length) {
  console.error(`\nUnit tests failed (${failures.length}/${TESTS.length}):`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exitCode = 1
} else {
  console.log(`\nAll ${TESTS.length} unit scripts passed.`)
}
