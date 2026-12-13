import { saveMetricsHistory } from '../../database/schema.js';
import { onMetricsPersisted } from '../../services/metricsPersisted.js';
import { applyClientIpFallback } from '../../utils/metrics.js';
import { patchServerDetailCache } from '../../utils/cache.js';
import { AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS } from '../../utils/config.js';
import { applyHistoryMetricAggregates, collectHistoryMetricAggregates, mergeHistoryMetricAggregates } from '../../utils/metricsIngestion.js';
import { packBuckets, unpackBuckets } from './alertWindowStore.js';

// V1 stores only maxima and (sum, count) pairs, independent of batch length.
// Freeze the field order for compatibility when history policy evolves.
const maxima = ['net_in_speed', 'net_out_speed', 'disk_read_bps', 'disk_write_bps',
  'disk_read_iops', 'disk_write_iops', 'disk_await_ms', 'disk_util', 'processes', 'tcp_conn', 'udp_conn'];
const averages = ['cpu', 'ram_used', 'swap_used', 'ping_ct', 'ping_cu', 'ping_cm', 'ping_bd',
  'loss_ct', 'loss_cu', 'loss_cm', 'loss_bd'];

function pack(aggregate) {
  if (!aggregate) return;
  return new Float64Array([
    ...maxima.map(key => aggregate.max[key] ?? NaN),
    ...averages.flatMap(key => [aggregate.avg[key]?.sum ?? NaN, aggregate.avg[key]?.count || 0])
  ]).buffer;
}

function unpack(buffer) {
  if (!(buffer instanceof ArrayBuffer)) return;
  const numbers = new Float64Array(buffer);
  const max = {}, avg = {};
  let i = 0;
  for (const key of maxima) {
    const value = numbers[i++];
    if (Number.isFinite(value)) max[key] = value;
  }
  for (const key of averages) {
    const sum = numbers[i++], count = numbers[i++];
    if (count) avg[key] = { sum, count };
  }
  return { max, avg };
}

const historyKey = id => 'history:v1:' + id;

