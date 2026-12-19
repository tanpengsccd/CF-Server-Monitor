import assert from 'node:assert/strict'
import test from 'node:test'

import { createServer } from 'vite'

class FakeWebSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.sent = []
    this.closeCalls = []
    FakeWebSocket.instances.push(this)
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }

  emit(type, event = {}) {
    for (const handler of this.listeners.get(type) || []) handler(event)
  }

  send(message) {
    this.sent.push(message)
  }

  close(code, reason = '') {
    this.closeCalls.push({ code, reason })
    this.emit('close', { code, reason })
  }
}

test('frontend WebSocket closes at its lifetime limit without reconnecting', async () => {
  const vite = await createServer({
    configFile: false,
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true }
  })
  const { createLiveSocket, normalizeLiveSocketTimeoutMinutes } = await vite.ssrLoadModule('/src/frontend/utils/api.js')
  const originalWindow = globalThis.window
  const originalRandom = Math.random
  const originalNow = Date.now
  const originalLocalStorage = globalThis.localStorage
  const originalWebSocket = globalThis.WebSocket
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout

  globalThis.window = {
    location: {
      origin: 'https://example.com',
      protocol: 'https:',
      host: 'example.com'
    }
  }
  globalThis.localStorage = { getItem: () => '' }
  globalThis.WebSocket = FakeWebSocket
  const originalDocument = globalThis.document
  const page = globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  const intervals = []
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = (callback, delay) => {
    const interval = { callback, delay, cleared: false }
    intervals.push(interval)
    return interval
  }
  globalThis.clearInterval = interval => { if (interval) interval.cleared = true }
  const timers = []
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, cleared: false }
    timers.push(timer)
    return timer
  }
  globalThis.clearTimeout = timer => {
    if (timer) timer.cleared = true
  }
  FakeWebSocket.instances = []

  let liveSocket = null
  let unlimitedSocket = null
  try {
    const statuses = []
    const timeouts = []
    liveSocket = createLiveSocket('all', {
      timeoutMinutes: 1,
      onStatus: status => statuses.push(status),
      onTimeout: timeout => timeouts.push(timeout)
    }, 0, ['server-1'])

    const socket = FakeWebSocket.instances[0]
    socket.emit('open')
    assert.deepEqual(JSON.parse(socket.sent[0]), { type: 'subscribe', scope: 'all', ids: ['server-1'] })
    intervals[0].callback()
    assert.equal(socket.sent.at(-1), 'ping')
    socket.emit('message', { data: 'pong' })
    intervals[0].callback()
    assert.equal(socket.sent.at(-1), 'ping')
    socket.emit('message', { data: 'ping' })
    assert.equal(socket.sent.at(-1), 'pong')
    assert.equal(timers.length, 1)
    assert.equal(timers[0].delay, 60 * 1000)
    timers[0].callback()

    assert.ok(intervals[0].cleared)
    assert.equal(JSON.parse(socket.sent.at(-1)).type, 'unsubscribe')
    assert.deepEqual(socket.closeCalls, [{
      code: 1000,
      reason: 'connection lifetime exceeded'
    }])
    assert.equal(FakeWebSocket.instances.length, 1)
    assert.equal(liveSocket.isConnected, false)
    assert.deepEqual(timeouts, [{ durationMs: 60 * 1000 }])
    assert.deepEqual(statuses.at(-1), {
      connected: false,
      state: 'snapshot',
      nextAttemptAt: null,
      reason: 'connection lifetime exceeded'
    })

    unlimitedSocket = createLiveSocket('all')
    const unlimitedWebSocket = FakeWebSocket.instances[1]
    unlimitedWebSocket.emit('open')
    assert.equal(timers.length, 1)
    assert.deepEqual(unlimitedWebSocket.closeCalls, [])
    assert.equal(normalizeLiveSocketTimeoutMinutes(0), 0)
    assert.equal(normalizeLiveSocketTimeoutMinutes(20), 20)
    assert.equal(normalizeLiveSocketTimeoutMinutes(-1), 0)
    assert.equal(normalizeLiveSocketTimeoutMinutes(1441), 0)

    unlimitedWebSocket.close()
    const stale = timers.at(-1)
    assert.ok(stale.delay >= 0 && stale.delay < 1000)
    unlimitedSocket.close()
    assert.ok(stale.cleared)
    stale.callback()
    assert.equal(FakeWebSocket.instances.length, 2)

    liveSocket.reconnect()
    FakeWebSocket.instances.at(-1).close()
    assert.equal(statuses.at(-1).state, 'reconnecting')
    assert.ok(statuses.at(-1).nextAttemptAt)
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    assert.equal(statuses.at(-1).state, 'paused')
    for (const timer of timers.filter(t => t.delay <= 60000)) timer.callback()
    assert.equal(FakeWebSocket.instances.length, 3)
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    timers.at(-1).callback()
    socket.emit('open')
    assert.equal(FakeWebSocket.instances.length, 4)
    assert.equal(liveSocket.isConnected, false)
    for (let i = 0; i <= 10; i++) {
      const current = FakeWebSocket.instances.at(-1)
      current.emit('open')
      current.close()
      if (i < 10) timers.at(-1).callback()
    }
    assert.equal(statuses.at(-1).state, 'disconnected')
    liveSocket.reconnect()
    FakeWebSocket.instances.at(-1).emit('open')
    assert.equal(statuses.at(-1).state, 'live')

    // Short-lived connections increase the backoff. Only a stable one resets it.
    let now = originalNow()
    Date.now = () => now
    Math.random = () => 0.5
    for (const [uptime, expected] of [[1, 500], [1, 1000], [30000, 500]]) {
      now += uptime
      FakeWebSocket.instances.at(-1).close()
      assert.equal(timers.at(-1).delay, expected)
      timers.at(-1).callback()
      FakeWebSocket.instances.at(-1).emit('open')
    }
    liveSocket.close()
    const messages = []
    liveSocket = createLiveSocket('Node-4', { replay: false, onMessage: msg => messages.push(msg) })
    const detail = FakeWebSocket.instances.at(-1)
    detail.emit('open')
    const first = { type: 'subscribe', scope: 'Node-4', ids: ['Node-4'] }
    assert.deepEqual(JSON.parse(detail.sent[0]), first)
    assert.equal(new URL(detail.url).searchParams.get('subscribe'), first.scope)
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    assert.deepEqual(JSON.parse(detail.sent.at(-1)), { type: 'unsubscribe', scope: first.scope })
    assert.equal(detail.closeCalls.at(-1).reason, 'hidden')
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    const resumed = FakeWebSocket.instances.at(-1)
    resumed.emit('open')
    assert.deepEqual(JSON.parse(resumed.sent[0]), first)
    const batch = { type: 'batchUpdate', updates: [{ serverId: first.scope, samples: [] }] }
    for (const peer of [detail, resumed]) peer.emit('message', { data: JSON.stringify(batch) })
    assert.deepEqual(messages, [batch])
    intervals.at(-1).callback()
    intervals.at(-1).callback()
    assert.equal(resumed.closeCalls.at(-1).reason, 'heartbeat timeout')
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    Math.random = originalRandom
    Date.now = originalNow
    liveSocket?.close()
    unlimitedSocket?.close()
    globalThis.document = originalDocument
    globalThis.window = originalWindow
    globalThis.localStorage = originalLocalStorage
    globalThis.WebSocket = originalWebSocket
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    await vite.close()
  }
})

