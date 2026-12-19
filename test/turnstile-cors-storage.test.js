import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'
import { applyCors } from '../src/utils/cors.js'
import { STORAGE } from '../src/frontend/utils/constants.js'
import { safeStorage } from '../src/frontend/utils/safeStorage.js'
import { http } from '../src/frontend/utils/http.js'
import { exchangeTurnstileToken, fetchAllTurnstileConfigs } from '../src/frontend/utils/turnstile.js'

const monitor = 'https://monitor.example.com'
const embed = 'https://embed.example.org'
const challenge = 'X-Turnstile-Token'
const ticket = 'X-Turnstile-Verified'
const noStore = 'private, no-store'

// Keep the real Worker dispatch, settings, Siteverify parser and ticket crypto.
const settings = {
  turnstile_enabled: 'true',
  turnstile_secret_key: crypto.randomUUID(),
  jwt_secret: crypto.randomUUID(),
  servers_optimized: 'true'
}
const env = {
  API_SECRET: crypto.randomUUID(),
  CORS_ALLOWED_ORIGINS: embed,
  DB: {
    prepare(sql) {
      return {
        async first() {
          if (sql.includes('sqlite_master')) return { name: 'settings' }
          if (sql.includes("'site_options'")) return { value: JSON.stringify(settings) }
          return null
        },
        async all() {
          return { results: sql.includes('table_info') ? [{ name: 'timestamp' }, { name: 'history_partition_id' }] : [] }
        },
        async run() { return { success: true } }
      }
    }
  }
}

const request = (headers = {}, path = '/api/config') =>
  worker.fetch(new Request(monitor + path, { headers }), env, {})

const mockSiteverify = t => t.mock.method(globalThis, 'fetch', async (_, { body }) =>
  Response.json({ success: JSON.parse(body).response === 'valid-example-challenge' }))

test('ticket issuance respects the exact CORS allowlist and is private', async t => {
  mockSiteverify(t)
  for (const origin of [embed, 'https://sub.embed.example.org', monitor, null]) {
    const response = await request({ [challenge]: 'valid-example-challenge', ...(origin && { Origin: origin }) })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), noStore)
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin === embed ? embed : null)
    assert.equal(response.headers.get('Access-Control-Allow-Credentials'), origin === embed ? 'true' : null)
    if (origin === embed) assert.equal(response.headers.get('Vary'), 'Origin')
    const data = await response.json()
    assert.equal(data.verified, true)
    assert.ok(data.turnstile_verified)
  }
})

test('CORS merges Vary by field name without duplicates', () => {
  const req = new Request(monitor, { headers: { Origin: embed } })
  for (const [vary, expected] of [['Accept, X-Origin', 'Accept, X-Origin, Origin'], ['Accept, origin', 'Accept, origin'], ['*', '*']]) {
    const response = applyCors(new Response(null, { headers: { Vary: vary } }), req, [embed])
    assert.equal(response.headers.get('Vary'), expected)
  }
})

test('config reports invalid or expired tickets as unverified while protected routes reject them', async t => {
  const verify = mockSiteverify(t)
  const issued = await (await request({ [challenge]: 'valid-example-challenge' })).json()
  const headers = { [ticket]: issued.turnstile_verified }
  const valid = await request(headers)
  assert.equal((await valid.json()).verified, true)
  assert.equal(valid.headers.get('Cache-Control'), noStore)

  const later = Date.now() + 1_801_000
  t.mock.method(Date, 'now', () => later)
  for (const stale of [headers, { [ticket]: 'malformed!' }]) {
    const response = await request(stale)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), noStore)
    const data = await response.json()
    assert.equal(data.verified, false)
    assert.equal(data.turnstile_verified, null)
    for (const path of ['/api/servers', '/api/server', '/api/history/all']) {
      const denied = await request(stale, path)
      assert.equal(denied.status, 403)
      assert.equal(denied.headers.get('Cache-Control'), noStore)
    }
  }
  assert.equal(verify.mock.callCount(), 1)
})

test('failed new challenges never downgrade, even with a second ticket header', async t => {
  const verify = mockSiteverify(t)
  const issued = await (await request({ [challenge]: 'valid-example-challenge' })).json()
  for (const previous of ['', 'invalid', issued.turnstile_verified]) {
    const response = await request({ [ticket]: previous, [challenge]: 'failed-example-challenge', Origin: embed })
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('Cache-Control'), noStore)
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), embed)
  }
  assert.equal(verify.mock.callCount(), 4)
})

function setupFrontend(t, bases, storage) {
  const navigate = t.mock.fn()
  const blocked = () => { throw new DOMException('Blocked', 'SecurityError') }
  const globals = {
    window: { value: {
      location: { origin: monitor, pathname: '/', reload: navigate, assign: navigate },
      __APP_API_BASES__: bases,
      dispatchEvent() {}
    } },
    localStorage: { get: storage ? () => storage : blocked },
    sessionStorage: { get: blocked }
  }
  for (const [key, descriptor] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, ...descriptor })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else delete globalThis[key]
    })
  }
  t.after(() => assert.equal(navigate.mock.callCount(), 0))
}

