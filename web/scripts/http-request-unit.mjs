import assert from 'node:assert/strict'
import http from 'node:http'
import { loadVariant } from './lib/source-variant.mjs'

const { requestJson } = await loadVariant({ entry: 'src/api/http-json.ts', tag: 'http-request-regression' })
const connections = new Set()
const server = http.createServer((request, response) => {
  if (request.url === '/hanging-body') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.flushHeaders()
    response.write('{')
    return
  }
  if (request.url === '/business-error') {
    response.writeHead(409, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'CONFIG_CONFLICT', message: 'refresh first' }))
    return
  }
  if (request.url === '/unauthorized') { response.writeHead(401); response.end('authentication required'); return }
  if (request.url === '/bad-json') { response.end('<html>unexpected response</html>'); return }
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify({ ok: true }))
})
server.on('connection', socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
try {
  assert.deepEqual(await requestJson(base), { ok: true })
  console.log('PASS HTTP JSON requests preserve successful response data')
  const started = Date.now()
  await assert.rejects(requestJson(base + '/hanging-body', {}, { timeoutMs: 80 }), error => error.code === 'TIMEOUT')
  assert.ok(Date.now() - started < 2000)
  console.log('PASS HTTP deadlines cover the complete response body')
  const controller = new AbortController()
  const pending = requestJson(base + '/hanging-body', { signal: controller.signal }, { timeoutMs: 1000 })
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(pending, error => error.code === 'CANCELLED')
  console.log('PASS cancelled HTTP reads abort without waiting for their timeout')
  await assert.rejects(requestJson(base + '/business-error'), error => error.code === 'CONFIG_CONFLICT' && error.status === 409 && error.message === 'refresh first')
  await assert.rejects(requestJson(base + '/unauthorized'), error => error.code === 'UNAUTHORIZED')
  await assert.rejects(requestJson(base + '/bad-json'), error => error.code === 'BAD_RESPONSE')
  console.log('PASS HTTP authentication, business errors and invalid JSON remain distinguishable')
  controller.abort()
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = () => { calls++; return Promise.resolve(new Response('{}')) }
  try { await assert.rejects(requestJson(base, { signal: controller.signal }), error => error.code === 'CANCELLED') }
  finally { globalThis.fetch = original }
  assert.equal(calls, 0)
  console.log('PASS an already cancelled request never sends a network operation')
} finally {
  for (const connection of connections) connection.destroy()
  await new Promise(resolve => server.close(resolve))
}