test('multi-site reads distinguish empty, partial failures and all-site failures', async () => {
  const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
  const originalWindow = globalThis.window
  try {
    const api = await vite.ssrLoadModule('/src/frontend/utils/api.js')
    const report = Date.now()
    const row = { last_updated: report, snapshotAt: report + 1000 }
    assert.equal(api.isServerOnline(row, report + 86400000), true)
    row.snapshotAt = null
    assert.equal(api.isServerOnline(row, report + 86400000), false)
    const { http } = await vite.ssrLoadModule('/src/frontend/utils/http.js')
    globalThis.window = { __APP_API_BASES__: ['first', 'second'] }
    const good = { baseUrl: 'first', data: { servers: [], latestReportUpdates: [] } }
    const bad = { baseUrl: 'second', error: 'timeout' }
    http.getAll = async () => [good, bad]
    const partial = await api.fetchServersAll()
    assert.deepEqual(partial.loadedSites, ['first'])
    assert.deepEqual(partial.failedSites, [{ source: 'second', reason: 'timeout' }])
    http.getAll = async () => [{ baseUrl: 'first', error: 'offline' }, bad]
    const failed = await api.fetchServersAll()
    assert.equal(failed.loadedSites.length, 0)
    assert.equal(failed.failedSites.length, 2)
  } finally {
    globalThis.window = originalWindow
    await vite.close()
  }
})

