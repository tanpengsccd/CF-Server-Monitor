import { normalizeTimestamp } from './time.js'
import { resolvePlaybackCursor } from './playback.js'

export function latestRequest() {
  let controller
  return {
    start() {
      controller?.abort()
      controller = new AbortController()
      return controller.signal
    },
    cancel() { controller?.abort() }
  }
}

export function uniqueHistory(rows) {
  const points = new Map()
  for (const row of rows) {
    const timestamp = normalizeTimestamp(row?.timestamp)
    if (timestamp) points.set(timestamp, { ...row, timestamp })
  }
  return [...points.values()].sort((a, b) => a.timestamp - b.timestamp)
}

// One bounded, time-ordered queue per detail view. Chart invalidations during
// sample delivery are drained in that same frame, once per chart.
export function detailStream(id, apply, draw) {
  let frame = null
  let wakeTimer = null
  let pending = []
  let ready = false
  let disposed = false
  let paused = false
  let cursor = 0
  const dirty = new Set()
  const wake = () => {
    if (disposed || paused || frame !== null) return
    clearTimeout(wakeTimer)
    const due = ready && pending.length ? pending[0].due - Date.now() : 0
    if (!dirty.size && due > 16) wakeTimer = setTimeout(wake, due - 8)
    else frame = requestAnimationFrame(flush)
  }
  function flush() {
    if (disposed || paused) return
    const now = Date.now()
    while (ready && pending.length && pending[0].due <= now) {
      const { ts, data, report } = pending.shift()
      if (ts <= cursor) continue
      cursor = ts
      apply({ ...data, sample_timestamp: ts, last_updated: report, report_timestamp: report })
    }
    for (const chart of dirty) draw(chart)
    dirty.clear()
    frame = null
    if (ready && pending.length) wake()
  }
  function enqueue(updates, messageTs, cached = false) {
    const queue = new Map(pending.map(event => [event.ts, event]))
    const now = Date.now()
    for (const update of updates || []) {
      if (String(update?.serverId) !== String(id) || !Array.isArray(update.samples)) continue
      const report = normalizeTimestamp(update.reportTs ?? update.report_timestamp, messageTs)
      const events = []
      for (const sample of update.samples.slice(-300)) {
        const data = sample?.data || sample?.metrics || sample?.payload
        if (!data) continue
        const ts = normalizeTimestamp(sample.ts ?? sample.timestamp ?? data.sample_timestamp ?? data.last_updated ?? data.timestamp, report)
        if (ts > cursor) events.push({ ts, data, report })
      }
      if (!events.length) continue
      events.sort((a,b) => a.ts - b.ts)
      const start = resolvePlaybackCursor(events[0].ts, null, {
        replayCachedReport: cached, reportAgeMs: update.reportAgeMs ?? Math.max(0, now - report)
      })
      for (const event of events) {
        if (cached && queue.has(event.ts)) continue
        const due = now + Math.max(0, Math.min(120000, event.ts - start))
        queue.set(event.ts, { ...event, due })
      }
    }
    pending = [...queue.values()].sort((a,b) => a.ts - b.ts).slice(-300)
    if (ready && pending.length) wake()
  }
  return {
    enqueue,
    mark(chart) { if (!disposed) { dirty.add(chart); wake() } },
    hold() { ready = false },
    ready() { ready = true; wake() },
    reset() { pending = []; clearTimeout(wakeTimer) },
    pause(value) {
      paused = value
      clearTimeout(wakeTimer)
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      if (!paused) wake()
    },
    dispose() { disposed = true; this.pause(true); dirty.clear(); pending = [] }
  }
}
