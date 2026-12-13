import test from 'node:test'
import assert from 'node:assert/strict'
import { behind, matchesServer, serverKey } from '../src/frontend/utils/fleet.js'
import { detailStream, latestRequest, uniqueHistory } from '../src/frontend/utils/detailStream.js'

test('same host IDs on two sites remain independent and filters compare versions numerically', () => {
  const rows = ['alpha', 'beta'].map(source => ({ source, id: '1', tags: 'db,edge', agent_version: 'v2.9' }))
  const index = new Map(rows.map(row => [serverKey(row), row]))
  assert.equal(index.size, 2)
  assert.equal(index.get('beta:1'), rows[1])
  assert.ok(matchesServer(rows[0], 'DB', 'behind', false, Date.now(), '2.10'))
  assert.equal(behind('2.11', '2.10'), false)
  assert.equal(matchesServer(rows[0], '', 'offline', true), false)
})

test('superseded history is cancelled and latest duplicate wins without coercing missing values', () => {
  const request = latestRequest()
  const first = request.start(), second = request.start()
  assert.equal(first.aborted, true)
  assert.equal(second.aborted, false)
  assert.deepEqual(uniqueHistory([{timestamp: 2, y: 1}, {timestamp: 1, y: null}, {timestamp: 2, y: false}]),
    [{timestamp: 1000, y: null}, {timestamp: 2000, y: false}])
})

test('detail replay holds latest 300 until ready and batches redraws', t => {
  let callback
  const frames = [], samples = []
  const old = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = fn => { callback = fn; return 1 }
  t.after(() => { globalThis.requestAnimationFrame = old })
  const stream = detailStream('a', row => { samples.push(row); stream.mark('cpu') }, chart => frames.push(chart))
  const ts = Date.now() - 1000
  const batch = [{ serverId: 'a', reportAgeMs: 1000, samples: Array.from({ length: 301 }, (_, i) => ({ ts: ts+i, data: { cpu: i } })) }]
  stream.enqueue(batch, ts, true)
  stream.enqueue(batch, ts, true)
  assert.equal(callback, undefined)
  stream.ready()
  callback()
  assert.equal(samples.length, 300)
  assert.deepEqual(frames, ['cpu'])
  assert.equal(samples[0].cpu, 1)
  stream.dispose()
})

import { usageRows, usageBreakdown } from '../src/frontend/utils/usage.js'
import { notificationPreview } from '../src/frontend/utils/notificationPreview.js'

test('legacy quota keeps zero distinct from missing, uses UTC and projects conservative range', () => {
  const at = new Date('2026-01-01T12:00:00Z')
  const legacy = usageRows({ workersRequests: 0 }, at, true)
  assert.equal(legacy[2].used, 0)
  assert.equal(legacy[2].forecast, 0)
  assert.equal(legacy[2].remaining, 100000)
  assert.equal(legacy[0].used, null)
  const day = {
    durableObjectsRequests: 1, estimated: { durableObjectsRequests: { low: 10, high: 20 } },
    raw: { durableObjects: { invocations: 0 } }, scope: { project: { durableObjectsRequests: 0 } }
  }
  const estimate = usageRows(day, at, true)[3]
  assert.equal(estimate.low, 10)
  assert.equal(estimate.forecast, 40)
  assert.equal(estimate.project, 0)
  assert.equal(usageBreakdown(day)[0][1], 0)
})

test('notification draft validation never exposes credentials or full destinations', () => {
  const bad = notificationPreview({ notification_webhook_enabled: 'true', notification_webhook_url: 'invalid' })
  assert.ok(bad.errors.length)
  const preview = notificationPreview({ tg_bot_token: '1:dummy', tg_chat_id: 'room-42' })
  assert.equal(preview.channel, 'Telegram')
  assert.ok(!JSON.stringify(preview).includes('dummy'))
  assert.notEqual(preview.target, 'room-42')
})

import { historySeries } from '../src/frontend/utils/historySeries.js'

test('chart data preserves real zero while disabled and missing samples remain gaps', () => {
  const chart = { data: { datasets: [{}] } }
  const { updateChartDataset, fieldAccessor } = historySeries({ value: 1 }, { value: {} }, () => {})
  updateChartDataset(chart, 0, [false, null, 0, 1].map((cpu, timestamp) => ({ cpu, timestamp })), fieldAccessor('cpu', true))
  assert.deepEqual(chart.data.datasets[0].data.map(point => point.y), [null, null, 0, 1])
})
