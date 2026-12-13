import { AGENT_WSS_FRONTEND_BATCH_WINDOW_MS, LATEST_REPORT_CACHE_MAX_SERVERS,
  LATEST_REPORT_CACHE_TTL_MS, UPDATE_MAX_BATCH_SAMPLES } from '../../utils/config.js';

export function normalizeMetricTimestamp(value, fallback = Date.now()) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return number < 10000000000 ? number * 1000 : number;
}

function toPublicIpReachability(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized && normalized !== '0' && normalized !== 'false' ? '1' : '0';
}

function maskPublicIpFields(data) {
  if (!data || typeof data !== 'object') return data;
  let masked = data;
  const ensureMaskedCopy = () => {
    if (masked === data) masked = { ...data };
  };

  if (Object.prototype.hasOwnProperty.call(data, 'ip_v4')) {
    ensureMaskedCopy();
    masked.ip_v4 = toPublicIpReachability(data.ip_v4);
  }
  if (Object.prototype.hasOwnProperty.call(data, 'ip_v6')) {
    ensureMaskedCopy();
    masked.ip_v6 = toPublicIpReachability(data.ip_v6);
  }
  for (const field of ['data', 'payload', 'metrics']) {
    if (data[field] && typeof data[field] === 'object' && !Array.isArray(data[field])) {
      const nested = maskPublicIpFields(data[field]);
      if (nested !== data[field]) {
        ensureMaskedCopy();
        masked[field] = nested;
      }
    }
  }
  return masked;
}

function maskPublicIpSample(sample) {
  if (!sample || typeof sample !== 'object') return sample;
  if (sample.data && typeof sample.data === 'object') {
    return { ...sample, data: maskPublicIpFields(sample.data) };
  }
  if (sample.payload && typeof sample.payload === 'object') {
    return { ...sample, payload: maskPublicIpFields(sample.payload) };
  }
  if (sample.metrics && typeof sample.metrics === 'object') {
    return { ...sample, metrics: maskPublicIpFields(sample.metrics) };
  }
  return sample;
}

function maskPublicIpUpdate(update) {
  if (!update || !Array.isArray(update.samples)) return update;
  return {
    ...update,
    samples: update.samples.map(maskPublicIpSample)
  };
}


const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();

function encodeBatch(updates, ts) {
  if (!updates.length) return [];
  const message = JSON.stringify({ type: 'batchUpdate', ts, updates });
  const bytes = encoder.encode(message).byteLength;
  if (bytes <= MAX_BUFFER_BYTES || updates.length === 1) return [{ message, bytes }];
  const middle = Math.floor(updates.length / 2);
  return [...encodeBatch(updates.slice(0, middle), ts), ...encodeBatch(updates.slice(middle), ts)];
}

