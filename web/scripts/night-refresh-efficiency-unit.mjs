import assert from 'node:assert/strict'
import { loadVariant } from './lib/source-variant.mjs'

const requests = []
let listRows = [
  { id: 'current', skill: 'first_night', state: 'running', assignee: 'Alice', createdAt: 100 },
  { id: 'finished', parentId: 'current', skill: 'obtain', state: 'done', assignee: 'Alice', createdAt: 101 },
  { id: 'working', parentId: 'current', skill: 'obtain', state: 'running', assignee: 'Alice', createdAt: 102 },
]
const byId = new Map(listRows.map(row => [row.id, row]))
globalThis.__nightEfficientRead = (event, input) => {
  requests.push({ event, input })
  if (event === 'board:list') return Promise.resolve({ ok: true, jobs: listRows })
  if (event === 'board:get') return Promise.resolve({ ok: true, job: byId.get(input.id) })
  return Promise.resolve({ ok: true, jobs: [] })
}
try {
  const board = await loadVariant({
    entry: 'src/stores/board.ts', tag: 'night-refresh-efficiency',
    stubs: { 'api/socket$': `
      export const socket = { on() {} };
      export const request = (...args) => globalThis.__nightEfficientRead(...args);
      export const emitControl = () => Promise.resolve({ok:true});
    ` },
  })
  board.selectNightAgent('Alice')
  await board.refreshNightBoard()
  const lists = requests.filter(request => request.event === 'board:list')
  assert.equal(lists.length, 2)
  assert.ok(lists.every(request => request.input.scope === 'mine' && request.input.mine === 'Alice'))
  console.log('PASS first-night refreshes ask the server only for the selected agent tasks')
  requests.length = 0
  listRows = []
  await board.refreshNightBoard()
  assert.deepEqual(requests.filter(request => request.event === 'board:get').map(request => request.input.id).sort(), ['current', 'working'])
  assert.ok(board.night.boardJobs.some(row => row.id === 'finished' && row.state === 'done'))
  console.log('PASS missing active tasks are refreshed while immutable completed tasks are retained locally')
} finally { delete globalThis.__nightEfficientRead }
