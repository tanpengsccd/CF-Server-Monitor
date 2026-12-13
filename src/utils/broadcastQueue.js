import { UPDATE_MAX_BATCH_SAMPLES, UPDATE_REALTIME_BATCH_WINDOW_MS } from './config.js';

const encoder = new TextEncoder();
const bytes = value => encoder.encode(JSON.stringify(value)).length;

// Only realtime copies are buffered here. History is already committed.
// One retry per sample, even if newer reports arrive during a failed send.
export function createBroadcastQueue({ delay, realtime, intent, maxHosts = 64, maxBytes = 1024 * 1024 }) {
  const pending = new Map();
  let pendingBytes = 0;
  let timer, dueAt, wake, draining;

  function remove(id) {
    pendingBytes -= pending.get(id).size;
    pending.delete(id);
  }

  function merge(id, incoming, retry = false) {
    const current = pending.get(id)?.entries || [];
    const entries = (retry ? incoming.concat(current) : current.concat(incoming))
      .sort((a, b) => a.sample.ts - b.sample.ts).slice(-UPDATE_MAX_BATCH_SAMPLES);
    let size = bytes({ serverId: id, samples: [], reason: entries.at(-1)?.reason }) + 1;
    let start = entries.length;
    while (start && size + entries[start - 1].size <= maxBytes - 128) {
      size += entries[--start].size;
    }
    if (start === entries.length) return;
    if (pending.has(id)) remove(id);
    pending.set(id, { size, entries: entries.slice(start) });
    pendingBytes += size;
    while (pendingBytes > 4 * maxBytes) remove(pending.keys().next().value);
  }

  async function send(env) {
    const batch = new Map();
    let size = 128;
    for (const [id, item] of pending) {
      if (batch.size >= maxHosts || size + item.size > maxBytes) break;
      batch.set(id, item);
      size += item.size;
      remove(id);
    }
    if (!batch.size) return;
    try {
      const flags = await intent(env);
      if (!flags) return;
      const updates = Array.from(batch, ([serverId, item]) => ({
        serverId, reason: item.entries.at(-1)?.reason, samples: item.entries.map(entry => entry.sample)
      }));
      const binding = env.METRICS_BROADCASTER;
      const response = await binding.get(binding.idFromName('global')).fetch('http://internal/batch-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates, maintainState: !!flags.maintainState, latestReportOnly: !!flags.latestReportOnly })
      });
      if (!response.ok) throw new Error('batch rejected');
    } catch {
      console.warn('[broadcast] batch push failed');
      for (const [id, item] of batch) {
        const retry = item.entries.filter(entry => !entry.retried);
        for (const entry of retry) entry.retried = true;
        if (retry.length) merge(id, retry, true);
      }
    }
  }

  function schedule(ms) {
    clearTimeout(timer);
    dueAt = Date.now() + ms;
    timer = setTimeout(wake, ms);
  }

  async function drain(env) {
    try {
      const ms = await delay(env);
      await new Promise(resolve => {
        wake = resolve;
        schedule(realtime() ? Math.min(ms, UPDATE_REALTIME_BATCH_WINDOW_MS) : ms);
      });
      wake = null;
      await send(env);
    } finally {
      // Keep waitUntil attached through every tail batch, without another timer window.
      try {
        while (pending.size) await send(env);
      } finally {
        draining = null;
      }
    }
  }

  return {
    enqueue(env, id, samples, reason) {
      merge(id, samples.map(sample => ({ sample, reason, size: bytes(sample) + 1 })));
      if (!pending.size) return draining || Promise.resolve();
      if (!draining) draining = drain(env);
      else if (wake && realtime() && dueAt > Date.now() + UPDATE_REALTIME_BATCH_WINDOW_MS) {
        schedule(UPDATE_REALTIME_BATCH_WINDOW_MS);
      }
      return draining;
    }
  };
}