test('blocked Web Storage still allows language selection and document-local preferences', async t => {
  setupFrontend(t, [monitor])
  const i18n = await import('../src/frontend/utils/i18n.js')
  assert.equal(await i18n.applyDefaultLanguage('zh'), 'zh')
  assert.equal(i18n.t('theme'), '主题')
  assert.equal(await i18n.setLanguage('en'), true)
  assert.equal(await i18n.applyDefaultLanguage('zh'), 'en')
  safeStorage.removeItem(STORAGE.LANGUAGE_PREFERENCE)
  assert.equal(safeStorage.getItem(STORAGE.LANGUAGE_PREFERENCE), null)
})

test('legacy storage migrates only to the same-origin API and never replays a challenge', async t => {
  const store = new Map([[STORAGE.TURNSTILE_VERIFIED, 'old'], [STORAGE.TURNSTILE_TOKEN, 'spent']])
  setupFrontend(t, [embed, monitor], {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key)
  })
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json({ verified: false, turnstile_verified: null }))
  await fetchAllTurnstileConfigs()
  await http.getByIndex('/api/servers', 1)
  const sent = calls.mock.calls.map(({ arguments: [, init] }) => init.headers)
  assert.deepEqual(sent.map(h => h[ticket]), [undefined, 'old', undefined])
  assert.ok(sent.every(h => !h[challenge]))
  assert.equal(store.size, 0)
})

test('blocked storage coalesces exchanges, waits for tickets and isolates API origins and paths', async t => {
  const bases = [monitor + '/a', embed + '/a', monitor + '/b']
  setupFrontend(t, bases)
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, { headers, method }) => {
    sent.push({ url, headers, method })
    if (headers[challenge]) return Response.json({ verified: true, turnstile_verified: 'issued-' + headers[challenge] })
    return Response.json({})
  })
  const first = exchangeTurnstileToken('one', 0)
  const duplicate = exchangeTurnstileToken('one', 0)
  const second = exchangeTurnstileToken('two', 1)
  const requests = http.getAll('/api/servers')
  assert.deepEqual(await Promise.all([first, duplicate, second]), [true, true, true])
  await requests
  await http.get('/api/servers', { baseUrl: 'https://MONITOR.example.com:443/a/' })
  assert.deepEqual(sent.filter(r => r.headers[challenge]).map(r => [r.method, r.url, r.headers[challenge]]), [
    ['GET', bases[0] + '/api/config', 'one'], ['GET', bases[1] + '/api/config', 'two']
  ])
  for (const [index, expected] of ['issued-one', 'issued-two', undefined].entries()) {
    assert.equal(sent.find(r => r.url === bases[index] + '/api/servers').headers[ticket], expected)
  }
  assert.equal(sent.at(-1).headers[ticket], 'issued-one')
  assert.equal(safeStorage.getItem(STORAGE.TURNSTILE_TOKEN), null)
})

test('401/403 preserve semantic JSON, never retry writes or reload on a denial', async t => {
  const baseUrl = monitor + '/login'
  setupFrontend(t, [baseUrl])
  for (const [status, payload] of [
    [401, { error: 'invalidCredentials', code: 401, message: 'denied' }],
    [403, { error: 'verificationFailed', code: 'challenge', message: 'retry' }]
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(payload, { status }))
    const result = await http.post('/admin/api', {}, { autoRedirect: false, turnstileToken: 'login' })
    assert.deepEqual(result, { ...payload, status, baseUrl })
    assert.equal(fetch.mock.callCount(), 1)
    fetch.mock.restore()
  }
  t.mock.method(globalThis, 'fetch', async () => new Response('denied', { status: 403 }))
  assert.equal((await http.get('/api/servers')).error, 'Forbidden')
})

test('only stale ticket GETs retry once without credentials from the challenge', async t => {
  setupFrontend(t, [monitor + '/retry'])
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    sent.push({ ...headers })
    if (headers[challenge]) return Response.json({ verified: true, turnstile_verified: 'stale' })
    if (url.endsWith('/api/server')) return Response.json({ error: 'permissionDenied' }, { status: 403 })
    return Response.json({ error: 'Turnstile verification failed' }, { status: 403 })
  })
  assert.equal(await exchangeTurnstileToken('single'), true)
  assert.equal((await http.get('/api/server')).error, 'permissionDenied')
  assert.equal((await http.get('/api/servers')).status, 403)
  assert.equal((await http.get('/api/servers')).status, 403)
  assert.deepEqual(sent.map(h => h[ticket]), [undefined, 'stale', 'stale', undefined, undefined])
  assert.equal(sent.filter(h => h[challenge]).length, 1)
})

