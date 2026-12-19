import { isolateShield, pausedResponse, shieldConfig } from '../services/surgeShield.js';
import { isTurnstileVerified } from '../utils/turnstileTicket.js';
import { readBoundedJson } from '../utils/requestBody.js';
import { constantTimeSecretMatch } from '../services/harnessStorage.js';
import { createBroadcastQueue } from '../utils/broadcastQueue.js';
import { saveMetricsHistory } from '../database/schema.js';
import { getServerDetail, clearServerDetailCache, patchServerDetailCache } from '../utils/cache.js';
import { onMetricsPersisted } from '../services/metricsPersisted.js';
import { applyRequestIpFallback } from '../utils/metrics.js';
import { normalizeAgentVersion, normalizeCorrectionValue, normalizeMetricSamples, getReportMetrics, getHistoryMetrics, toBroadcastSamples } from '../utils/metricsIngestion.js';
export * from '../utils/metricsIngestion.js';
import { createErrorResponse, createUnauthorizedResponse, createBadRequestResponse } from '../utils/errors.js';
import { ensureServerOptimization } from '../database/indexOptimization.js';
import { getWssReportScheduleState, loadSiteSettings } from '../utils/settings.js';
import { cacheLatestReportUpdate } from '../utils/latestReportCache.js';
import {
  hasRecentFrontendRealtimeActivity,
  markFrontendRealtimeActive
} from '../utils/realtimeBroadcastGate.js';
import { checkWebSocketAuth, hasAppPasswordAccess } from '../middleware/auth.js';
import {
  AGENT_CONFIG_MD5_HEADER,
  AGENT_CONFIG_SCHEMA_HEADER,
  AGENT_UA_HEADER,
  describeAgentConfig,
  agentProtocolState,
  wssUnavailableResponse,
  wssFallback,
  normalizeAgentConfigSchemaVersion,
  serializeCorrection
} from '../utils/agentConfig.js';
import { scheduleAgentConfigChanged } from '../utils/agentConfigNotify.js';
import {
  AUTO_DISCOVERY_MODE_REUSED,
  AUTO_DISCOVERY_STATUS_HEADER,
  AUTO_DISCOVERY_SERVER_ID_HEADER,
  discoverServer,
  isAutoDiscoveryEnabled
} from '../utils/autoDiscovery.js';
import {
  UPDATE_MAX_REQUEST_BYTES,
  UPDATE_REALTIME_BATCH_WINDOW_MS
} from '../utils/config.js';

const AGENT_WSS_MODE_HEADER = 'X-Agent-Wss-Mode';
const AGENT_WSS_REASON_HEADER = 'X-Agent-Wss-Reason';

function logUpdateBadRequest(reason, details = {}) {
  console.warn('[Update] 400 Bad Request:', reason, details);
}

function createPayloadTooLargeResponse() {
  return new Response(JSON.stringify({
    error: 'Payload too large',
    code: 413,
    text: 'payload_too_large'
  }), {
    status: 413,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-CFSM-Agent-Status': 'payload_too_large',
      // 与 Agent 的 wssProtocolRetryDelay（120s）保持一致；当前 Agent 尚未读取该头，仅作后续兼容。
      'Retry-After': '120'
    }
  });
}

// 保持 404 兼容旧版 Agent：Agent 的 isAuthConfigHTTPStatus 只认 401/403/404，
// 改 410 会让 WSS 失去 120s 协议退避。
function createServerNotFoundResponse() {
  return new Response(JSON.stringify({
    error: 'Server not found',
    code: 404,
    text: 'server_not_found'
  }), {
    status: 404,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-CFSM-Agent-Status': 'server_not_found',
      // 服务器已删除：让 Agent 退避更久（300s），减少僵尸 Agent 的无效请求。
      'Retry-After': '300'
    }
  });
}

// No isolate has authoritative subscription state. Always send the replay
// batch, and let the receiving DO recheck demand and alert activity at delivery.
async function getRealtimeBatchIntent(env) {
  if (!env.METRICS_BROADCASTER) return null;
  return { latestReportOnly: true };
}

