import assert from 'node:assert/strict'
import { loadVariant } from './lib/source-variant.mjs'

const original = globalThis.fetch
const response = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
let failed = 0
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name} ${error.message}`) }
}
try {
  const settings = await loadVariant({ entry: 'src/stores/config.ts', tag: 'settings-race' })
  await test('an older config read cannot replace a newer response or its loading state', async () => {
    const pending = []
    globalThis.fetch = () => new Promise(resolve => pending.push(resolve))
    const old = settings.loadConfig()
    const latest = settings.loadConfig()
    const shape = count => ({ network: {}, identity: {}, backup: {}, runtime: { max_messages: count }, meta: {} })
    pending[1](response(shape(60)))
    await latest
    pending[0](response(shape(20)))
    await old
    assert.equal(settings.config.data.runtime.max_messages, 60)
    assert.equal(settings.config.loading, false)
  })
  const secrets = await loadVariant({ entry: 'src/stores/vault.ts', tag: 'vault-race' })
  await test('a stale status response cannot undo a successful vault lock', async () => {
    let resolveOld
    let calls = 0
    globalThis.fetch = url => {
      if (url.endsWith('/status')) {
        if (++calls === 1) return new Promise(resolve => { resolveOld = resolve })
        return Promise.resolve(response({ initialized: true, locked: true, count: 1 }))
      }
      if (url.endsWith('/items')) return Promise.resolve(new Response(JSON.stringify({ error: 'VAULT_LOCKED' }), { status: 409 }))
      return Promise.resolve(response({ ok: true }))
    }
    const old = secrets.refreshVault()
    await secrets.lockVault()
    resolveOld(response({ initialized: true, locked: false, count: 1 }))
    await old
    assert.equal(secrets.vault.status.locked, true)
    assert.deepEqual(secrets.vault.items, [])
    assert.equal(secrets.vault.error, '')
  })
  await test('a newer vault list cannot be overwritten by an older list', async () => {
    const lists = []
    globalThis.fetch = url => url.endsWith('/status')
      ? Promise.resolve(response({ initialized: true, locked: false, count: 1 }))
      : new Promise(resolve => lists.push(resolve))
    const old = secrets.refreshVault()
    await new Promise(resolve => setTimeout(resolve, 0))
    const latest = secrets.refreshVault()
    await new Promise(resolve => setTimeout(resolve, 0))
    lists[1](response([{ name: 'NEW_KEY' }]))
    await latest
    lists[0](response([{ name: 'OLD_KEY' }]))
    await old
    assert.equal(secrets.vault.items[0].name, 'NEW_KEY')
  })
} finally { globalThis.fetch = original }
process.exitCode = failed ? 1 : 0
