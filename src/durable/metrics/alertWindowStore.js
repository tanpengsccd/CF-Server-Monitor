import { RESOURCE_ALERT_COMPACT_RESULT_FORMAT } from '../../utils/config.js';
import { normalizeMetricTimestamp } from './broadcastSerializer.js';

const RESOURCE_ALERT_STORAGE_KEY = 'resource_alert_windows_v1';
const RESOURCE_ALERT_BUCKET_MS = 60 * 1000;
const RESOURCE_ALERT_MAX_BUCKETS = 10;
const RESOURCE_ALERT_MAX_SERVERS = 1000;
const RESOURCE_ALERT_EVALUATE_RULE_BATCH_MAX = 20;
const RESOURCE_ALERT_SNAPSHOT_INTERVAL_MS = 60 * 1000;
const RESOURCE_ALERT_CACHE_ACTIVE_GRACE_MS = 3 * 60 * 1000;
const RESOURCE_ALERT_LATEST_TOLERANCE_MS = 2 * 60 * 1000;
const RESOURCE_ALERT_MIN_SAMPLE_RATIO = 0.4;
const RESOURCE_ALERT_MIN_SAMPLE_COUNT = 2;
const RESOURCE_ALERT_MODE_AVERAGE = 'average';
const RESOURCE_ALERT_MODE_CONTINUOUS = 'continuous';
function getAlertCutoffMinute(now, buckets) {
  return Math.floor(now / RESOURCE_ALERT_BUCKET_MS) * RESOURCE_ALERT_BUCKET_MS -
    Math.max(0, buckets - 1) * RESOURCE_ALERT_BUCKET_MS;
}

function toFiniteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// 连接数缺失时必须保持 null：兜底成 0 会让不报该字段的旧 agent 被判为“已恢复”。
function toOptionalCount(value) {
  if (value === undefined || value === null || value === '') return null;
  return toFiniteNumber(value);
}

function normalizeResourceAlertSample(sample) {
  if (!sample || typeof sample !== 'object') {
    return null;
  }

  const data = sample.data || sample.payload || sample.metrics;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }

  const metrics = data.metrics || data.payload || data;
  const ts = normalizeMetricTimestamp(sample.ts || sample.timestamp || metrics.sample_timestamp || metrics.last_updated || metrics.timestamp);
  const cpu = toFiniteNumber(metrics.cpu);
  const ramTotal = toFiniteNumber(metrics.ram_total);
  const ramUsed = toFiniteNumber(metrics.ram_used);
  const ram = ramTotal && ramTotal > 0 && ramUsed !== null
    ? (ramUsed / ramTotal) * 100
    : null;
  const diskTotal = toFiniteNumber(metrics.disk_total);
  const diskUsed = toFiniteNumber(metrics.disk_used);
  const disk = diskTotal && diskTotal > 0 && diskUsed !== null
    ? (diskUsed / diskTotal) * 100
    : null;
  const netIn = Math.max(0, toFiniteNumber(metrics.net_in_speed) ?? 0);
  const netOut = Math.max(0, toFiniteNumber(metrics.net_out_speed) ?? 0);
  const tcpConn = toOptionalCount(metrics.tcp_conn);
  const udpConn = toOptionalCount(metrics.udp_conn);

  return {
    ts,
    minuteTs: Math.floor(ts / RESOURCE_ALERT_BUCKET_MS) * RESOURCE_ALERT_BUCKET_MS,
    cpu,
    ram,
    disk,
    netIn,
    netOut,
    netTotal: netIn + netOut,
    tcpConn,
    udpConn
  };
}

function normalizeThresholds(thresholds = {}) {
  const normalize = value => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  };

  return {
    cpu: normalize(thresholds.cpuPercent),
    ram: normalize(thresholds.ramPercent),
    disk: normalize(thresholds.diskPercent),
    netIn: normalize(thresholds.netInBps),
    netOut: normalize(thresholds.netOutBps),
    netTotal: normalize(thresholds.netTotalBps),
    tcpConn: normalize(thresholds.tcpConn),
    udpConn: normalize(thresholds.udpConn)
  };
}

function normalizeResourceAlertMode(value) {
  return String(value || '').trim().toLowerCase() === RESOURCE_ALERT_MODE_CONTINUOUS
    ? RESOURCE_ALERT_MODE_CONTINUOUS
    : RESOURCE_ALERT_MODE_AVERAGE;
}

function getMetricValue(sample, metric) {
  const value = sample?.[metric];
  return Number.isFinite(value) ? value : null;
}