const broadcastQueue = createBroadcastQueue({
  delay: () => UPDATE_REALTIME_BATCH_WINDOW_MS,
  realtime: hasRecentFrontendRealtimeActivity,
  intent: getRealtimeBatchIntent
});

// 自动建号的结果通过响应头回传，因此需要包一层统一补头，
// 避免在 handleUpdateCore 的多个 return 分支里重复处理。
export async function handleUpdate(request, env, ctx) {
  const discovery = { mode: '', code: '', id: '' };
  // authState 只在 secret 校验通过后置 ok，ua 复用核心流程里已加载的 settings，不额外查库。
  const authState = { ok: false, ua: '' };
  const response = await handleUpdateCore(request, env, ctx, discovery, authState);

  // 自定义 UA 只下发给已认证且本次请求成功的 agent，401/400/404 一律不带，避免暴露。
  const attachUa = authState.ok && authState.ua && response.ok;
  if (!discovery.mode && !attachUa) return response;

  const headers = new Headers(response.headers);
  if (attachUa) {
    headers.set(AGENT_UA_HEADER, authState.ua);
    headers.set('Cache-Control', 'no-store');
  }
  if (discovery.mode) {
    headers.set(
      AUTO_DISCOVERY_STATUS_HEADER,
      discovery.code ? `${discovery.mode}:${discovery.code}` : discovery.mode
    );
    if (discovery.id) {
      headers.set(AUTO_DISCOVERY_SERVER_ID_HEADER, discovery.id);
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function handleUpdateCore(request, env, ctx, discovery, authState = null) {
  try {
    const data = await readBoundedJson(request, UPDATE_MAX_REQUEST_BYTES);
    if (!data || typeof data !== 'object') return createBadRequestResponse('Invalid payload');
    const { id: requestedId, secret } = data;

    if (typeof secret !== 'string' || !await constantTimeSecretMatch(secret, env.API_SECRET)) {
      return createUnauthorizedResponse('Invalid secret');
    }
    if (authState) authState.ok = true;

    let regionCode = request.cf?.country || request.headers?.get('cf-ipcountry') || '';
    const agentVersion = normalizeAgentVersion(request.headers.get('X-Agent-Version'));

    const normalizedRequestId = typeof requestedId === 'string' ? requestedId.trim() : '';
    let serverDetail = normalizedRequestId
      ? await getServerDetail(env.DB, normalizedRequestId, true)
      : null;

    // 仅在 id 为空时尝试自动建号：已有 id 但查不到仍走 404，避免删除后被自动复活。
    if (!serverDetail && !normalizedRequestId) {
      // 建号前先做与服务器无关的载荷校验：否则会先 INSERT 出一行空壳，
      // 随后返回 400，库里留下一条永远不会被写入数据的服务器。
      if (normalizeMetricSamples(data).length === 0) {
        logUpdateBadRequest('Missing metrics', {
          id: '',
          has_metrics: !!data.metrics,
          has_samples: Array.isArray(data.samples),
          has_batch: Array.isArray(data.batch)
        });
        return createBadRequestResponse('Missing metrics');
      }
      if (
        (Object.prototype.hasOwnProperty.call(data, 'rx_correction') ||
          Object.prototype.hasOwnProperty.call(data, 'tx_correction')) &&
        (normalizeCorrectionValue(data.rx_correction) === null ||
          normalizeCorrectionValue(data.tx_correction) === null)
      ) {
        return createBadRequestResponse('Invalid correction');
      }
      const settings = await loadSiteSettings(env.DB);
      if (authState) authState.ua = settings.ua;
      if (isAutoDiscoveryEnabled(settings)) {
        const result = await discoverServer(env, {
          name: data.name,
          metrics: data.metrics,
          request
        });

        discovery.mode = result.mode;
        discovery.code = result.code;

        // 同名服务器已存在时拒绝本次写入：不建号、不落库、不回传已有 id。
        // 无 name 时名称取 CF-Connecting-IP，NAT/同出口下极易撞名，复用会把两台机器的数据混在一起。
        if (result.mode === AUTO_DISCOVERY_MODE_REUSED) {
          return createServerNotFoundResponse();
        }

        if (result.id) {
          // 建号已经成功，id 必须先记下来：即使随后读详情失败，也要通过响应头回传，
          // 否则 Agent 下次上报仍是空 id，只会撞到同名服务器（reused）然后退出。
          discovery.id = result.id;
          clearServerDetailCache();
          try {
            serverDetail = await getServerDetail(env.DB, result.id, true);
          } catch (e) {
            console.warn('[AutoDiscovery] reload failed after create', {
              id: result.id,
              error: e?.message || e
            });
            serverDetail = null;
          }
        }
      }
    }

    if (!serverDetail) {
      return createServerNotFoundResponse();
    }

    const id = serverDetail.id;

    if (
      Object.prototype.hasOwnProperty.call(data, 'rx_correction') ||
      Object.prototype.hasOwnProperty.call(data, 'tx_correction')
    ) {
      const ackRx = normalizeCorrectionValue(data.rx_correction);
      const ackTx = normalizeCorrectionValue(data.tx_correction);
      if (ackRx === null || ackTx === null) {
        return createBadRequestResponse('Invalid correction');
      }

      await env.DB.prepare(`
        UPDATE servers
        SET rx_correction = NULL, tx_correction = NULL
        WHERE id = ?
          AND (rx_correction IS NOT NULL OR tx_correction IS NOT NULL)
          AND ABS(COALESCE(rx_correction, 0) - ?) < 0.000001
          AND ABS(COALESCE(tx_correction, 0) - ?) < 0.000001
      `).bind(id, ackRx, ackTx).run();
      clearServerDetailCache();
      scheduleAgentConfigChanged(env, ctx, id);

      return new Response('OK', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    // 从缓存中获取历史记录分区 ID
    const historyPartitionId = serverDetail.history_partition_id;
    if(!historyPartitionId) {
      await ensureServerOptimization(env.DB, id);
      logUpdateBadRequest('Missing history_partition_id', {
        id,
        history_partition_id: serverDetail.history_partition_id
      });
      return createBadRequestResponse('Missing history_partition_id');
    }

    const samples = normalizeMetricSamples(data);
    if (samples.length === 0) {
      logUpdateBadRequest('Missing metrics', {
        id,
        has_metrics: !!data.metrics,
        has_samples: Array.isArray(data.samples),
        has_batch: Array.isArray(data.batch)
      });
      return createBadRequestResponse('Missing metrics');
    }

    // 获取最后一条插入（如果是批量数据，取最后一个样本）
    const latestSample = samples[samples.length - 1];
    const latestMetrics = getReportMetrics(data, latestSample);
    // 探针没探到公网 IP（ip_v4/ip_v6 均为空或 "0"）时，用本次连接的来源 IP 补位，
    // 按地址族写入对应字段；只作用于落库的指标，广播 payload 本就不含 ip 字段。
    const historyMetrics = applyRequestIpFallback(getHistoryMetrics(data, samples, latestSample), request);
    const write = await saveMetricsHistory(
      env.DB,
      id,
      historyPartitionId,
      historyMetrics,
      regionCode,
      latestSample.ts,
      agentVersion
    );

    if (!write.ok) {
      const status = write.status === 'retryable_error' ? 503 : 500;
      return Response.json({ error: 'History write failed', code: status, text: write.status }, { status });
    }

    const clientConfigSchema = normalizeAgentConfigSchemaVersion(request.headers.get(AGENT_CONFIG_SCHEMA_HEADER));
    let schedule;
    let settings;
    try {
      if (clientConfigSchema) settings = await loadSiteSettings(env.DB);
      if (settings) schedule = getWssReportScheduleState(settings);
    } catch {
      console.warn('[Update] protocol settings unavailable');
    }
    const fallback = schedule && !schedule.active ? wssFallback(schedule) : null;
    const retry = request.headers.get('X-Agent-Fallback-Reason') === 'auth_retry';
    const reason = !clientConfigSchema || clientConfigSchema < 4
      ? 'client_legacy_schema'
      : fallback?.reason_code || (retry ? 'auth_retry' : undefined);
    const broadcastSamples = toBroadcastSamples(id, samples, regionCode, agentVersion, latestMetrics);
    cacheLatestReportUpdate(id, broadcastSamples, Date.now());
    // 加入批量队列，由后台定时任务统一推送到 DO
    if (env.METRICS_BROADCASTER) ctx.waitUntil(broadcastQueue.enqueue(env, id, broadcastSamples, reason));
    if (write.status === 'inserted') {
      ctx.waitUntil(onMetricsPersisted(env, serverDetail, historyMetrics,
        (serverId, value) => patchServerDetailCache(serverId, { traffic_alert_state: value })));
    }

    if (!clientConfigSchema) {
      return new Response('OK', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    try {
      settings ??= await loadSiteSettings(env.DB);
      schedule ??= getWssReportScheduleState(settings);
      if (authState) authState.ua = settings.ua;
      const status = agentProtocolState(serverDetail, schedule, { http: Date.now(), legacy: clientConfigSchema < 4 });
      const wssStateHeaders = {
        [AGENT_WSS_MODE_HEADER]: schedule.mode,
        [AGENT_WSS_REASON_HEADER]: schedule.reason,
        'X-Agent-Configured-Mode': status.configured_mode,
        'X-Agent-Effective-Mode': status.effective_mode,
        'X-Agent-Observed-Protocol': 'http',
        ...(reason && { 'X-Agent-Fallback-Reason': reason }),
        ...(fallback && { 'X-Agent-Retry-After-Hint': String(fallback.retry_after_hint) })
      };
      const descriptor = await describeAgentConfig(serverDetail, settings, clientConfigSchema);
      const clientConfigMd5 = (request.headers.get(AGENT_CONFIG_MD5_HEADER) || '').trim().toLowerCase();
      const hasCorrection = descriptor.correction !== null;
      const md5Changed = clientConfigMd5 !== descriptor.md5;
      const responseHeaders = {
        'Cache-Control': 'no-store',
        [AGENT_CONFIG_SCHEMA_HEADER]: String(clientConfigSchema),
        [AGENT_CONFIG_MD5_HEADER]: descriptor.md5,
        ...wssStateHeaders
      };

      if (!md5Changed && !hasCorrection) {
        return new Response(null, { status: 204, headers: responseHeaders });
      }

      let body = descriptor.serialized;
      if (hasCorrection) {
        body += serializeCorrection(descriptor.correction);
      }

      return new Response(body, {
        status: 200,
        headers: {
          ...responseHeaders,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8'
        }
      });
    } catch (configError) {
      console.warn('[Update] Failed to build agent configuration:', configError?.message || configError);
      return new Response('OK', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
  } catch (e) {
    if (e.code === 413) return createPayloadTooLargeResponse();
    return createErrorResponse(e, e.code !== 400);
  }
}

// 暴露给 index.js 路由使用的 WebSocket 接入函数
function isWebSocketUpgradeRequest(request) {
  const upgradeHeader = request.headers.get('Upgrade');
  return !!upgradeHeader && upgradeHeader.toLowerCase() === 'websocket';
}

async function forwardWebSocketUpgrade(request, env, internalPath, logPrefix, admin = false, timeoutMinutes = 0, viewer = null) {
  if (!env || !env.METRICS_BROADCASTER) {
    return new Response(JSON.stringify({ error: 'WebSocket not enabled', code: 503 }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (!isWebSocketUpgradeRequest(request)) {
    return new Response('Expected WebSocket upgrade request', { status: 426 });
  }

  const url = new URL(request.url);
  const qs = url.search || '';
  try {
    const id = env.METRICS_BROADCASTER.idFromName('global');
    const stub = env.METRICS_BROADCASTER.get(id);
    const realOrigin = new URL(request.url).origin;
    const headers = new Headers(request.headers);
    headers.set('X-Real-Origin', realOrigin);
    headers.set('X-CFSM-Timeout', String(timeoutMinutes));
    headers.set('X-CFSM-Client-IP', request.headers.get('CF-Connecting-IP') || 'unknown');
    if (internalPath === '/ws' && headers.get('Sec-WebSocket-Protocol')?.split(/,\s*/).includes('cfsm-v1')) {
      headers.set('Sec-WebSocket-Protocol', 'cfsm-v1');
    }
    headers.set('X-CFSM-View', admin ? 'admin' : 'public');
    headers.set('X-CFSM-Authenticated', viewer?.authenticated ? '1' : '0');
    headers.set('X-CFSM-Shield-Config', JSON.stringify(viewer?.cfg || null));
    if (request.cf?.country && !headers.get('cf-ipcountry')) {
      headers.set('cf-ipcountry', request.cf.country);
    }
    return await stub.fetch(new Request(`http://internal${internalPath}${qs}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: request.redirect
    }));
  } catch (e) {
    console.error(`${logPrefix} DO upgrade failed:`, e);
    return new Response(JSON.stringify({ error: 'WebSocket error', code: 500 }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

export async function handleWebSocketUpgrade(request, env, access = {}) {
  if (!access.shield && !isWebSocketUpgradeRequest(request)) return new Response(null, { status: 426 });
  const settings = await loadSiteSettings(env.DB);
  // 私有站点的实时订阅：登录态或第三方 App 口令任一通过即可。
  const admin = access.admin ?? await checkWebSocketAuth(request, env, settings);
  const appAccess = access.authenticated || hasAppPasswordAccess(request, settings);
  if (settings.turnstile_enabled === 'true' && !admin && !appAccess && !await isTurnstileVerified(request, env, settings)) {
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
  }
  const authorized = settings?.is_public === 'true' || admin || appAccess;
  if (!authorized) {
    return new Response(JSON.stringify({ error: 'Unauthorized', code: 401 }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (access.shield) return pausedResponse(access.shield);
  const response = await forwardWebSocketUpgrade(request, env, '/ws', '[ws]', admin, settings.frontend_ws_timeout_minutes,
    { authenticated: admin || appAccess, cfg: shieldConfig(settings) });
  const local = isolateShield(env);
  const state = response.headers?.get('X-CFSM-Shield-State');
  if (state) local.observe(JSON.parse(state));
  if (response.status === 503) {
    const { shield } = await response.clone().json().catch(() => ({}));
    if (shield?.active && shield.mode !== 'always_static') local.observe({
      shieldActiveUntil: Date.now() + shield.retryAfterSec * 1000, triggerReason: shield.reason, triggeredAt: Date.now(), manual: shield.reason === 'manual'
    });
  }
  if (response?.status === 101) {
    markFrontendRealtimeActive();
  }
  return response;
}

export async function handleUpdateWebSocketUpgrade(request, env, policy = {}) {
  if (!isWebSocketUpgradeRequest(request)) return new Response(null, { status: 426 });
  const secret = request.headers.get('X-CFSM-Secret');
  const auth = request.headers.get('Authorization');
  const bearer = auth?.match(/^Bearer[ \t]+(.+)$/i)?.[1];
  if ((secret !== null && !await constantTimeSecretMatch(secret, env.API_SECRET)) ||
      (auth !== null && !await constantTimeSecretMatch(bearer, env.API_SECRET)) ||
      (!secret && !bearer && policy.agent_ws_require_handshake_auth === 'true')) {
    return createUnauthorizedResponse();
  }
  const settings = await loadSiteSettings(env.DB);
  const schedule = getWssReportScheduleState(settings);
  if (!schedule.active) return wssUnavailableResponse(schedule);
  return forwardWebSocketUpgrade(request, env, '/update', '[update-ws]');
}