test('a failed challenge is discarded and only a fresh challenge can restart exchange', async t => {
  setupFrontend(t, [monitor + '/exchange'])
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_, { headers }) => {
    sent.push(headers)
    if (headers[challenge] === 'failed') return Response.json({ error: 'verificationFailed' }, { status: 403 })
    if (headers[challenge] === 'fresh') return Response.json({ verified: true, turnstile_verified: 'new' })
    return Response.json({})
  })
  assert.equal(await exchangeTurnstileToken('failed'), false)
  await http.get('/api/servers')
  assert.equal(await exchangeTurnstileToken('fresh'), true)
  await http.get('/api/servers')
  assert.deepEqual(sent.map(h => h[challenge]), ['failed', undefined, 'fresh', undefined])
  assert.deepEqual(sent.map(h => h[ticket]), [undefined, undefined, undefined, 'new'])
})

test('a late unverified config cannot remove a newer ticket', async t => {
  setupFrontend(t, [monitor + '/late'])
  let finish
  const late = new Promise(resolve => { finish = resolve })
  const calls = t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    if (headers[challenge]) return Response.json({ verified: true, turnstile_verified: headers[challenge] + '-ticket' })
    if (url.endsWith('/api/config')) return late
    return Response.json({})
  })
  await exchangeTurnstileToken('old')
  const pending = http.get('/api/config')
  await exchangeTurnstileToken('new')
  finish(Response.json({ verified: false, turnstile_verified: null }))
  await pending
  await http.get('/api/servers')
  assert.equal(calls.mock.calls.at(-1).arguments[1].headers[ticket], 'new-ticket')
})

test('login challenges reach only the selected admin request with Web Storage disabled', async t => {
  setupFrontend(t, [monitor, embed])
  const { login, logout } = await import('../src/frontend/utils/api.js')
  const challenges = []
  const sent = []
  const cache = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/siteverify')) {
      const token = JSON.parse(init.body).response
      challenges.push(token)
      return Response.json({ success: token !== 'rejected-example-challenge' })
    }
    sent.push([url, init.headers[challenge]])
    if (!url.endsWith('/admin/api')) return Response.json({})
    const response = await worker.fetch(new Request(url, init), env, {})
    cache.push(response.headers.get('Cache-Control'))
    return response
  })
  assert.equal((await login('admin', env.API_SECRET, 'rejected-example-challenge', 1)).error, 'verificationFailed')
  assert.equal((await login('admin', 'wrong', 'first-example-challenge', 1)).error, 'invalidCredentials')
  const accepted = await login('admin', env.API_SECRET, 'second-example-challenge', 1)
  assert.equal(accepted.status, 200)
  assert.ok(accepted.data.token)
  assert.equal(safeStorage.getItem(STORAGE.JWT_TOKEN), accepted.data.token)
  logout()
  await http.getAll('/api/servers')
  assert.deepEqual(challenges, ['rejected-example-challenge', 'first-example-challenge', 'second-example-challenge'])
  assert.deepEqual(cache, [noStore, noStore, noStore])
  assert.deepEqual(sent, [
    [embed + '/admin/api', 'rejected-example-challenge'], [embed + '/admin/api', 'first-example-challenge'], [embed + '/admin/api', 'second-example-challenge'],
    [monitor + '/api/servers', undefined], [embed + '/api/servers', undefined]
  ])
})

test('same-origin cookie and cross-site WS subprotocol require a fresh ticket bound to IP and UA', async t => {
  const verify = mockSiteverify(t)
  const client = { 'CF-Connecting-IP': '::1', 'User-Agent': 'example browser' }
  const issued = await request({ ...client, [challenge]: 'valid-example-challenge' })
  const cookie = issued.headers.get('Set-Cookie')
  assert.match(cookie, /Max-Age=1800; Secure; HttpOnly; SameSite=Lax/)
  const data = await issued.json()
  const ws = (headers = {}) => request({ ...client, Upgrade: 'websocket', ...headers }, '/api/ws')
  assert.equal((await request({}, '/api/ws')).status, 426)
  assert.equal((await ws()).status, 403)
  const proof = { Cookie: cookie.split(';')[0] }
  assert.equal((await ws({ ...proof, 'User-Agent': 'different' })).status, 403)
  assert.equal((await ws({ ...proof, 'CF-Connecting-IP': '::2' })).status, 403)
  let calls = 0
  env.METRICS_BROADCASTER = { idFromName() {}, get: () => ({ fetch: async () => { calls++; return { status: 101 } } }) }
  t.after(() => { delete env.METRICS_BROADCASTER })
  assert.equal((await ws(proof)).status, 101)
  const subprotocol = 'cfsm-v1, cfsm-ts.' + Buffer.from(data.turnstile_verified, 'base64').toString('base64url')
  assert.equal((await ws({ 'Sec-WebSocket-Protocol': subprotocol })).status, 101)
  assert.equal(calls, 2)
  for (const malformed of ['short', 'x'.repeat(2049), 'invalid value'.repeat(3)]) {
    assert.equal((await request({ [challenge]: malformed })).status, 403)
  }
  assert.equal(verify.mock.callCount(), 1)
})
