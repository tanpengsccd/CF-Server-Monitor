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