function summarizeMetric(samples, metric) {
  const values = samples
    .map(sample => getMetricValue(sample, metric))
    .filter(value => value !== null);
  if (values.length === 0) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    current: values[values.length - 1],
    min: Math.min(...values),
    max: Math.max(...values),
    avg: sum / values.length
  };
}

function getResourceAlertSampleSpan(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return 0;
  return Math.max(0, samples[samples.length - 1].minuteTs - samples[0].minuteTs);
}

function getResourceAlertLatestTolerance(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return RESOURCE_ALERT_LATEST_TOLERANCE_MS;
  const avgSpacing = getResourceAlertSampleSpan(samples) / (samples.length - 1);
  return Math.max(RESOURCE_ALERT_LATEST_TOLERANCE_MS, avgSpacing * 1.5);
}

function hasSufficientResourceAlertSamples(samples, windowMinutes) {
  if (!Array.isArray(samples) || samples.length < RESOURCE_ALERT_MIN_SAMPLE_COUNT) return false;

  const requiredByCount = Math.ceil(windowMinutes * RESOURCE_ALERT_MIN_SAMPLE_RATIO);
  if (samples.length >= requiredByCount) return true;

  const targetSpan = Math.max(1, windowMinutes - 1) *
    RESOURCE_ALERT_BUCKET_MS *
    RESOURCE_ALERT_MIN_SAMPLE_RATIO;
  return getResourceAlertSampleSpan(samples) >= targetSpan;
}


// Open minute buckets are checkpointed with the reporting socket between full
// snapshots. Fixed-width tuples preserve missing metrics (NaN) and sample time.
const fields = ['ts', 'cpu', 'ram', 'disk', 'netIn', 'netOut', 'tcpConn', 'udpConn'];

export function packBuckets(window) {
  if (!window?.samples.length) return;
  return new Float64Array(window.samples.slice(-RESOURCE_ALERT_MAX_BUCKETS)
    .flatMap(sample => fields.map(field => sample[field] ?? NaN))).buffer;
}

export function unpackBuckets(buffer) {
  if (!(buffer instanceof ArrayBuffer)) return [];
  const values = new Float64Array(buffer);
  const samples = [];
  for (let i = 0; i + fields.length <= values.length; i += fields.length) {
    const sample = {};
    fields.forEach((field, j) => {
      sample[field] = Number.isNaN(values[i + j]) ? null : values[i + j];
    });
    sample.minuteTs = Math.floor(sample.ts / RESOURCE_ALERT_BUCKET_MS) * RESOURCE_ALERT_BUCKET_MS;
    sample.netTotal = sample.netIn + sample.netOut;
    samples.push(sample);
  }
  return samples;
}

