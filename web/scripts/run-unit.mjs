#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const SCRIPT_DIR = import.meta.dirname
const WEB_ROOT = path.resolve(SCRIPT_DIR, '..')
const TESTS = [
  'ack-offline-unit.mjs',
  'config-patch-unit.mjs',
  'diag-cursor-unit.mjs',
  'first-night-core-unit.mjs',
  'first-night-store-unit.mjs',
  'identity-receipt-unit.mjs',
  'offline-audit-web-batch2.mjs',
  'offline-audit-web001.mjs',
  'state-freshness-unit.mjs',
  'world-events-race-unit.mjs',
]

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
