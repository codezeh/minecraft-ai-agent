import assert from 'node:assert/strict'
import { loadVariant } from './lib/source-variant.mjs'

let responder
globalThis.__nightStoreRequest = (...args) => responder(...args)
const module = await loadVariant({
  entry: 'src/stores/board.ts', tag: 'first-night-store-regression',
  stubs: {
    'api/socket$': `
      export const socket = { on() {} };
      export const request = (...args) => globalThis.__nightStoreRequest(...args);
      export const emitControl = (...args) => globalThis.__nightStoreRequest(...args);
    `,
  },
})
const { night, refreshNight, refreshNightBoard } = module
const rows = [
  { id: 'alice-parent', skill: 'first_night', assignee: 'Alice', state: 'running', createdAt: 100 },
  { id: 'alice-step', parentId: 'alice-parent', skill: 'obtain', assignee: 'Alice', state: 'ready', createdAt: 101 },
  { id: 'bob-parent', skill: 'first_night', assignee: 'Bob', state: 'running', createdAt: 200 },
  { id: 'bob-step', parentId: 'bob-parent', skill: 'obtain', assignee: 'Bob', state: 'blocked', createdAt: 201 },
]
const panelJob = (name) => ({ id: `${name}-job`, agent: name, state: 'running', message: '!do("first_night", "")' })
responder = async (event, name) => event === 'job:list'
  ? { ok: true, jobs: [panelJob(name)] }
  : { ok: true, jobs: rows }
night.agent = 'Alice'
await refreshNight('Alice')
assert.equal(night.parentId, 'alice-parent')
assert.deepEqual(night.boardJobs.map(j => j.id).sort(), ['alice-parent', 'alice-step'])
console.log('PASS a newer first-night job belonging to another agent cannot enter the current view')

responder = async event => ({ ok: true, jobs: event === 'job:list' ? [] : [
  { id: 'alice-older-parent', skill: 'first_night', assignee: 'Alice', state: 'done', createdAt: 10 },
  { id: 'alice-older-step', parentId: 'alice-older-parent', skill: 'obtain', assignee: 'Alice', state: 'done', createdAt: 11 },
] })
await refreshNightBoard()
assert.equal(night.parentId, 'alice-parent')
assert.ok(night.boardJobs.some(row => row.id === 'alice-step'))
console.log('PASS a truncated history list cannot replace the current first-night run with an older run')

module.selectNightAgent('Bob')
responder = async (event) => ({ ok: true, jobs: event === 'job:list' ? [] : rows.filter(j => j.assignee === 'Alice') })
await refreshNight('Bob')
assert.deepEqual(night.boardJobs, [])
assert.equal(night.parentId, '')
console.log('PASS a board containing only foreign jobs leaves the selected agent empty')

let releaseOld
const oldGate = new Promise(resolve => { releaseOld = resolve })
responder = async (event, name) => {
  if (event === 'job:list') {
    if (name === 'Alice') await oldGate
    return { ok: true, jobs: [panelJob(name)] }
  }
  return { ok: true, jobs: rows }
}
module.selectNightAgent('Alice')
const oldRequest = refreshNight('Alice')
module.selectNightAgent('Bob')
const newRequest = refreshNight('Bob')
await newRequest
assert.equal(night.panelJobs[0]?.agent, 'Bob')
releaseOld()
await oldRequest
assert.equal(night.panelJobs[0]?.agent, 'Bob')
assert.equal(night.parentId, 'bob-parent')
assert.equal(night.loading, false)
console.log('PASS switching agents invalidates an in-flight request without blocking the new read')

let rejectOld
responder = async (event, name) => {
  if (event === 'job:list' && name === 'Alice') return new Promise((_resolve, reject) => { rejectOld = reject })
  return { ok: true, jobs: event === 'job:list' ? [panelJob(name)] : rows }
}
module.selectNightAgent('Alice')
const oldError = refreshNight('Alice')
module.selectNightAgent('Bob')
await refreshNight('Bob')
rejectOld(new Error('old request failed'))
await oldError
assert.equal(night.error, '')
assert.equal(night.panelJobs[0]?.agent, 'Bob')
console.log('PASS an old agent request cannot replace the new view with its error')

let resolveCommand
responder = async (event) => {
  if (event === 'send-message') return new Promise(resolve => { resolveCommand = resolve })
  return { ok: true, jobs: [] }
}
module.selectNightAgent('Alice')
const command = module.startFirstNight('Alice')
module.selectNightAgent('Bob')
night.busy = true
resolveCommand({ ok: true, jobId: 'alice-late-job', state: 'accepted' })
await command
assert.equal(night.agent, 'Bob')
assert.equal(night.notice, '')
assert.equal(night.busy, true, 'old command cleanup cannot unlock a new agent operation')
assert.deepEqual(night.panelJobs, [])
console.log('PASS a late first-night command acknowledgment cannot contaminate or unlock another agent')

module.selectNightAgent('')
assert.equal(night.loading, false)
assert.equal(night.busy, false)
assert.deepEqual(night.boardJobs, [])
assert.deepEqual(night.panelJobs, [])
await refreshNightBoard()
console.log('PASS clearing the selected agent clears its first-night state')
