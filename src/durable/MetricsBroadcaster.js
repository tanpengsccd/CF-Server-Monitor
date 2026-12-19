import { GlobalShield } from './metrics/surgeShield.js';
import { pausedResponse } from '../services/surgeShield.js';
// Durable Object: 服务器监控指标广播中心
// 负责维护 WebSocket 连接并在收到新指标时向订阅者实时推送
//
// - 连接通过 /api/ws?subscribe=<scope> 建立
//   scope = 'all'        -> 订阅所有服务器更新（首页）
//   scope = <serverId>   -> 只订阅某台服务器的更新（详情页）
//
// - 后端 /update WSS 由本 DO 接收 Agent 指标，并向所有订阅者广播。
// - 兼容旧 POST 上报，/update 处理器在成功写入 DB 后会调用 /__do_push/<id>。
//
// - 前端订阅与 Agent 连接使用 DO WebSocket Hibernation API，闲置时休眠以节省资源。
//   心跳由消息处理器校验会话后响应。

import { AGENT_REPORT_KIND, isAgent, SessionRegistry, storeSubscription } from './metrics/sessionRegistry.js';
import { withScheduling } from './metrics/subscriptionScheduler.js';
import { withHistory } from './metrics/historyCheckpoint.js';
import { withBroadcast } from './metrics/broadcastSerializer.js';
import { withAlertWindows } from './metrics/alertWindowStore.js';
import { ProtocolObservations } from './metrics/protocolObservations.js';
import { ensureServerOptimization } from '../database/indexOptimization.js';
import { getServerDetail, clearServerDetailCache } from '../utils/cache.js';
import { getWssReportScheduleState, loadSiteSettings } from '../utils/settings.js';
import {
  AGENT_CONFIG_MD5_HEADER,
  AGENT_CONFIG_LEGACY_SCHEMA_VERSION,
  AGENT_CONFIG_SCHEMA_HEADER,
  AGENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_WSS_REPORT_INTERVAL,
  describeAgentConfig,
  normalizeConnectionMode,
  wssFallback,
  wssUnavailableResponse,
  normalizeWssReportInterval,
  normalizeAgentConfigSchemaVersion,
  serializeCorrection
} from '../utils/agentConfig.js';
import {
  collectHistoryMetricAggregates,
  getReportMetrics,
  normalizeAgentVersion,
  normalizeCorrectionValue,
  normalizeMetricSamples,
  toBroadcastSamples
} from '../utils/metricsIngestion.js';
import {
  resolveClientIpFromRequest
} from '../utils/metrics.js';
import {
  AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS,
  AGENT_SERVER_DETAIL_TTL_MS,
  SERVER_DETAIL_CACHE_MAX_ENTRIES,
  UPDATE_MAX_REQUEST_BYTES
} from '../utils/config.js';
import { MAX_SUBSCRIBE_IDS } from '../utils/liveSubscription.js';

const MAX_SERVER_ID_LENGTH = 64;
const SERVER_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const WS_POLICY_VIOLATION = 1008;
const WS_MESSAGE_TOO_BIG = 1009;
const WS_TRY_AGAIN_LATER = 1013;
const AGENT_WSS_SCHEDULE_INACTIVE = 'wss_schedule_inactive';
const AGENT_WSS_SCHEDULE_DISABLED = 'wss_disabled';
const ALLOWED_AGENT_REPORT_INTERVALS = new Set([30, 60, 120, 180]);
function parseAllowedOrigins(corsAllowedOrigins) {
  if (!corsAllowedOrigins || corsAllowedOrigins.trim() === '') {
    return [];
  }
  return corsAllowedOrigins
    .split(',')
    .map(o => o.trim())
    .filter(o => o !== '');
}

function normalizeConfigSchema(value) {
  const raw = String(value ?? '').trim().slice(0, 12);
  if (!raw) return '';
  const number = Number(raw);
  return Number.isInteger(number) && number > 0 ? String(number) : raw;
}

function normalizeConfigMd5(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(raw) ? raw : 'none';
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}


const MetricsState = withScheduling(withHistory(withAlertWindows(withBroadcast(class {}))));

export class MetricsBroadcaster extends MetricsState {
  constructor(state, env) {
    super();
    this.state = state;
    this.env = env;
    this.agentServerDetails = new Map();
    this.detailQueries = new Map();
    this.shield = new GlobalShield(this);
    this.protocols = new ProtocolObservations(state.storage);
    this.batchStats = { requests: 0, hosts: 0, replayOnly: 0 };
    this.closed = new WeakSet();
    this.frames = new WeakMap();
    this.state.setWebSocketAutoResponse?.();
  }

  get sessions() {
    return this.registry ??= new SessionRegistry(this);
  }

  async _ready(closing) {
    this.registry ??= new SessionRegistry(this, closing);
    await this.registry.ready();
    this.registry.activateLegacy();
  }

  get fullSubscribers() { return this.sessions.fullSubscribers; }
  get subscribedServerRefCount() { return this.sessions.subscribedServerRefCount; }

  _getFrontendSubscriberCount() { return this.sessions.subscribers; }
  _getFrontendAllSubscriberCount() { return this.sessions.tables; }
  _getAgentReportWebSockets() { return [...this.sessions.agents]; }

  _isValidServerId(id) {
    return (
      typeof id === 'string' &&
      id.length > 0 &&
      id.length <= MAX_SERVER_ID_LENGTH &&
      SERVER_ID_PATTERN.test(id)
    );
  }

  _isValidScope(scope) {
    return scope === 'all' || this._isValidServerId(scope);
  }