export const withAlertWindows = Base => class extends Base {
  constructor(...args) {
    super(...args);
    this.resourceAlertWindows = new Map();
    this.resourceAlertSnapshotLoaded = false;
    this.resourceAlertSnapshotLoad = null;
    this.resourceAlertSnapshotSave = null;
    this.resourceAlertGeneration = 0;
    this.resourceAlertSnapshotDirty = false;
    this.resourceAlertLastSnapshotSave = 0;
    this.resourceAlertCacheActiveUntil = 0;
    this.savedAlertLease = 0;
  }

  _normalizeResourceAlertServerIds(ids) {
    if (!Array.isArray(ids) || ids.length > RESOURCE_ALERT_MAX_SERVERS) {
      return { ok: false, ids: [] };
    }

    const seen = new Set();
    const normalized = [];
    for (const id of ids) {
      if (typeof id !== 'string') {
        return { ok: false, ids: [] };
      }

      const value = id.trim();
      if (!this._isValidServerId(value)) {
        return { ok: false, ids: [] };
      }

      if (seen.has(value)) continue;
      seen.add(value);
      normalized.push(value);
    }
    return { ok: true, ids: normalized };
  }

  _normalizeResourceAlertEvaluationRules(rules) {
    if (
      !Array.isArray(rules) ||
      rules.length === 0 ||
      rules.length > RESOURCE_ALERT_EVALUATE_RULE_BATCH_MAX
    ) {
      return { ok: false, rules: [] };
    }

    const normalized = [];
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        return { ok: false, rules: [] };
      }

      const ruleId = typeof rule.ruleId === 'string'
        ? rule.ruleId.trim()
        : String(rule.ruleId || '').trim();
      if (!this._isValidServerId(ruleId)) {
        return { ok: false, rules: [] };
      }

      const serverIds = this._normalizeResourceAlertServerIds(rule.serverIds);
      if (!serverIds.ok) {
        return { ok: false, rules: [] };
      }

      normalized.push({
        ruleId,
        serverIds: serverIds.ids,
        mode: rule.mode,
        windowMinutes: rule.windowMinutes,
        thresholds: rule.thresholds
      });
    }

    return { ok: true, rules: normalized };
  }

  _activateResourceAlertCache(now = Date.now()) {
    this.resourceAlertCacheActiveUntil = Math.max(
      this.resourceAlertCacheActiveUntil,
      now + RESOURCE_ALERT_CACHE_ACTIVE_GRACE_MS
    );
  }

  _shouldCacheResourceAlertSamples(now = Date.now()) {
    // A failed read is unknown. Buffer this frame and retry the snapshot
    // before permitting any replacement write.
    return !this.resourceAlertSnapshotLoaded || now <= this.resourceAlertCacheActiveUntil;
  }

  async _ensureResourceAlertSnapshotLoaded() {
    if (this.resourceAlertSnapshotLoaded) return;

    if (!this.resourceAlertSnapshotLoad) {
      this.resourceAlertSnapshotLoad = this._loadResourceAlertSnapshot()
        .finally(() => { this.resourceAlertSnapshotLoad = null; });
    }
    return this.resourceAlertSnapshotLoad;
  }

  async _loadResourceAlertSnapshot() {
    try {
      const snapshot = await this.state.storage.get(RESOURCE_ALERT_STORAGE_KEY);
      const windows = Array.isArray(snapshot?.windows) ? [...snapshot.windows] : [];
      for (let i = 1; i < (snapshot?.parts || 1); i++) {
        windows.push(...await this.state.storage.get(RESOURCE_ALERT_STORAGE_KEY + ':' + i));
      }
      this.savedAlertLease = Number(snapshot?.activeUntil) || 0;
      this.resourceAlertCacheActiveUntil = Math.max(this.savedAlertLease, this.resourceAlertCacheActiveUntil);
      const now = Date.now();
      const cutoffMinute = getAlertCutoffMinute(now, RESOURCE_ALERT_MAX_BUCKETS);

      for (const item of windows) {
        if (!item || !item.serverId || !Array.isArray(item.samples)) continue;
        const samples = item.samples
          .filter(sample => sample && Number(sample.minuteTs) >= cutoffMinute)
          .sort((a, b) => a.minuteTs - b.minuteTs)
          .slice(-RESOURCE_ALERT_MAX_BUCKETS);
        if (samples.length > 0) {
          const id = String(item.serverId);
          const merged = new Map(samples.map(sample => [sample.minuteTs, sample]));
          for (const sample of this.resourceAlertWindows.get(id)?.samples || []) {
            if (!(merged.get(sample.minuteTs)?.ts > sample.ts)) merged.set(sample.minuteTs, sample);
          }
          this.resourceAlertWindows.set(id, {
            samples: [...merged.values()].sort((a, b) => a.minuteTs - b.minuteTs).slice(-RESOURCE_ALERT_MAX_BUCKETS)
          });
        }
      }

      this._pruneResourceAlertWindows(now);
      this.resourceAlertSnapshotLoaded = true;
      this.resourceAlertLastSnapshotSave = Number(snapshot?.savedAt) || 0;
    } catch (e) {
      console.warn('[resource-alert] load snapshot failed:', e.message || e);
    }
  }

  _markResourceAlertDirty() {
    this.resourceAlertGeneration++;
    this.resourceAlertSnapshotDirty = true;
  }

  _pruneResourceAlertWindows(now = Date.now()) {
    const cutoffMinute = getAlertCutoffMinute(now, RESOURCE_ALERT_MAX_BUCKETS);
    let changed = false;
    for (const [serverId, window] of this.resourceAlertWindows) {
      const originalSamples = Array.isArray(window?.samples) ? window.samples : [];
      const samples = originalSamples
        .filter(sample => sample && Number(sample.minuteTs) >= cutoffMinute)
        .sort((a, b) => a.minuteTs - b.minuteTs)
        .slice(-RESOURCE_ALERT_MAX_BUCKETS);

      if (samples.length === 0) {
        this.resourceAlertWindows.delete(serverId);
        changed = true;
      } else {
        const sameSamples = samples.length === originalSamples.length &&
          samples.every((sample, index) => sample === originalSamples[index]);
        if (!sameSamples) changed = true;
        this.resourceAlertWindows.set(serverId, { samples });
      }
    }

    while (this.resourceAlertWindows.size > RESOURCE_ALERT_MAX_SERVERS) {
      const oldestServerId = this.resourceAlertWindows.keys().next().value;
      if (oldestServerId === undefined) break;
      this.resourceAlertWindows.delete(oldestServerId);
      changed = true;
    }

    if (changed) this._markResourceAlertDirty();
    return changed;
  }

  async _cacheResourceAlertSamples(updates, now = Date.now()) {
    this._pruneResourceAlertWindows(now);

    for (const update of updates) {
      if (!update || !update.serverId || !Array.isArray(update.samples)) continue;
      const serverId = String(update.serverId);
      const minuteMap = new Map(
        (this.resourceAlertWindows.get(serverId)?.samples || []).map(sample => [sample.minuteTs, sample])
      );

      for (const sample of update.samples) {
        const normalized = normalizeResourceAlertSample(sample);
        if (!normalized || minuteMap.get(normalized.minuteTs)?.ts > normalized.ts) continue;
        minuteMap.set(normalized.minuteTs, normalized);
      }

      const samples = Array.from(minuteMap.values())
        .filter(sample => sample && Number(sample.minuteTs) >= getAlertCutoffMinute(now, RESOURCE_ALERT_MAX_BUCKETS))
        .sort((a, b) => a.minuteTs - b.minuteTs)
        .slice(-RESOURCE_ALERT_MAX_BUCKETS);

      if (samples.length > 0) {
        this.resourceAlertWindows.delete(serverId);
        this.resourceAlertWindows.set(serverId, { samples });
        this._markResourceAlertDirty();
      }
    }

    await this._persistResourceAlertSnapshotIfNeeded(now);
  }

  async _persistResourceAlertSnapshotIfNeeded(now = Date.now(), force = false) {
    // Never overwrite a snapshot we failed to read. Serialize puts across generations.
    if (!this.resourceAlertSnapshotLoaded) return;
    if (this.resourceAlertSnapshotSave) {
      if (!force) return;
      await this.resourceAlertSnapshotSave.catch(() => {});
      return this._persistResourceAlertSnapshotIfNeeded(now, true);
    }
    const renewLease = this.resourceAlertCacheActiveUntil - this.savedAlertLease >= RESOURCE_ALERT_SNAPSHOT_INTERVAL_MS;
    if (!this.resourceAlertSnapshotDirty && !renewLease && !force) return;
    if (!force && !renewLease && now - this.resourceAlertLastSnapshotSave < RESOURCE_ALERT_SNAPSHOT_INTERVAL_MS) return;

    this._pruneResourceAlertWindows(now);
    const generation = this.resourceAlertGeneration;
    const windows = [];
    for (const [serverId, window] of this.resourceAlertWindows) {
      if (!window || !Array.isArray(window.samples) || window.samples.length === 0) continue;
      windows.push({
        serverId,
        samples: window.samples
      });
    }

    try {
      // Keep each value below the KV limit, atomically replace all parts.
      const activeUntil = this.resourceAlertCacheActiveUntil;
      const parts = Math.max(1, Math.ceil(windows.length / 24));
      const head = { savedAt: now, activeUntil, parts, windows: windows.slice(0, 24) };
      if (parts === 1) {
        this.resourceAlertSnapshotSave = this.state.storage.put(RESOURCE_ALERT_STORAGE_KEY, head);
      } else {
        const entries = { [RESOURCE_ALERT_STORAGE_KEY]: head };
        for (let i = 1; i < parts; i++) {
          entries[RESOURCE_ALERT_STORAGE_KEY + ':' + i] = windows.slice(i * 24, i * 24 + 24);
        }
        this.resourceAlertSnapshotSave = this.state.storage.put(entries);
      }
      await this.resourceAlertSnapshotSave;
      this.savedAlertLease = activeUntil;
      if (generation === this.resourceAlertGeneration) this.resourceAlertSnapshotDirty = false;
      this.resourceAlertLastSnapshotSave = now;
    } catch (e) {
      console.warn('[resource-alert] persist snapshot failed:', e.message || e);
    } finally {
      this.resourceAlertSnapshotSave = null;
    }
  }

  _evaluateResourceAlertRule(rule = {}, now = Date.now(), options = {}) {
    const compact = options.resultFormat === RESOURCE_ALERT_COMPACT_RESULT_FORMAT;
    const windowMinutesNumber = Number(rule.windowMinutes);
    const windowMinutes = Number.isInteger(windowMinutesNumber)
      ? Math.max(5, Math.min(10, windowMinutesNumber))
      : 5;
    const cutoffMinute = getAlertCutoffMinute(now, windowMinutes);
    const mode = normalizeResourceAlertMode(rule.mode);
    const thresholds = normalizeThresholds(rule.thresholds);
    const metricThresholds = [
      ['cpu', thresholds.cpu],
      ['ram', thresholds.ram],
      ['disk', thresholds.disk],
      ['netIn', thresholds.netIn],
      ['netOut', thresholds.netOut],
      ['netTotal', thresholds.netTotal],
      ['tcpConn', thresholds.tcpConn],
      ['udpConn', thresholds.udpConn]
    ].filter(([, threshold]) => threshold > 0);

    const alerts = [];
    const evaluatedServerIds = [];
    const evaluations = [];
    if (metricThresholds.length === 0) {
      return { ruleId: rule.ruleId, now, mode, windowMinutes, alerts, evaluatedServerIds, evaluations };
    }

    for (const serverId of rule.serverIds || []) {
      const samples = (this.resourceAlertWindows.get(serverId)?.samples || [])
        .filter(sample => sample && Number(sample.minuteTs) >= cutoffMinute)
        .sort((a, b) => a.minuteTs - b.minuteTs);
      if (!hasSufficientResourceAlertSamples(samples, windowMinutes)) continue;

      const latestSample = samples[samples.length - 1];
      if (!latestSample || now - latestSample.ts > getResourceAlertLatestTolerance(samples)) continue;

      const metrics = [];
      const evaluationMetrics = [];
      let canEvaluateAllMetrics = true;
      for (const [metric, threshold] of metricThresholds) {
        const metricSamples = samples
          .map(sample => ({ sample, value: getMetricValue(sample, metric) }))
          .filter(item => item.value !== null);
        if (!hasSufficientResourceAlertSamples(metricSamples.map(item => item.sample), windowMinutes)) {
          canEvaluateAllMetrics = false;
          break;
        }
        const summary = summarizeMetric(metricSamples.map(item => item.sample), metric);
        if (!summary) {
          canEvaluateAllMetrics = false;
          break;
        }

        const triggerValue = mode === RESOURCE_ALERT_MODE_AVERAGE ? summary.avg : summary.current;
        const isTriggered = mode === RESOURCE_ALERT_MODE_AVERAGE
          ? triggerValue > threshold
          : metricSamples.every(item => item.value > threshold);

        if (compact && !isTriggered) {
          // compact-v1：规则级定义只返回一次，节点仅返回 triggerValue/current/min/max/avg。
          evaluationMetrics.push([triggerValue, summary.current, summary.min, summary.max, summary.avg]);
        } else {
          const metricEvaluation = {
            metric,
            mode,
            threshold,
            triggerValue,
            triggered: isTriggered,
            ...summary
          };
          evaluationMetrics.push(metricEvaluation);
          if (isTriggered) metrics.push(metricEvaluation);
        }
      }

      if (!canEvaluateAllMetrics) continue;
      if (compact) {
        // 告警节点保留完整 alerts 即可；只有未触发节点才可能需要恢复判断。
        if (metrics.length === 0) evaluations.push({ serverId, metrics: evaluationMetrics });
      } else {
        evaluatedServerIds.push(serverId);
        evaluations.push({
          serverId,
          mode,
          windowMinutes,
          sampleCount: samples.length,
          minSampleRatio: RESOURCE_ALERT_MIN_SAMPLE_RATIO,
          latestTs: latestSample.ts,
          metrics: evaluationMetrics
        });
      }

      if (metrics.length > 0) {
        alerts.push({
          serverId,
          mode,
          windowMinutes,
          sampleCount: samples.length,
          minSampleRatio: RESOURCE_ALERT_MIN_SAMPLE_RATIO,
          latestTs: latestSample.ts,
          metrics
        });
      }
    }

    if (compact && (alerts.length > 0 || evaluations.length > 0)) {
      return {
        ruleId: rule.ruleId,
        format: RESOURCE_ALERT_COMPACT_RESULT_FORMAT,
        metricDefinitions: evaluations.length > 0
          ? metricThresholds.map(([metric, threshold]) => ({ metric, mode, threshold }))
          : [],
        alerts,
        evaluations
      };
    }
    return { ruleId: rule.ruleId, now, mode, windowMinutes, alerts, evaluatedServerIds, evaluations };
  }

  async _evaluateResourceAlertRules(rules = [], options = {}) {
    const now = Date.now();
    this._pruneResourceAlertWindows(now);
    const results = [];

    for (const rule of rules) {
      results.push(this._evaluateResourceAlertRule(rule, now, options));
    }

    await this._persistResourceAlertSnapshotIfNeeded(now);
    return { now, results };
  }
};