export const withBroadcast = Base => class extends Base {
  constructor(...args) {
    super(...args);
    this.latestReportUpdates = new Map();
    this.pendingFrontendBroadcasts = new Map();
    this.frontendBroadcastTimer = null;
    this.pendingFrontendBroadcastTs = 0;
  }

  async _ingestRealtimeUpdates(normalizedUpdates, reportTs = Date.now(), options = {}) {
    if (!Array.isArray(normalizedUpdates) || normalizedUpdates.length === 0) return;
    await this._ensureResourceAlertSnapshotLoaded();
    if (this._shouldCacheResourceAlertSamples(reportTs)) {
      await this._cacheResourceAlertSamples(normalizedUpdates, reportTs);
    }
    this._cacheLatestReportUpdates(normalizedUpdates, reportTs);
    if (!options.batchFrontend && this.resourceAlertSnapshotDirty) {
      // HTTP has no live attachment to recover its open minute from.
      await this._persistResourceAlertSnapshotIfNeeded(reportTs, true);
    }
    if (options.batchFrontend === true) {
      this._broadcastBatch(normalizedUpdates, reportTs, 'single');
      this._queueFrontendBroadcastBatch(normalizedUpdates, reportTs);
    } else {
      this._broadcastBatch(normalizedUpdates, reportTs);
    }
  }

  _queueFrontendBroadcastBatch(updates, reportTs = Date.now()) {
    if (!Array.isArray(updates) || updates.length === 0 || this._getFrontendAllSubscriberCount() === 0) return;

    for (const update of updates) {
      if (!update || !update.serverId || !Array.isArray(update.samples) || update.samples.length === 0) continue;
      const serverId = String(update.serverId);
      if (!this.sessions.hasTableDemand(serverId)) continue;
      const existing = this.pendingFrontendBroadcasts.get(serverId);
      const samples = existing
        ? existing.samples.concat(update.samples)
        : update.samples.slice();

      this.pendingFrontendBroadcasts.delete(serverId);
      this.pendingFrontendBroadcasts.set(serverId, {
        serverId,
        samples: samples
          .sort((a, b) => Number(a?.ts || 0) - Number(b?.ts || 0))
          .slice(-UPDATE_MAX_BATCH_SAMPLES)
      });
    }

    while (this.pendingFrontendBroadcasts.size > LATEST_REPORT_CACHE_MAX_SERVERS) {
      const oldestServerId = this.pendingFrontendBroadcasts.keys().next().value;
      if (oldestServerId === undefined) break;
      this.pendingFrontendBroadcasts.delete(oldestServerId);
    }

    if (this.pendingFrontendBroadcasts.size === 0) return;
    this.pendingFrontendBroadcastTs = Math.max(
      this.pendingFrontendBroadcastTs,
      Number(reportTs) || Date.now()
    );
    if (this.frontendBroadcastTimer !== null) return;

    this.frontendBroadcastTimer = setTimeout(() => {
      this.frontendBroadcastTimer = null;
      this._flushFrontendBroadcastBatch();
    }, AGENT_WSS_FRONTEND_BATCH_WINDOW_MS);
  }

  _flushFrontendBroadcastBatch() {
    if (this.frontendBroadcastTimer !== null) {
      clearTimeout(this.frontendBroadcastTimer);
      this.frontendBroadcastTimer = null;
    }
    if (this.pendingFrontendBroadcasts.size === 0) {
      this.pendingFrontendBroadcastTs = 0;
      return;
    }

    const updates = Array.from(this.pendingFrontendBroadcasts.values());
    const ts = this.pendingFrontendBroadcastTs || Date.now();
    this.pendingFrontendBroadcasts = new Map();
    this.pendingFrontendBroadcastTs = 0;
    this._broadcastBatch(updates, ts, 'all');
  }

  _pruneLatestReportUpdates(now = Date.now()) {
    for (const [serverId, update] of this.latestReportUpdates) {
      if (!update || now - update.reportTs > LATEST_REPORT_CACHE_TTL_MS) {
        this.latestReportUpdates.delete(serverId);
      }
    }
  }

  _cacheLatestReportUpdates(updates, reportTs = Date.now()) {
    this._pruneLatestReportUpdates(reportTs);

    for (const update of updates) {
      if (!update || !update.serverId || !Array.isArray(update.samples) || update.samples.length === 0) continue;
      const serverId = String(update.serverId);
      // delete + set 让 Map 的插入顺序同时代表最近更新时间，便于限制内存上限。
      this.latestReportUpdates.delete(serverId);
      this.latestReportUpdates.set(serverId, maskPublicIpUpdate({
        serverId,
        reportTs,
        samples: update.samples
      }));
    }

    while (this.latestReportUpdates.size > LATEST_REPORT_CACHE_MAX_SERVERS) {
      const oldestServerId = this.latestReportUpdates.keys().next().value;
      if (oldestServerId === undefined) break;
      this.latestReportUpdates.delete(oldestServerId);
    }
  }

  // One replaceable, public-projection replay per host. Active WSS uses
  // history cadence plus a final checkpoint on the last viewer's departure.
  async _saveReplay(ids) {
    const storage = this.state.storage;
    const chunkSize = 96 * 1024;
    await Promise.all(ids.map(async id => {
      const update = this.latestReportUpdates.get(id);
      if (!update) return;
      try {
        const key = 'replay:v1:' + id;
        const bytes = new TextEncoder().encode(JSON.stringify(update));
        if (bytes.length <= chunkSize) {
          await storage.put(key, bytes);
        } else {
          const parts = Math.ceil(bytes.length / chunkSize);
          if (parts > 16) throw new RangeError('oversize replay');
          const entries = { [key]: { parts, length: bytes.length } };
          for (let i = 0; i < parts; i++) {
            entries[key + '/' + i] = bytes.slice(i * chunkSize, (i + 1) * chunkSize);
          }
          await storage.put(entries);
        }
      } catch {
        // Optional replay must never invalidate an already committed report.
        console.warn('[metrics] replay checkpoint unavailable');
      }
    }));
  }

  async _restoreReplay(ids) {
    const storage = this.state.storage;
    this._pruneLatestReportUpdates();
    const missing = ids.filter(id => !this.latestReportUpdates.has(id));
    const read = async () => {
      while (missing.length) {
        const id = missing.pop();
        const key = 'replay:v1:' + id;
        try {
          const head = await storage.get(key);
          if (!head) continue;
          let bytes = head;
          if (head.parts) {
            bytes = new Uint8Array(head.length);
            for (let i = 0; i < head.parts; i++) {
              bytes.set(await storage.get(key + '/' + i), i * 96 * 1024);
            }
          }
          const update = JSON.parse(new TextDecoder().decode(bytes));
          if (update.serverId === id && Date.now() - update.reportTs <= LATEST_REPORT_CACHE_TTL_MS &&
              !this.latestReportUpdates.has(id)) {
            this.latestReportUpdates.set(id, update);
          }
        } catch {
          console.warn('[metrics] replay read unavailable');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(missing.length, 6) }, read));
    while (this.latestReportUpdates.size > LATEST_REPORT_CACHE_MAX_SERVERS) {
      this.latestReportUpdates.delete(this.latestReportUpdates.keys().next().value);
    }
  }

  _getLatestReportUpdates(serverIds) {
    const now = Date.now();
    this._pruneLatestReportUpdates(now);
    const updates = [];
    for (const serverId of serverIds) {
      const update = this.latestReportUpdates.get(serverId);
      if (update) {
        updates.push(maskPublicIpUpdate({
          ...update,
          reportAgeMs: Math.max(0, now - update.reportTs)
        }));
      }
    }
    return updates;
  }

  _normalizeBatchUpdates(updates) {
    const now = Date.now();
    return updates.map(item => {
      if (!item || !item.serverId) return null;
      const serverId = String(item.serverId);
      const rawSamples = Array.isArray(item.samples)
        ? item.samples
        : (item.payload ? [{ ts: now, payload: item.payload }] : []);

      const samples = rawSamples.map(sample => {
        if (!sample || typeof sample !== 'object') return null;
        const data = sample.data || sample.payload || sample.metrics;
        if (!data || typeof data !== 'object') return null;
        const ts = normalizeMetricTimestamp(sample.ts || sample.timestamp || data.sample_timestamp || data.last_updated || data.timestamp, now);
        return { ts, data };
      }).filter(Boolean);

      if (samples.length === 0) return null;
      samples.sort((a, b) => a.ts - b.ts);
      return { serverId, samples };
    }).filter(Boolean);
  }

  _broadcastBatch(updates, ts = Date.now(), targetScope = null) {
    const messages = new Map();
    const masked = new Map();
    for (const [ws, sub] of this.sessions.frontends) {
      if (!sub.active || !sub.ids.size) continue;
      if (targetScope && (targetScope === 'all') !== (sub.scope === 'all')) continue;
      if (!messages.has(sub.key)) {
        const selected = updates.filter(item => sub.ids.has(item.serverId));
        const scoped = sub.view === 'admin' ? selected : selected.map(item => {
          if (!masked.has(item)) masked.set(item, maskPublicIpUpdate(item));
          return masked.get(item);
        });
        messages.set(sub.key, encodeBatch(scoped, ts));
      }
      try {
        for (const { message, bytes } of messages.get(sub.key)) {
          if ((ws.bufferedAmount || 0) + bytes > MAX_BUFFER_BYTES) {
            ws.close(1013, 'slow consumer');
            break;
          }
          ws.send(message);
        }
      } catch { /* The runtime delivers a close/error event. */ }
    }
  }
};