export const withHistory = Base => class extends Base {
  agentHistoryWrites = new Map();
  historyLoads = new Map();

  _restoreCheckpoint(a) {
    const id = a.serverId;
    const state = this.agentHistoryWrites.get(id);
    // Every live socket for one host carries a replica, never an additive shard.
    if (!state || (a.revision || 0) > (state.revision || 0)) {
      this.agentHistoryWrites.set(id, {
        revision: a.revision || 0, lastD1WriteTs: a.lastD1WriteTs || 0,
        pendingHistoryAggregate: unpack(a.pending), onDisk: !!a.onDisk
      });
    }
    if (a.buckets) {
      const merged = new Map((this.resourceAlertWindows.get(id)?.samples || []).map(s => [s.minuteTs, s]));
      for (const sample of unpackBuckets(a.buckets)) {
        if (!(merged.get(sample.minuteTs)?.ts > sample.ts)) merged.set(sample.minuteTs, sample);
      }
      this.resourceAlertWindows.set(id, {
        samples: [...merged.values()].sort((a, b) => a.minuteTs - b.minuteTs).slice(-10)
      });
      this._markResourceAlertDirty();
    }
  }

  async _loadDisconnectedHistory(id, expectedRevision = 0) {
    const current = this.agentHistoryWrites.get(id);
    if (current && (current.revision || 0) >= expectedRevision) return;
    if (!this.historyLoads.has(id)) {
      this.historyLoads.set(id, this.state.storage.get(historyKey(id)).then(saved => {
        if (saved) this._restoreCheckpoint(saved);
      }).finally(() => this.historyLoads.delete(id)));
    }
    await this.historyLoads.get(id);
  }

  async _checkpointHistory(id, state, fallback) {
    const peers = this.registry?.byServer.get(id);
    const checkpoint = {
      revision: state.revision = (state.revision || 0) + 1,
      lastD1WriteTs: state.lastD1WriteTs,
      pending: pack(state.pendingHistoryAggregate),
      buckets: this.resourceAlertSnapshotDirty ? packBuckets(this.resourceAlertWindows.get(id)) : undefined
    };
    // At most 264 bytes of history and 640 bytes of alert tuples. The remaining
    // fields are length-limited ASCII. On runtime refusal use one slot per host.
    let stored = 0;
    let spill = false;
    for (const ws of peers || (fallback && !this.closed.has(fallback) ? [fallback] : [])) {
      try {
        const a = ws.deserializeAttachment();
        const value = { ...a, ...checkpoint, onDisk: false };
        const bytes = (checkpoint.pending?.byteLength || 0) + (checkpoint.buckets?.byteLength || 0);
        if (bytes + JSON.stringify(value).length > 1800) throw new RangeError('checkpoint too large');
        ws.serializeAttachment(value);
        stored++;
      } catch {
        try {
          // A small pointer survives even when the full checkpoint cannot.
          ws.serializeAttachment({ ...ws.deserializeAttachment(), pending: undefined, buckets: undefined,
            lastD1WriteTs: state.lastD1WriteTs, revision: checkpoint.revision, onDisk: true });
          spill = true;
        } catch { /* Already disconnected. */ }
      }
    }
    if (!stored || spill) {
      state.onDisk = true;
      await this.state.storage.put(historyKey(id), { serverId: id, ...checkpoint, onDisk: true });
    } else if (state.onDisk) {
      await this.state.storage.delete(historyKey(id));
      state.onDisk = false;
    }
  }

  async _releaseHistory(id) {
    const state = this.agentHistoryWrites.get(id);
    if (!state || state.flushing || this.sessions.byServer.has(id)) return;
    if (state.pendingHistoryAggregate || state.lastD1WriteTs) await this._checkpointHistory(id, state);
    if (!this.sessions.byServer.has(id) && !state.flushing) this.agentHistoryWrites.delete(id);
  }

  async _persistAgentHistoryIfDue(ws, attachment, payload) {
    const serverId = String(payload.serverId || '');
    const now = Date.now();
    if (!this.agentHistoryWrites.has(serverId) && attachment.pending) {
      this._restoreCheckpoint({ ...attachment, serverId });
    }
    const state = this.agentHistoryWrites.get(serverId) || {};
    if (attachment.lastD1WriteTs > (state.lastD1WriteTs || 0)) {
      state.lastD1WriteTs = attachment.lastD1WriteTs;
    }
    const currentAggregate = payload.historyAggregate ||
      collectHistoryMetricAggregates([{ metrics: payload.metrics }]);

    if (state.flushing) {
      state.pendingHistoryAggregate = mergeHistoryMetricAggregates(
        state.pendingHistoryAggregate,
        currentAggregate
      );
      this.agentHistoryWrites.set(serverId, state);
      await this._checkpointHistory(serverId, state, ws);
      return { persisted: false, nextD1WriteAfterMs: 0 };
    }

    state.pendingHistoryAggregate = mergeHistoryMetricAggregates(
      state.pendingHistoryAggregate,
      currentAggregate
    );
    const intervalMs = Math.max(
      1000,
      Number(payload.reportIntervalMs) ||
      Number(attachment.reportIntervalMs) ||
      AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS
    );
    const lastWriteTs = Number(state.lastD1WriteTs) || 0;
    const nextWriteTs = lastWriteTs + intervalMs;

    if (lastWriteTs > 0 && now < nextWriteTs) {
      state.lastD1WriteTs = lastWriteTs;
      this.agentHistoryWrites.set(serverId, state);
      await this._checkpointHistory(serverId, state, ws);
      return { persisted: false, nextD1WriteAfterMs: nextWriteTs - now };
    }

    state.flushing = true;
    let committed = false;
    const aggregateForWrite = state.pendingHistoryAggregate;
    delete state.pendingHistoryAggregate;
    this.agentHistoryWrites.set(serverId, state);
    try {
      // 探针没探到公网 IP 时用握手连接的来源 IP 按地址族补位。
      // 只在真正落库的这一帧执行，避免每帧上报都做判空/正则。
      const metrics = applyClientIpFallback(
        applyHistoryMetricAggregates(payload.metrics, aggregateForWrite),
        attachment.clientIp
      );
      const write = await saveMetricsHistory(
        this.env.DB,
        serverId,
        payload.historyPartitionId,
        metrics,
        payload.regionCode,
        payload.timestamp,
        payload.agentVersion
      );
      if (!write.ok) throw new Error(write.status);
      committed = true;
      const persistedAt = Date.now();
      state.lastD1WriteTs = persistedAt;
      if (write.status === 'inserted' && typeof this.state?.waitUntil === 'function') {
        this.state.waitUntil(this._getAgentServerDetail(serverId).then(detail => {
          if (!detail) return;
          return onMetricsPersisted(this.env, detail, metrics, (id, value) => {
            const entry = this.agentServerDetails.get(id);
            if (entry?.data) entry.data.traffic_alert_state = value;
            patchServerDetailCache(id, { traffic_alert_state: value });
          });
        }).catch(() => console.warn('[metrics] post-write lookup failed')));
      }
      await this._checkpointHistory(serverId, state, ws);
      return {
        persisted: true,
        nextD1WriteAfterMs: intervalMs
      };
    } catch (e) {
      // The peer can disconnect after D1 commits. Do not re-aggregate that write.
      if (committed) return { persisted: true, nextD1WriteAfterMs: intervalMs };
      state.pendingHistoryAggregate = mergeHistoryMetricAggregates(
        aggregateForWrite,
        state.pendingHistoryAggregate
      );
      await this._checkpointHistory(serverId, state, ws);
      throw e;
    } finally {
      state.flushing = false;
      this.agentHistoryWrites.set(serverId, state);
      if (this.closed.has(ws)) await this._releaseHistory(serverId);
    }
  }

};
