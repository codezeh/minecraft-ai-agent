import assert from 'node:assert/strict'
import { loadVariant } from './lib/source-variant.mjs'

const original = globalThis.fetch
try {
  const settings = await loadVariant({ entry: 'src/stores/config.ts', tag: 'settings-transport-cancellation' })
  let calls = 0
  let cancelled = 0
  globalThis.fetch = (_url, init) => {
    calls++
    if (calls === 1) return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { cancelled++; reject(new DOMException('aborted', 'AbortError')) }, { once: true })
    })
    return Promise.resolve(new Response(JSON.stringify({ network: {}, identity: {}, backup: {}, runtime: { max_messages: 50 }, meta: {} })))
  }
  const old = settings.loadConfig()
  const latest = settings.loadConfig()
  await Promise.all([old, latest])
  assert.equal(cancelled, 1)
  assert.equal(settings.config.error, '')
  assert.equal(settings.config.data.runtime.max_messages, 50)
  console.log('PASS newer settings refreshes cancel the obsolete network read without showing an error')

  const vault = await loadVariant({ entry: 'src/stores/vault.ts', tag: 'vault-transport-cancellation' })
  let statusReads = 0
  cancelled = 0
  globalThis.fetch = (url, init) => {
    if (url.endsWith('/status') && ++statusReads === 1) return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { cancelled++; reject(new DOMException('aborted', 'AbortError')) }, { once: true })
    })
    return Promise.resolve(new Response(JSON.stringify(url.endsWith('/status')
      ? { initialized: true, locked: true, count: 0 } : { ok: true })))
  }
  const pendingRead = vault.refreshVault()
  await vault.lockVault()
  await pendingRead
  assert.equal(cancelled, 1)
  assert.equal(vault.vault.error, '')
  assert.equal(vault.vault.status.locked, true)
  console.log('PASS a vault lock cancels an obsolete status request before publishing its new state')
} finally { globalThis.fetch = original }