  _normalizeServerIds(ids) {
    if (ids === undefined) return { ok: true, ids: [] };
    if (!Array.isArray(ids) || ids.length > MAX_SUBSCRIBE_IDS) {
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

  _closeInvalidSubscription(ws) {
    try {
      ws.close(WS_POLICY_VIOLATION, 'invalid subscription');
    } catch (_) {}
  }

  _getSubscribeScope(msg, current) {
    if (!Object.prototype.hasOwnProperty.call(msg, 'scope') || msg.scope === undefined) {
      return current.scope || 'all';
    }
    return typeof msg.scope === 'string' ? msg.scope : null;
  }

  _isWebSocketUpgrade(request) {
    const upgradeHeader = request.headers.get('Upgrade');
    return !!upgradeHeader && upgradeHeader.toLowerCase() === 'websocket';
  }

  _sendWsJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (_) {}
  }

  _closeWsWithError(ws, message, code = 400, extra = {}, closeCode = WS_POLICY_VIOLATION, closeReason = message) {
    this._sendWsJson(ws, {
      type: 'error',
      ts: Date.now(),
      error: message,
      code,
      ...extra
    });
    try {
      ws.close(closeCode, closeReason);
    } catch (_) {}
  }

  _observeScheduleFallback(ws, reason) {
    const a = ws.deserializeAttachment?.();
    if (!a?.authenticated || !a.serverId) return;
    const write = this.protocols.record(a.serverId, null, reason);
    this.state.waitUntil?.(write);
  }

  _closeWsForInactiveAgentSchedule(ws) {
    this._observeScheduleFallback(ws, '409_window_closed');
    this._closeWsWithError(
      ws,
      'Agent WSS report outside active hours',
      409,
      {
        text: AGENT_WSS_SCHEDULE_INACTIVE,
        ...wssFallback({ mode: 'inactive', configured: true })
      },
      WS_TRY_AGAIN_LATER,
      AGENT_WSS_SCHEDULE_INACTIVE
    );
  }

  _closeWsForDisabledAgentSchedule(ws) {
    this._observeScheduleFallback(ws, '409_disabled');
    this._closeWsWithError(
      ws,
      'Agent WSS report disabled',
      409,
      {
        text: AGENT_WSS_SCHEDULE_DISABLED,
        ...wssFallback({ mode: 'disabled', configured: false })
      },
      WS_TRY_AGAIN_LATER,
      AGENT_WSS_SCHEDULE_DISABLED
    );
  }

  _decodeWsMessage(message) {
    if (typeof message === 'string') return message;
    if (message instanceof ArrayBuffer) return new TextDecoder().decode(message);
    if (ArrayBuffer.isView(message)) {
      return new TextDecoder().decode(message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength));
    }
    return String(message || '');
  }