test('theme listeners are removable and leaving the Vue scope releases remaining listeners', async () => {
  const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
  const originalDocument = globalThis.document
  try {
    const { useTheme } = await vite.ssrLoadModule('/src/frontend/composables/useTheme.js')
    const { effectScope } = await import('vue')
    globalThis.document = {
      documentElement: { style: {} },
      head: { querySelector: () => null },
      body: { classList: { add() {}, remove() {} } }
    }
    const scope = effectScope()
    let count = 0
    const { applyTheme, onThemeChange } = useTheme()
    const listen = () => count++
    scope.run(() => {
      const remove = onThemeChange(listen)
      onThemeChange(listen)
      applyTheme('light')
      remove()
      applyTheme('light')
      onThemeChange(listen)
    })
    scope.stop()
    applyTheme('light')
    assert.equal(count, 1)
  } finally {
    globalThis.document = originalDocument
    await vite.close()
  }
})

test('in-flight http request aborts immediately when caller signal aborts', async () => {
  const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
  const originalWindow = globalThis.window
  const originalLocalStorage = globalThis.localStorage
  const originalFetch = globalThis.fetch
  try {
    globalThis.window = { __APP_API_BASES__: ['https://example.com'], location: { origin: 'https://example.com' } }
    globalThis.localStorage = { getItem: () => '', setItem() {}, removeItem() {} }
    let observedSignal = null
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      observedSignal = init.signal
      init.signal.addEventListener('abort', () => {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      })
    })
    const { http } = await vite.ssrLoadModule('/src/frontend/utils/http.js')
    const controller = new AbortController()
    const pending = http.getByIndex('/api/servers', 0, { signal: controller.signal, timeoutMs: 15000, autoRedirect: false })
    controller.abort()
    const result = await pending
    assert.equal(observedSignal.aborted, true)
    assert.equal(result.timeout, true)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.localStorage = originalLocalStorage
    globalThis.window = originalWindow
    await vite.close()
  }
})

test('shield frame, 4008 and opaque handshake failure suppress reconnect until a fresh snapshot allows it', async t => {
  const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
  const { createLiveSocket } = await vite.ssrLoadModule('/src/frontend/utils/api.js')
  const { monitorSite } = await import('../src/frontend/utils/shieldMonitor.js')
  const { window, localStorage, WebSocket } = globalThis
  globalThis.window = { location: new URL('https://panel.example.com') }
  globalThis.localStorage = { getItem: () => '' }
  globalThis.WebSocket = FakeWebSocket
  const timers = new Set()
  const tick = async () => {
    assert.equal(timers.size, 1)
    const [entry] = timers
    timers.delete(entry)
    await entry.callback()
    return entry.delay
  }
  try {
    t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
      const entry = { callback, delay }
      timers.add(entry)
      return entry
    })
    t.mock.method(globalThis, 'clearTimeout', entry => timers.delete(entry))
    const shield = { active: true, snapshotTtlSec: 20 }
    for (const trigger of ['initial', 'frame', '4008', '503', 'opaque']) {
      FakeWebSocket.instances = []
      let data = { shield }
      let paused = 0
      const monitor = monitorSite({
        initial: trigger === 'initial' ? shield : null,
        connect: handlers => [createLiveSocket('all', handlers, 0, ['one'])],
        load: async () => data,
        onPause: () => { paused++ }
      })
      const socket = FakeWebSocket.instances.at(-1)
      if (trigger === 'frame') {
        socket.emit('open')
        socket.emit('message', { data: JSON.stringify({ ...shield, type: 'shield_mode' }) })
        socket.close(4008)
      } else if (socket) {
        socket.close(trigger === 'opaque' ? 1006 : Number(trigger))
        await new Promise(resolve => setImmediate(resolve))
      }
      assert.equal(paused, 1)
      const count = FakeWebSocket.instances.length
      monitor.reconnect()
      assert.equal(await tick(), ['4008', '503'].includes(trigger) ? 45000 : 20000)
      data = null
      await tick()
      assert.equal(FakeWebSocket.instances.length, count)
      data = { servers: [] }
      await tick()
      assert.equal(FakeWebSocket.instances.length, count + 1)
      monitor.close()
      assert.equal(timers.size, 0)
    }
  } finally {
    t.mock.restoreAll()
    Object.assign(globalThis, { window, localStorage, WebSocket })
    await vite.close()
  }
})
