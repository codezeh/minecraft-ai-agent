#!/usr/bin/env node
/**
 * Regression: when clone-all reads the lock from the freshly cloned parent, the
 * parent checkout target must be the lock-bearing parent tip, not lock.parent.
 *
 * The fixture creates:
 *   1. a parent pre-lock commit (the commit recorded in lock.parent)
 *   2. a child commit (lock.mindcraft)
 *   3. a parent lock-tip commit containing compat.lock.json
 *
 * clone-all must leave the cloned parent on commit 3, so the clone retains the
 * lock file that describes the pair. Before this regression was fixed, it
 * checked out commit 1 and silently reverted the lock file.
 *
 * Usage: node scripts/tests/clone-all-lock-tip-unit.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const HERE = import.meta.dirname
const REPO_ROOT = path.resolve(HERE, '..', '..')
const CLONE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'clone-all.ps1')

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) {
  delete GIT_ENV[key]
}
const GIT_CFG = ['-c', 'user.name=clone-all-lock-tip-unit', '-c', 'user.email=unit@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=']

let checks = 0
let failures = 0
const pass = (message) => { checks++; console.log(`PASS  ${message}`) }
const fail = (message, details = []) => {
  checks++
  failures++
  console.log(`FAIL  ${message}`)
  for (const detail of details) console.log(`      · ${detail}`)
}

function git(repo, args) {
  try {
    const stdout = execFileSync('git', [...GIT_CFG, '-C', repo, ...args], {
      encoding: 'utf8',
      env: GIT_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: String(stdout).trim() }
  } catch (error) {
    return {
      ok: false,
      out: String(error?.stdout ?? '').trim(),
      err: String(error?.stderr ?? error?.message ?? error).trim(),
    }
  }
}

function gitMust(repo, args, why) {
  const result = git(repo, args)
  if (!result.ok) throw new Error(`${why}: git ${args.join(' ')} failed\n${result.err || result.out}`)
  return result.out
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

function findPowerShell() {
  for (const command of ['pwsh', 'powershell']) {
    const probe = spawnSync(command, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      env: GIT_ENV,
      timeout: 15000,
    })
    if (probe.status === 0) return command
  }
  return null
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-all-lock-tip-'))
try {
  if (!fs.existsSync(CLONE_SCRIPT)) throw new Error(`missing clone-all script: ${CLONE_SCRIPT}`)
  const powershell = findPowerShell()
  if (!powershell) throw new Error('neither pwsh nor powershell is available')

  const parentSrc = path.join(tmp, 'parent-src')
  const childSrc = path.join(parentSrc, 'mindcraft')
  const dest = path.join(tmp, 'clone')
  fs.mkdirSync(parentSrc, { recursive: true })
  gitMust(parentSrc, ['init', '--quiet'], 'parent git init failed')

  writeFile(path.join(parentSrc, '.gitignore'), '/mindcraft/\n')
  writeFile(path.join(parentSrc, 'README.md'), '# clone-all lock-tip fixture\n')
  fs.mkdirSync(path.join(parentSrc, 'scripts'), { recursive: true })
  fs.copyFileSync(CLONE_SCRIPT, path.join(parentSrc, 'scripts', 'clone-all.ps1'))
  gitMust(parentSrc, ['add', '-A'], 'parent pre-lock add failed')
  gitMust(parentSrc, ['commit', '--quiet', '-m', 'fixture: parent pre-lock'], 'parent pre-lock commit failed')
  const parentLockMetadata = gitMust(parentSrc, ['rev-parse', 'HEAD'], 'parent pre-lock rev-parse failed')

  fs.mkdirSync(childSrc, { recursive: true })
  gitMust(childSrc, ['init', '--quiet'], 'child git init failed')
  writeFile(path.join(childSrc, 'child.txt'), 'fixture child\n')
  gitMust(childSrc, ['add', '-A'], 'child add failed')
  gitMust(childSrc, ['commit', '--quiet', '-m', 'fixture: child commit'], 'child commit failed')
  const childCommit = gitMust(childSrc, ['rev-parse', 'HEAD'], 'child rev-parse failed')

  writeFile(path.join(parentSrc, 'compat.lock.json'), JSON.stringify({
    schemaVersion: 1,
    parent: { commit: parentLockMetadata },
    mindcraft: { commit: childCommit },
  }, null, 2) + '\n')
  gitMust(parentSrc, ['add', 'compat.lock.json'], 'parent lock add failed')
  gitMust(parentSrc, ['commit', '--quiet', '-m', 'fixture: lock tip'], 'parent lock commit failed')
  const lockTip = gitMust(parentSrc, ['rev-parse', 'HEAD'], 'parent lock-tip rev-parse failed')

  const run = spawnSync(powershell, [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', path.join(parentSrc, 'scripts', 'clone-all.ps1'),
    '-LocalSource',
    '-Dest', dest,
  ], {
    encoding: 'utf8',
    env: GIT_ENV,
    cwd: parentSrc,
    timeout: 120000,
  })
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`

  if (run.status === 0) {
    pass('clone-all -LocalSource exits 0')
  } else {
    fail('clone-all -LocalSource should exit 0', [
      `exit=${run.status}; signal=${run.signal ?? 'none'}`,
      ...output.split(/\r?\n/).filter(Boolean).slice(-20).map((line) => `  ${line}`),
    ])
  }

  const clonedParent = git(dest, ['rev-parse', 'HEAD'])
  if (clonedParent.ok && clonedParent.out === lockTip) {
    pass('cloned parent HEAD is the lock-bearing tip')
  } else {
    fail('cloned parent HEAD should be the lock-bearing tip', [
      `expected=${lockTip}`,
      `actual=${clonedParent.out || clonedParent.err || 'unknown'}`,
      `lock.parent metadata=${parentLockMetadata}`,
    ])
  }

  const clonedChild = git(path.join(dest, 'mindcraft'), ['rev-parse', 'HEAD'])
  if (clonedChild.ok && clonedChild.out === childCommit) {
    pass('cloned child HEAD matches lock.mindcraft')
  } else {
    fail('cloned child HEAD should match lock.mindcraft', [
      `expected=${childCommit}`,
      `actual=${clonedChild.out || clonedChild.err || 'unknown'}`,
    ])
  }

  const clonedLockPath = path.join(dest, 'compat.lock.json')
  if (fs.existsSync(clonedLockPath)) {
    const clonedLock = JSON.parse(fs.readFileSync(clonedLockPath, 'utf8'))
    if (clonedLock?.parent?.commit === parentLockMetadata && clonedLock?.mindcraft?.commit === childCommit) {
      pass('cloned parent retains the lock file from the lock-bearing tip')
    } else {
      fail('cloned lock contents should remain unchanged', [
        `parent=${clonedLock?.parent?.commit ?? 'missing'}`,
        `mindcraft=${clonedLock?.mindcraft?.commit ?? 'missing'}`,
      ])
    }
  } else {
    fail('cloned parent should retain compat.lock.json', [`missing=${clonedLockPath}`])
  }

  const branch = git(dest, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch.ok && branch.out === 'HEAD') {
    pass('cloned parent remains detached')
  } else {
    fail('cloned parent should remain detached', [`actual=${branch.out || branch.err || 'unknown'}`])
  }

  const hasMetadataLine = output.includes(`父仓锁记录: ${parentLockMetadata.slice(0, 7)}`)
  const hasCheckoutLine = output.includes(`父仓实际检出: ${lockTip.slice(0, 7)}`)
  if (hasMetadataLine && hasCheckoutLine) {
    pass('output reports both lock parent metadata and actual checkout tip')
  } else {
    fail('output should report both lock parent metadata and actual checkout tip', [
      `contains lock metadata line=${hasMetadataLine}`,
      `contains actual checkout line=${hasCheckoutLine}`,
      ...output.split(/\r?\n/).filter((line) => line.includes('父仓')).map((line) => `  ${line}`),
    ])
  }
} catch (error) {
  fail('fixture/runtime exception', [String(error?.stack ?? error)])
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log('')
console.log(`${checks - failures}/${checks} checks passed`)
if (failures > 0) {
  console.log(`FAILED: ${failures} check(s)`)
  process.exit(1)
}
console.log('ALL PASS')