  _normalizeAgentReportData(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    if (message.type === 'update' && message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)) {
      const payload = { ...message.payload };
      const inheritedFields = [
        'config_md5',
        'configMd5',
        'agent_config_md5',
        'agentConfigMd5',
        'config_schema',
        'configSchema',
        'agent_config_schema',
        'agentConfigSchema',
        'schema_version'
      ];
      for (const field of inheritedFields) {
        if (payload[field] === undefined && message[field] !== undefined) {
          payload[field] = message[field];
        }
      }
      return {
        ...payload,
        id: message.id ?? payload.id,
        ...(message.secret !== undefined && { secret: message.secret ?? payload.secret })
      };
    }
    return message;
  }

  _getAgentConfigState(data = {}, attachment = {}) {
    const reportedSchema = firstDefined(
      data.config_schema,
      data.configSchema,
      data.agent_config_schema,
      data.agentConfigSchema,
      data.schema_version
    );
    const reportedMd5 = firstDefined(
      data.config_md5,
      data.configMd5,
      data.agent_config_md5,
      data.agentConfigMd5
    );
    const requested = reportedSchema !== undefined || reportedMd5 !== undefined;
    const schema = normalizeConfigSchema(firstDefined(reportedSchema, attachment.configSchema));
    const md5 = normalizeConfigMd5(firstDefined(reportedMd5, attachment.configMd5));
    return { schema, md5, requested };
  }

  _isCorrectionAck(data) {
    return data && (
      Object.prototype.hasOwnProperty.call(data, 'rx_correction') ||
      Object.prototype.hasOwnProperty.call(data, 'tx_correction')
    );
  }

  _normalizeAgentReportIntervalMs(value) {
    const reportInterval = Number(value);
    if (Number.isInteger(reportInterval) && ALLOWED_AGENT_REPORT_INTERVALS.has(reportInterval)) {
      return reportInterval * 1000;
    }
    return null;
  }

  _getReportIntervalMs(serverDetail) {
    const reportIntervalMs = this._normalizeAgentReportIntervalMs(serverDetail?.report_interval);
    if (reportIntervalMs) {
      return reportIntervalMs;
    }
    return AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS;
  }

  _getWssReportIntervalMs(serverDetail) {
    return normalizeWssReportInterval(serverDetail?.wss_report_interval) * 1000;
  }

  _cacheDetail(key, data) {
    const now = Date.now();
    this.agentServerDetails.delete(key);
    this.agentServerDetails.set(key, { data, time: now });
    for (const [id, entry] of this.agentServerDetails) {
      if (this.agentServerDetails.size <= SERVER_DETAIL_CACHE_MAX_ENTRIES &&
          now - entry.time < AGENT_SERVER_DETAIL_TTL_MS) break;
      this.agentServerDetails.delete(id);
    }
  }

  async _getAgentServerDetail(serverId, forceRefresh = false) {
    const key = String(serverId || '');
    const cached = this.agentServerDetails.get(key);
    if (!forceRefresh && cached && Date.now() - cached.time < AGENT_SERVER_DETAIL_TTL_MS) return cached.data;
    if (!forceRefresh && this.detailQueries.has(key)) return this.detailQueries.get(key);
    if (forceRefresh) clearServerDetailCache();
    const lookup = getServerDetail(this.env.DB, key, true).then(data => {
      if (this.detailQueries.get(key) === lookup) this._cacheDetail(key, data);
      return data;
    }).finally(() => {
      if (this.detailQueries.get(key) === lookup) this.detailQueries.delete(key);
    });
    this.detailQueries.set(key, lookup);
    return lookup;
  }

  async _resolveAgentContext(ws, attachment, data) {
    const rawServerId = data.id ?? attachment.serverId;
    const serverId = typeof rawServerId === 'string' ? rawServerId.trim() : String(rawServerId || '').trim();
    if (!this._isValidServerId(serverId)) {
      this._closeWsWithError(ws, 'Invalid server ID', 400);
      return null;
    }

    if (attachment.authenticated && attachment.serverId && attachment.serverId !== serverId) {
      this._closeWsWithError(ws, 'Server ID changed', 403);
      return null;
    }

    const hasSecret = Object.prototype.hasOwnProperty.call(data, 'secret');
    if (!attachment.authenticated || hasSecret) {
      if (data.secret !== this.env.API_SECRET) {
        this._closeWsWithError(ws, 'Invalid secret', 401, { reason_code: 'auth_retry', retry_after_hint: 120 });
        return null;
      }
    }

    // 不永久信任附件：每次上报都走 120s 缓存复核，服务器删除后最多 120s 内自动断开。
    let serverDetail;
    const validUntil = Number(attachment.verifiedUntil) || 0;
    const canRestore = attachment.authenticated && attachment.historyPartitionId &&
      validUntil > Date.now() && !this.agentServerDetails.has(serverId);
    try {
      serverDetail = canRestore
        ? { id: serverId, history_partition_id: attachment.historyPartitionId }
        : await this._getAgentServerDetail(serverId);
    } catch (e) {
      // 查询异常不等于服务器被删除：已认证会话用附件续期，绝不因为 D1 抖动踢掉健康连接。
      // 未认证会话无法续期，用 503 + 1013 让 Agent 稍后重试。
      console.warn('[update-ws] Server detail lookup failed:', e?.message || e);
      if (attachment.authenticated && attachment.historyPartitionId) {
        serverDetail = { id: serverId, history_partition_id: attachment.historyPartitionId };
      } else {
        this._closeWsWithError(ws, 'Service unavailable', 503, { text: 'service_unavailable', reason_code: 'auth_retry', retry_after_hint: 1 + Math.floor(Math.random() * 60) }, WS_TRY_AGAIN_LATER, 'Service unavailable');
        return null;
      }
    }

    if (!serverDetail) {
      this.agentServerDetails.delete(serverId);
      const state = this.agentHistoryWrites.get(serverId);
      if (!state?.pendingHistoryAggregate && !state?.flushing) this.agentHistoryWrites.delete(serverId);
      this.latestReportUpdates.delete(serverId);
      this._closeWsWithError(ws, 'Server not found', 404, { text: 'server_not_found' });
      return null;
    }

    if (!serverDetail.history_partition_id) {
      await ensureServerOptimization(this.env.DB, serverId);
      serverDetail = await this._getAgentServerDetail(serverId, true);
      if (!serverDetail?.history_partition_id) {
        this._closeWsWithError(ws, 'Missing history_partition_id', 400);
        return null;
      }
    }

    const agentVersion = normalizeAgentVersion(
      data.agent_version ??
      data.metrics?.agent_version ??
      attachment.agentVersion
    );
    const agentConfig = this._getAgentConfigState(data, attachment);
    const reportedReportIntervalMs = this._normalizeAgentReportIntervalMs(firstDefined(
      data.report_interval,
      data.reportInterval
    ));
    const attachedReportIntervalMs = Number(attachment.reportIntervalMs);
    const reportIntervalMs = reportedReportIntervalMs ||
      (attachment.authenticated && Number.isFinite(attachedReportIntervalMs) && attachedReportIntervalMs > 0
        ? attachedReportIntervalMs
        : this._getReportIntervalMs(serverDetail));
    const reportedWssReportInterval = firstDefined(
      data.wss_report_interval,
      data.wssReportInterval
    );
    const reportedWssReportIntervalMs = reportedWssReportInterval === undefined
      ? null
      : normalizeWssReportInterval(reportedWssReportInterval) * 1000;
    const attachedWssReportIntervalMs = Number(attachment.wssReportIntervalMs);
    const wssReportIntervalMs = reportedWssReportIntervalMs ||
      (attachment.authenticated && Number.isFinite(attachedWssReportIntervalMs) && attachedWssReportIntervalMs > 0
        ? attachedWssReportIntervalMs
        : this._getWssReportIntervalMs(serverDetail));
    if (!attachment.authenticated) await this._loadDisconnectedHistory(serverId);
    const checkpoint = this.agentHistoryWrites.get(serverId);
    const expiresAt = (this.agentServerDetails.get(serverId)?.time || 0) + AGENT_SERVER_DETAIL_TTL_MS;
    const nextAttachment = {
      ...attachment, ...ws.deserializeAttachment?.(), v: 1, role: 'agent',
      lastD1WriteTs: Math.max(attachment.lastD1WriteTs || 0, checkpoint?.lastD1WriteTs || 0),
      configuredMode: normalizeConnectionMode(serverDetail.connection_mode ?? attachment.configuredMode) || 'auto',
      verifiedUntil: canRestore ? validUntil : expiresAt,
      intervalExpiresAt: canRestore ? attachment.intervalExpiresAt : expiresAt,
      onDisk: !!checkpoint?.onDisk,
      kind: AGENT_REPORT_KIND,
      authenticated: true,
      serverId,
      historyPartitionId: serverDetail.history_partition_id,
      agentVersion,
      reportIntervalMs,
      wssReportIntervalMs,
      configSchema: agentConfig.schema,
      configMd5: agentConfig.md5
    };
    ws.serializeAttachment(nextAttachment);
    this.sessions.trackAgent(ws, nextAttachment);

    return {
      attachment: nextAttachment,
      serverId,
      historyPartitionId: serverDetail.history_partition_id,
      regionCode: attachment.region || '',
      agentVersion,
      reportIntervalMs,
      wssReportIntervalMs,
      agentConfig
    };
  }

  async _loadAgentConfigDescriptor(serverId, forceRefresh = false, schemaVersion = AGENT_CONFIG_SCHEMA_VERSION) {
    const [serverDetail, settings] = await Promise.all([
      this._getAgentServerDetail(serverId, forceRefresh),
      loadSiteSettings(this.env.DB, { forceRefresh })
    ]);
    if (!serverDetail) return null;
    return describeAgentConfig(serverDetail, settings, schemaVersion);
  }

  _buildAgentConfigFrame(descriptor) {
    const configBody = descriptor.serialized + serializeCorrection(descriptor.correction);
    const hasCorrection = descriptor.correction !== null;
    const configPayload = {
      ...descriptor.config,
      config_md5: descriptor.md5
    };

    if (hasCorrection) {
      configPayload.rx_correction = descriptor.correction.rx_correction;
      configPayload.tx_correction = descriptor.correction.tx_correction;
    }

    return { configBody, configPayload, hasCorrection };
  }

  async _buildAgentConfigAck(context) {
    const schemaVersion = normalizeAgentConfigSchemaVersion(context?.agentConfig?.schema);
    if (!context || !context.agentConfig?.requested || !schemaVersion) {
      return null;
    }

    const clientMd5 = normalizeConfigMd5(context.agentConfig.md5);
    try {
      const descriptor = await this._loadAgentConfigDescriptor(context.serverId, false, schemaVersion);
      if (!descriptor) return null;

      const { configBody, configPayload, hasCorrection } = this._buildAgentConfigFrame(descriptor);
      const md5Changed = clientMd5 !== descriptor.md5;
      const ack = {
        config_schema: schemaVersion,
        config_md5: descriptor.md5,
        has_config: md5Changed || hasCorrection,
        // 自定义 UA 独立下发：不参与 md5；只有本次 ack 携带配置协商字段时才有该字段，
        // agent 收到后自行比对，值相同不写盘。
        ua: descriptor.ua
      };

      if (ack.has_config) {
        // `body` keeps compatibility with currently deployed Go agents; `config_body`
        // is the documented field, and `payload` carries the structured form.
        ack.body = configBody;
        ack.config_body = configBody;
        ack.payload = configPayload;
      }

      return ack;
    } catch (e) {
      console.warn('[update-ws] Failed to build agent configuration:', e?.message || e);
      return null;
    }
  }

  _pushAgentConfigFrame(serverId, descriptors, sockets = this._getAgentReportWebSockets()) {
    let delivered = 0;
    let matched = 0;

    const descriptorForSchema = (schema) => {
      const schemaVersion = normalizeAgentConfigSchemaVersion(schema);
      if (!schemaVersion) return null;
      if (descriptors instanceof Map) {
        return descriptors.get(schemaVersion) || null;
      }
      return schemaVersion === AGENT_CONFIG_SCHEMA_VERSION ? descriptors : null;
    };

    for (const ws of sockets) {
      const attachment = ws.deserializeAttachment() || {};
      if (
        attachment.kind !== AGENT_REPORT_KIND ||
        !attachment.authenticated ||
        attachment.serverId !== serverId
      ) {
        continue;
      }
      matched += 1;

      const descriptor = descriptorForSchema(attachment.configSchema);
      if (!descriptor) continue;

      const { configBody, configPayload, hasCorrection } = this._buildAgentConfigFrame(descriptor);
      const clientMd5 = normalizeConfigMd5(attachment.configMd5);
      if (clientMd5 === descriptor.md5 && !hasCorrection) {
        continue;
      }

      const nextAttachment = {
        ...attachment, intervalExpiresAt: Date.now() + AGENT_SERVER_DETAIL_TTL_MS,
        reportIntervalMs: this._getReportIntervalMs(descriptor.config)
      };
      if (Object.prototype.hasOwnProperty.call(descriptor.config, 'wss_report_interval')) {
        nextAttachment.wssReportIntervalMs = descriptor.config.wss_report_interval * 1000;
      } else {
        delete nextAttachment.wssReportIntervalMs;
      }
      if (typeof ws.serializeAttachment === 'function') {
        ws.serializeAttachment(nextAttachment);
      }

      this._sendWsJson(ws, {
        type: 'config',
        ts: Date.now(),
        config_schema: descriptor.config.schema_version,
        config_md5: descriptor.md5,
        body: configBody,
        config_body: configBody,
        payload: configPayload
      });
      delivered += 1;
    }

    return { matched, delivered };
  }

  _closeAgentReportWebSockets() {
    let matched = 0;
    let closed = 0;

    for (const ws of this._getAgentReportWebSockets()) {
      const attachment = ws.deserializeAttachment() || {};
      if (attachment.kind !== AGENT_REPORT_KIND) continue;
      matched += 1;

      try {
        this._closeWsForDisabledAgentSchedule(ws);
        closed += 1;
      } catch (_) {}
    }

    return { matched, closed };
  }

  _closeInactiveAgentReportWebSockets() {
    let matched = 0;
    let closed = 0;

    for (const ws of this._getAgentReportWebSockets()) {
      const attachment = ws.deserializeAttachment() || {};
      if (attachment.kind !== AGENT_REPORT_KIND) continue;
      matched += 1;

      try {
        this._closeWsForInactiveAgentSchedule(ws);
        closed += 1;
      } catch (_) {}
    }

    return { matched, closed };
  }

  async _scheduleAgentWssHourAlarm(settings) {
    const storage = this.state.storage;
    if (!storage?.setAlarm) return;
    let next = null;
    const now = Date.now();
    if (this.sessions.agents.size && getWssReportScheduleState(settings, now).active) {
      const hour = 3600000;
      const start = Math.floor(now / hour) * hour;
      for (let i = 1; i < 24; i++) {
        if (!getWssReportScheduleState(settings, start + hour * i).active) {
          next = start + hour * i;
          break;
        }
      }
    }
    try {
      const current = storage.getAlarm ? await storage.getAlarm() : this.scheduledAlarm;
      if ((current ?? null) === next) return;
      if (next) await storage.setAlarm(next);
      else await storage.deleteAlarm?.();
      this.scheduledAlarm = next;
    } catch {
      console.warn('[update-ws] schedule alarm unavailable');
    }
  }

  async alarm() {
    await this._ready();
    this.scheduledAlarm = null;
    const settings = await loadSiteSettings(this.env.DB, { forceRefresh: true });
    const scheduleState = getWssReportScheduleState(settings);
    if (!scheduleState.configured) {
      this._closeAgentReportWebSockets();
      return;
    }
    if (!scheduleState.active) {
      this._closeInactiveAgentReportWebSockets();
      return;
    }
    if (this._getAgentReportWebSockets().length > 0) {
      await this._scheduleAgentWssHourAlarm(settings);
    }
  }

  async _handleAgentConfigChanged(request) {
    this.knownServers = null;
    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return new Response(JSON.stringify({ error: 'invalid JSON' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (body?.agentReportModeChanged === true) {
      const settings = await loadSiteSettings(this.env.DB, { forceRefresh: true });
      const scheduleState = getWssReportScheduleState(settings);
      // Preferences can change while WSS is disabled without a live config push.
      clearServerDetailCache();
      this.agentServerDetails.clear();
      this.detailQueries.clear();
      await this._scheduleAgentWssHourAlarm(settings);
      const result = scheduleState.active
        ? { matched: 0, closed: 0 }
        : (scheduleState.configured
            ? this._closeInactiveAgentReportWebSockets()
            : this._closeAgentReportWebSockets());
      return new Response(JSON.stringify({
        ok: true,
        wssReportEnabled: scheduleState.active,
        ...result
      }), {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json'
        }
      });
    }

    if (Array.isArray(body?.serverIds)) {
      const ids = [...new Set(body.serverIds)];
      if (!ids.length || ids.some(id => typeof id !== 'string' || !this._isValidServerId(id))) {
        return Response.json({ error: 'invalid serverIds' }, { status: 400 });
      }
      clearServerDetailCache();
      for (const id of ids) {
        this.agentServerDetails.delete(id);
        this.detailQueries.delete(id);
      }
      const targets = new Set(ids);
      const active = new Map();
      for (const ws of this._getAgentReportWebSockets()) {
        const attachment = ws.deserializeAttachment();
        if (!attachment?.authenticated || !targets.has(attachment.serverId)) continue;
        const id = attachment.serverId;
        if (!active.has(id)) active.set(id, { sockets: [], versions: new Set() });
        active.get(id).sockets.push(ws);
        const version = normalizeAgentConfigSchemaVersion(attachment.configSchema);
        if (version) active.get(id).versions.add(version);
      }
      const connected = [...active.keys()];
      const results = [];
      if (!connected.length) return Response.json({ ok: true, results });
      const settings = await loadSiteSettings(this.env.DB, { forceRefresh: true });
      for (let i = 0; i < connected.length; i += 64) {
        const chunk = connected.slice(i, i + 64);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = await this.env.DB.prepare(`SELECT * FROM servers WHERE id IN (${placeholders})`).bind(...chunk).all();
        for (const row of rows.results) {
          this._cacheDetail(row.id, row);
          const { sockets, versions } = active.get(row.id);
          const descriptors = new Map();
          for (const version of versions) {
            descriptors.set(version, await describeAgentConfig(row, settings, version));
          }
          results.push({ serverId: row.id, ...this._pushAgentConfigFrame(row.id, descriptors, sockets) });
        }
      }
      return Response.json({ ok: true, results });
    }

    const serverId = String(body?.serverId || '').trim();
    if (!this._isValidServerId(serverId)) {
      return new Response(JSON.stringify({ error: 'invalid serverId' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    clearServerDetailCache();
    this.agentServerDetails.delete(serverId);

    const descriptor = await this._loadAgentConfigDescriptor(serverId, true, AGENT_CONFIG_SCHEMA_VERSION);
    if (!descriptor) {
      return new Response(JSON.stringify({ error: 'server not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const descriptors = new Map([[AGENT_CONFIG_SCHEMA_VERSION, descriptor]]);
    for (let schemaVersion = AGENT_CONFIG_LEGACY_SCHEMA_VERSION; schemaVersion < AGENT_CONFIG_SCHEMA_VERSION; schemaVersion++) {
      const legacyDescriptor = await this._loadAgentConfigDescriptor(serverId, false, schemaVersion);
      if (legacyDescriptor) descriptors.set(schemaVersion, legacyDescriptor);
    }

    const result = this._pushAgentConfigFrame(serverId, descriptors);
    return new Response(JSON.stringify({ ok: true, ...result }), {
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json'
      }
    });
  }

  async _ackTrafficCorrection(serverId, data) {
    const ackRx = normalizeCorrectionValue(data.rx_correction);
    const ackTx = normalizeCorrectionValue(data.tx_correction);
    if (ackRx === null || ackTx === null) {
      return { ok: false, error: 'Invalid correction' };
    }

    await this.env.DB.prepare(`
      UPDATE servers
      SET rx_correction = NULL, tx_correction = NULL
      WHERE id = ?
        AND (rx_correction IS NOT NULL OR tx_correction IS NOT NULL)
        AND ABS(COALESCE(rx_correction, 0) - ?) < 0.000001
        AND ABS(COALESCE(tx_correction, 0) - ?) < 0.000001
    `).bind(serverId, ackRx, ackTx).run();
    clearServerDetailCache();
    this.agentServerDetails.delete(serverId);
    return { ok: true };
  }

  async _handleAgentReportMessage(ws, rawMessage, attachment = {}) {
    // 帧尺寸守卫必须在 decode/JSON.parse 之前：超大帧先复制再解析会白烧 DO 的 CPU 配额。
    const rawSize = typeof rawMessage === 'string'
      ? rawMessage.length
      : (rawMessage?.byteLength ?? rawMessage?.buffer?.byteLength ?? 0);
    if (rawSize > UPDATE_MAX_REQUEST_BYTES) {
      // 当前 Agent 单帧约 60KB，此路径只对异常客户端生效。
      this._closeWsWithError(ws, 'Payload too large', 413, { text: 'payload_too_large' }, WS_MESSAGE_TOO_BIG, 'Payload too large');
      return;
    }

    let msg = null;
    try {
      msg = JSON.parse(this._decodeWsMessage(rawMessage) || '{}');
    } catch (_) {
      this._closeWsWithError(ws, 'Invalid JSON', 400);
      return;
    }

    if (!attachment.authenticated && (msg?.type === 'ping' || msg?.type === 'pong')) {
      this._closeWsWithError(ws, 'Authentication required', 401);
      return;
    }
    if (msg?.type === 'pong') return;
    if (msg?.type === 'ping') return this._sendWsJson(ws, { type: 'pong' });

    const scheduleCheckAfter = Number(attachment.wssScheduleCheckAfter);
    if (Number.isFinite(scheduleCheckAfter) && Date.now() >= scheduleCheckAfter) {
      const settings = await loadSiteSettings(this.env.DB);
      const scheduleState = getWssReportScheduleState(settings);
      if (!scheduleState.configured) {
        this._closeWsForDisabledAgentSchedule(ws);
        return;
      }
      if (!scheduleState.active) {
        this._closeWsForInactiveAgentSchedule(ws);
        return;
      }
      const nextHour = new Date();
      nextHour.setUTCMinutes(60, 0, 0);
      attachment = { ...attachment, wssScheduleCheckAfter: nextHour.getTime() };
      ws.serializeAttachment(attachment);
    }

    const data = this._normalizeAgentReportData(msg);
    if (!data) {
      this._closeWsWithError(ws, 'Invalid report payload', 400);
      return;
    }

    const context = await this._resolveAgentContext(ws, attachment, data);
    if (!context) return;

    if (this._isCorrectionAck(data)) {
      const result = await this._ackTrafficCorrection(context.serverId, data);
      if (!result.ok) {
        this._closeWsWithError(ws, result.error, 400);
        return;
      }
      this._sendWsJson(ws, {
        type: 'ack',
        ts: Date.now(),
        correction: true
      });
      return;
    }

    const samples = normalizeMetricSamples(data);
    if (samples.length === 0) {
      this._closeWsWithError(ws, 'Missing metrics', 400);
      return;
    }

    const latestSample = samples[samples.length - 1];
    const latestMetrics = getReportMetrics(data, latestSample);
    const historyAggregate = collectHistoryMetricAggregates(samples);
    const broadcastSamples = toBroadcastSamples(
      context.serverId,
      samples,
      context.regionCode,
      context.agentVersion,
      latestMetrics
    );
    const reportTs = Date.now();
    const normalizedUpdates = [{
      serverId: context.serverId,
      samples: broadcastSamples
    }];
    await this._ensureResourceAlertSnapshotLoaded();
    const realtimeState = this._getAgentRealtimeState(reportTs, context.serverId);
    const observation = this.protocols.record(context.serverId, 'wss', null, reportTs);
    if (realtimeState.realtimeActive) {
      await this._ingestRealtimeUpdates(normalizedUpdates, reportTs, { batchFrontend: true });
    } else {
      this._cacheLatestReportUpdates(normalizedUpdates, reportTs);
    }

    const persisted = await this._persistAgentHistoryIfDue(ws, context.attachment, {
      serverId: context.serverId,
      historyPartitionId: context.historyPartitionId,
      metrics: latestMetrics,
      historyAggregate,
      regionCode: context.regionCode,
      timestamp: latestSample.ts,
      agentVersion: context.agentVersion,
      reportIntervalMs: context.reportIntervalMs
    });

    const [configAck] = await Promise.all([
      this._buildAgentConfigAck(context),
      observation,
      (!realtimeState.frontendActive || persisted.persisted) && this._saveReplay([context.serverId])
    ]);
    const nextWssReportAfterMs = this._getAgentNextWssReportAfterMs(
      context.wssReportIntervalMs,
      context.reportIntervalMs,
      this.sessions.hasDemand(context.serverId)
    );
    this._sendWsJson(ws, {
      type: 'ack',
      ts: Date.now(),
      persisted: persisted.persisted,
      nextD1WriteAfterMs: persisted.nextD1WriteAfterMs,
      nextWssReportAfterMs,
      ...(configAck || {})
    });
  }

  async _handleAgentReportWebSocket(request, url) {
    if (!this._isWebSocketUpgrade(request)) {
      return new Response('Expected WebSocket upgrade request', { status: 426 });
    }

    const origin = request.headers.get('Origin');
    const allowedOrigins = parseAllowedOrigins(this.env.CORS_ALLOWED_ORIGINS);
    const realOrigin = request.headers.get('X-Real-Origin') || `${url.protocol}//${url.host}`;
    if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes(origin) && origin !== realOrigin) {
      return new Response('Forbidden', { status: 403 });
    }

    if (this.sessions.unauthenticated.size >= 16) return new Response(null, { status: 429 });
    const settings = await loadSiteSettings(this.env.DB);
    if (this.sessions.unauthenticated.size >= 16) return new Response(null, { status: 429 });
    const scheduleState = getWssReportScheduleState(settings);
    if (!scheduleState.active) {
      return wssUnavailableResponse(scheduleState);
    }

    // @ts-ignore - Cloudflare Workers runtime provides WebSocketPair
    const nextHour = new Date();
    nextHour.setUTCMinutes(60, 0, 0);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server, ['agent']);
    const initial = {
      v: 1, role: 'agent',
      kind: AGENT_REPORT_KIND,
      authenticated: false,
      authDeadline: Date.now() + 10_000,
      serverId: '',
      historyPartitionId: 0,
      region: (request.headers.get('cf-ipcountry') || '').slice(0, 3),
      agentVersion: normalizeAgentVersion(request.headers.get('X-Agent-Version')),
      // 握手请求头里的来源 IP 随连接保存：后续帧上报无法再拿到握手头，
      // 探针公网 IP 为空时用它按地址族补位。
      clientIp: resolveClientIpFromRequest(request),
      reportIntervalMs: AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS,
      wssReportIntervalMs: DEFAULT_WSS_REPORT_INTERVAL * 1000,
      wssScheduleCheckAfter: nextHour.getTime(),
      lastD1WriteTs: 0,
      configSchema: normalizeConfigSchema(firstDefined(
        url.searchParams.get('config_schema'),
        url.searchParams.get('agent_config_schema'),
        request.headers.get(AGENT_CONFIG_SCHEMA_HEADER)
      )),
      configMd5: normalizeConfigMd5(firstDefined(
        url.searchParams.get('config_md5'),
        url.searchParams.get('agent_config_md5'),
        request.headers.get(AGENT_CONFIG_MD5_HEADER)
      ))
    };
    server.serializeAttachment(initial);
    this.sessions.trackAgent(server, initial);
    this._sendWsJson(server, {
      type: 'hello',
      ts: Date.now(),
      protocol: 'update'
    });
    await this._scheduleAgentWssHourAlarm(settings);

    const responseHeaders = new Headers();
    if (origin && allowedOrigins.length > 0) {
      responseHeaders.set('Access-Control-Allow-Origin', origin);
      responseHeaders.set('Access-Control-Allow-Credentials', 'true');
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: responseHeaders
    });
  }

  async _loadSubscriptionIds() {
    if (this.knownServers?.expires > Date.now()) return;
    this.loadingServers ??= (async () => {
      const { results } = await this.env.DB.prepare('SELECT id, is_hidden FROM servers').all();
      this.knownServers = {
        ids: new Map(results.map(row => [String(row.id), Number(row.is_hidden) !== 1])),
        expires: Date.now() + 120_000
      };
    })().finally(() => { this.loadingServers = null; });
    await this.loadingServers;
  }

  // Visibility follows dashboard read access. Only a session's separate
  // admin view may receive real IPs in the broadcast serializer.
  _knownServer(id, authenticated) {
    if (this.knownServers) return this.knownServers.ids.has(id) &&
      (authenticated || this.knownServers.ids.get(id));
    return this.sessions.byServer.has(id) || this.latestReportUpdates.has(id);
  }

  async fetch(request) {
    await this._ready();
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'GET' && (path === '/update' || path.endsWith('/update'))) {
      return this._handleAgentReportWebSocket(request, url);
    }

    if (method === 'POST' && path === '/shield') {
      return Response.json(await this.shield.command(await request.json()));
    }

    if (method === 'POST' && path === '/agent-config-changed') {
      return this._handleAgentConfigChanged(request);
    }

    // ── 1) WebSocket 接入 ──────────────────────────────
    if (path === '/ws' || path.endsWith('/ws')) {
      const upgradeHeader = request.headers.get('Upgrade');
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade request', { status: 426 });
      }

      const origin = request.headers.get('Origin');
      const allowedOrigins = parseAllowedOrigins(this.env.CORS_ALLOWED_ORIGINS);

      // Worker 转发时通过 X-Real-Origin 传递真实 origin，替代 DO 内部的 http://internal
      const realOrigin = request.headers.get('X-Real-Origin') || `${url.protocol}//${url.host}`;
      if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes(origin) && origin !== realOrigin) {
        return new Response('Forbidden', { status: 403 });
      }

      const raw = url.searchParams.get('subscribe') || 'all';
      const scope = raw.trim().toLowerCase() === 'all' ? 'all' : raw.trim();
      if (!this._isValidScope(scope)) {
        return new Response('Invalid subscription scope', { status: 400 });
      }

      const ip = (request.headers.get('X-CFSM-Client-IP') || request.headers.get('CF-Connecting-IP') || 'unknown').slice(0, 64);
      const view = request.headers.get('X-CFSM-View') === 'admin' ? 'admin' : 'public';
      const authenticated = view === 'admin' || request.headers.get('X-CFSM-Authenticated') === '1';
      await this.shield.ready(JSON.parse(request.headers.get('X-CFSM-Shield-Config') || 'null'));
      const alreadyPaused = !authenticated && this.shield.checkGuest(true);
      if (alreadyPaused) return pausedResponse(alreadyPaused);
      if (!this.sessions.canAcceptFrontend(ip, authenticated)) return new Response(null, { status: 429 });
      await this._loadSubscriptionIds();
      if (scope !== 'all' && !this._knownServer(scope, authenticated)) return new Response(null, { status: 404 });
      // Recheck after the await so simultaneous upgrades cannot overrun the cap.
      if (!this.sessions.canAcceptFrontend(ip, authenticated)) return new Response(null, { status: 429 });
      const paused = !authenticated && this.shield.checkGuest();
      if (paused) {
        const shield = await paused;
        if (shield) return pausedResponse(shield);
      }
      const minutes = Number(request.headers.get('X-CFSM-Timeout'));
      const expiresAt = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
      // @ts-ignore - Cloudflare Workers 运行时提供 WebSocketPair
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      // 使用 DO WebSocket Hibernation API 接管连接
      this.state.acceptWebSocket(server, ['frontend']);
      const initial = {
        role: 'frontend', v: 1, scope, serverIds: [],
        view, ip, expiresAt, authenticated,
        // An idle viewer must never raise realtime demand for the whole fleet.
        visible: scope !== 'all'
      };
      server.serializeAttachment(initial);
      const changed = this.sessions.replace(server, initial);
      if (expiresAt) this.sessions.armDeadline(server, expiresAt);
      if (changed.length) {
        const hints = this._applyDemandChanges(changed);
        if (this.state.waitUntil) this.state.waitUntil(hints);
        else await hints;
      }

      // 立即发送 hello 让客户端确认连接成功
      try {
        server.send(JSON.stringify({
          type: 'hello',
          ts: Date.now(),
          subscribed: scope
        }));
      } catch (_) {
      }

      const responseHeaders = new Headers();
      responseHeaders.set('X-CFSM-Shield-State', JSON.stringify(this.shield.state));
      if (request.headers.get('Sec-WebSocket-Protocol') === 'cfsm-v1') responseHeaders.set('Sec-WebSocket-Protocol', 'cfsm-v1');
      if (origin && allowedOrigins.length > 0) {
        responseHeaders.set('Access-Control-Allow-Origin', origin);
        responseHeaders.set('Access-Control-Allow-Credentials', 'true');
      } else if (allowedOrigins.length === 0) {
        responseHeaders.set('Access-Control-Allow-Origin', '*');
      }

      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: responseHeaders
      });
    }

    // ── 2) 广播入口：/update 成功后由 Worker 内部转发 ──
    //     path: /push/<serverId>   body: { metrics } JSON
    if (method === 'POST' && (path.startsWith('/push/') || path.includes('/push/'))) {
      const parts = path.split('/push/');
      const serverId = decodeURIComponent((parts[1] || '').split('/')[0] || '');
      if (!serverId) {
        return new Response(JSON.stringify({ error: 'missing serverId' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      let payload = null;
      try {
        payload = await request.json();
      } catch (_) {
        return new Response(JSON.stringify({ error: 'invalid JSON' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const reportTs = Date.now();
      await this._ensureResourceAlertSnapshotLoaded();
      const subscribers = this._getFrontendSubscriberCount();
      const samples = [{ ts: payload?.sample_timestamp || payload?.timestamp || payload?.last_updated || reportTs, data: payload }];
      await this._ingestRealtimeUpdates([{ serverId, samples }], reportTs);
      await this._saveReplay([serverId]);
      if (!subscribers) return Response.json({ ok: true, skipped: true, subscribers });
      return new Response(JSON.stringify({ ok: true, subscribers }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // ── 2b) 批量推送入口 ──────────────────────────────
    //     body: { updates: [{ serverId, payload }, ...] }
    if (method === 'POST' && path === '/batch-push') {
      let body = null;
      try {
        body = await request.json();
      } catch (_) {
        return new Response(JSON.stringify({ error: 'invalid JSON' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const updates = body && body.updates;
      if (!Array.isArray(updates) || updates.length === 0) {
        return new Response(JSON.stringify({ error: 'missing or empty updates array' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const normalizedUpdates = this._normalizeBatchUpdates(updates);
      if (normalizedUpdates.length === 0) {
        return new Response(JSON.stringify({ error: 'missing valid updates' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      await this._ensureResourceAlertSnapshotLoaded();
      const reportTs = Date.now();
      this.batchStats.requests++;
      this.batchStats.hosts += normalizedUpdates.length;
      const reasons = new Map(updates.filter(Boolean).map(item => [String(item.serverId), item.reason]));
      const observations = Promise.all(normalizedUpdates.map(({ serverId }) =>
        this.protocols.record(serverId, 'http', reasons.get(serverId), reportTs)));
      const subscribers = this._getFrontendSubscriberCount();
      const replayOnly = !subscribers && !this._shouldCacheResourceAlertSamples(reportTs);
      if (replayOnly) {
        this.batchStats.replayOnly++;
        this._cacheLatestReportUpdates(normalizedUpdates, reportTs);
      } else {
        await this._ingestRealtimeUpdates(normalizedUpdates, reportTs);
      }
      await Promise.all([observations, this._saveReplay(normalizedUpdates.map(item => item.serverId))]);
      if (replayOnly && body.latestReportOnly) {
        return Response.json({ ok: true, count: normalizedUpdates.length, subscribers, latestReportOnly: true });
      }

      return new Response(JSON.stringify({ ok: true, count: normalizedUpdates.length, subscribers }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Worker 内部读取每台服务器最近一次上报的完整样本包。
    if (method === 'POST' && path === '/latest-report-updates') {
      let body = null;
      try {
        body = await request.json();
      } catch (_) {
        return new Response(JSON.stringify({ error: 'invalid JSON' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const normalizedServerIds = this._normalizeServerIds(body?.serverIds);
      if (!normalizedServerIds.ok) {
        return new Response(JSON.stringify({ error: 'invalid serverIds' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      await this._restoreReplay(normalizedServerIds.ids);
      const updates = this._getLatestReportUpdates(normalizedServerIds.ids);
      await this.shield.ready(body.cfg);
      const payload = { updates, ...this.shield.state };

      return new Response(JSON.stringify(payload), {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json'
        }
      });
    }

    if (method === 'POST' && path === '/evaluate-resource-alerts') {
      let body = null;
      try {
        body = await request.json();
      } catch (_) {
        return new Response(JSON.stringify({ error: 'invalid JSON' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const normalizedRules = this._normalizeResourceAlertEvaluationRules(body?.rules);
      if (!normalizedRules.ok) {
        return new Response(JSON.stringify({ error: 'invalid rules' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      this._activateResourceAlertCache();
      await this._ensureResourceAlertSnapshotLoaded();
      const result = await this._evaluateResourceAlertRules(normalizedRules.rules, {
        resultFormat: body?.resultFormat
      });

      return new Response(JSON.stringify(result), {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json'
        }
      });
    }

    // ── 3) 健康检查 ────────────────────────────────────
    if (method === 'GET' && (path === '/health' || path.endsWith('/health'))) {
      return Response.json({ ...this.sessions.health(), httpBatchesSinceWake: this.batchStats });
    }

    // Internal authenticated admin list enrichment. Public health is counts only.
    if (method === 'POST' && path === '/agent-protocols') {
      const ids = this._normalizeServerIds((await request.json()).serverIds);
      if (!ids.ok) return new Response('invalid ids', { status: 400 });
      const entries = await Promise.all(ids.ids.map(async id => [id, await this.protocols.read(id)]));
      return Response.json(Object.fromEntries(entries));
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws, message) {
    // Keep first authentication, subscribe replacements and close ordered on
    // one socket. Other hosts and independent D1 work remain concurrent.
    const previous = this.frames.get(ws);
    const frame = previous
      ? previous.then(() => this._dispatchMessage(ws, message))
      : this._dispatchMessage(ws, message);
    this.frames.set(ws, frame);
    try {
      await frame;
    } finally {
      if (this.frames.get(ws) === frame) this.frames.delete(ws);
    }
  }

  async _dispatchMessage(ws, message) {
    await this._ready();
    const attachment = ws.deserializeAttachment() || {};
    if (this.closed.has(ws) || ws.readyState >= 2) return;
    if (isAgent(attachment) && !attachment.authenticated) {
      if (Date.now() >= attachment.authDeadline) return ws.close(4001, 'auth timeout');
      if (message === 'ping') return ws.close(4001, 'authentication required');
    } else {
      if (attachment.expiresAt && Date.now() >= attachment.expiresAt) return ws.close(4002, 'session timeout');
      if (message === 'ping') return ws.send('pong');
      if (message === '{"type":"ping"}') return this._sendWsJson(ws, { type: 'pong' });
    }
    if (isAgent(attachment)) {
      try {
        await this._handleAgentReportMessage(ws, message, attachment);
      } catch (error) {
        console.warn('[update-ws] Agent hibernation message failed:', error?.message || error);
        this._closeWsWithError(ws, 'Internal error', 500);
      }
      return;
    }
    // 保留处理扩展消息的入口
    try {
      if (typeof message !== 'string' || message.length > 40_000) return this._closeInvalidSubscription(ws);
      if (attachment.lastSubscribe !== undefined && Date.now() - attachment.lastSubscribe < 1000) return;
      const msg = JSON.parse(message || '{}');
      if (msg && (msg.type === 'subscribe' || msg.type === 'unsubscribe')) {
        const current = attachment;
        const rawScope = this._getSubscribeScope(msg, current);
        if (rawScope === null) {
          this._closeInvalidSubscription(ws);
          return;
        }

        const scope = rawScope.trim().toLowerCase() === 'all' ? 'all' : rawScope.trim();
        if (!this._isValidScope(scope)) {
          this._closeInvalidSubscription(ws);
          return;
        }

        const ids = msg.ids === undefined ? msg.serverIds : msg.ids;
        const normalizedServerIds = this._normalizeServerIds(ids);
        if (!normalizedServerIds.ok) {
          this._closeInvalidSubscription(ws);
          return;
        }

        if (current.ip) await this._loadSubscriptionIds();
        if (this.closed.has(ws)) return;
        const value = storeSubscription(ws, current, scope, normalizedServerIds.ids,
          id => this._knownServer(id, current.authenticated ?? (current.view === 'admin')), msg.type !== 'unsubscribe' && msg.visible !== false);
        if (!value) return;
        const changed = this.sessions.replace(ws, value);
        this._sendWsJson(ws, { type: 'subscribed', ts: Date.now(), subscribed: value.scope, count: value.serverIds.length });
        await this._applyDemandChanges(changed);
      }
    } catch {
      this._closeInvalidSubscription(ws);
    }
  }

  async _applyDemandChanges(changed) {
    if (!this.sessions.tables) this._flushFrontendBroadcastBatch();
    if (!changed.length) return;
    // Persist replay only on agent ingestion, never on viewer activity.
    await this._hintAgentRealtimeIntervals(null, changed);
  }

  async webSocketClose(ws, code, reason) {
    if (this.closed.has(ws)) return;
    this.closed.add(ws);
    if (code && code !== 1006) {
      try {
        if (code === 1000 || (code >= 3000 && code < 5000)) ws.close(code, reason);
        else ws.close();
      } catch { /* Already closed locally. */ }
    }
    await this.frames.get(ws)?.catch(() => {});
    await this._ready(ws);
    const a = ws.deserializeAttachment() || {};
    if (isAgent(a)) {
      this.sessions.forgetAgent(ws, a.serverId);
      if (a.authenticated) {
        await this._ensureResourceAlertSnapshotLoaded();
        await this._releaseHistory(a.serverId);
        if (this.resourceAlertSnapshotDirty) await this._persistResourceAlertSnapshotIfNeeded(Date.now(), true);
      }
      if (!this.sessions.agents.size) await this._scheduleAgentWssHourAlarm({});
    } else {
      const changed = this.sessions.replace(ws, null);
      await this._applyDemandChanges(changed);
    }
  }

  async webSocketError(ws, error) {
    try { ws.close(1011, 'socket error'); } catch {}
    await this.webSocketClose(ws);
  }
}

export default MetricsBroadcaster;
