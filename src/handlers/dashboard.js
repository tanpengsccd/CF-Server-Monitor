import { isolateShield, shieldConfig, shieldMetadata } from '../services/surgeShield.js';
import { checkAuth, hasAppPasswordAccess, simpleAuthResponse } from '../middleware/auth.js';
import { getDashboardLatencyHistory, getLatestMetrics, getLatestMetricsForAllServers } from '../database/schema.js';
import { getAllServers, getServerRevision, getDashboardServer, getLatestMetricsCache } from '../utils/cache.js';
import { mergeMetricsIntoServer, coerceNumericMetricFields } from '../utils/metrics.js';
import { normalizeBooleanSetting, normalizeDisplayMode, normalizeLongHistoryPoints } from '../utils/settings.js';
import { createSuccessResponse, createBadRequestResponse, createNotFoundResponse } from '../utils/errors.js';
import {
  cacheLatestReportUpdate,
  getLatestReportSampleTimestamp,
  getWorkerLatestReportUpdates
} from '../utils/latestReportCache.js';
import { markFrontendRealtimeActive } from '../utils/realtimeBroadcastGate.js';
import {
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS,
  DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE,
  LATEST_REPORT_CACHE_MAX_SERVERS
} from '../utils/config.js';

const PROBE_FIELDS = ['ct', 'cu', 'cm', 'bd', 'node_1', 'node_2', 'node_3', 'node_4'];

// 仅投影公开展示项，不能把整个外观配置或第三方主题选项带入仪表盘。
function buildPublicDisplayConfig(sys) {
  const rawCount = sys.theme_options?.three_net_panel_count;
  const count = typeof rawCount === 'string' && rawCount.trim() ? Number(rawCount) : rawCount;
  return {
    show_price: normalizeBooleanSetting(sys.show_price) === 'true',
    show_expire: normalizeBooleanSetting(sys.show_expire) === 'true',
    show_tf: normalizeBooleanSetting(sys.show_tf) === 'true',
    show_three_net_details: normalizeBooleanSetting(sys.show_three_net_details) === 'true',
    custom_ct_name: sys.custom_ct_name || '电信',
    custom_cu_name: sys.custom_cu_name || '联通',
    custom_cm_name: sys.custom_cm_name || '移动',
    custom_bd_name: sys.custom_bd_name || 'BGP',
    node_1_name: sys.node_1_name || 'Node 1',
    node_2_name: sys.node_2_name || 'Node 2',
    node_3_name: sys.node_3_name || 'Node 3',
    node_4_name: sys.node_4_name || 'Node 4',
    display_mode: normalizeDisplayMode(sys.display_mode),
    three_net_panel_count: Number.isInteger(count) && count >= 0 && count <= 8 ? count : 3,
    long_history_points: Number(normalizeLongHistoryPoints(sys.long_history_points)),
    latency_window: {
      points: DASHBOARD_LATENCY_WINDOW_POINTS,
      hours: DASHBOARD_LATENCY_WINDOW_HOURS
    }
  };
}

// 仅 /api/history/all 沿用原有裁剪。列表和单机都保留当前测量的原始配对，包括双 null。
export function omitNullLossProbeFields(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const result = { ...item };
  for (const field of PROBE_FIELDS) {
    if (result[`loss_${field}`] === null) {
      delete result[`loss_${field}`];
      delete result[`ping_${field}`];
    }
  }
  return result;
}

function createEmptyLatencyWindow() {
  return { ping: [], loss: [] };
}

function toPublicIpReachability(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized && normalized !== '0' && normalized !== 'false' ? '1' : '0';
}

function toRealIpAddress(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === '0' || lower === '1' || lower === 'false' || lower === 'true') return '';
  return raw;
}

function normalizePublicIpFields(item, ensureFields = true, { includeRealIp = false } = {}) {
  const rawV4 = item.ip_v4;
  const rawV6 = item.ip_v6;
  if (ensureFields || Object.prototype.hasOwnProperty.call(item, 'ip_v4')) {
    item.ip_v4 = toPublicIpReachability(rawV4);
  }
  if (ensureFields || Object.prototype.hasOwnProperty.call(item, 'ip_v6')) {
    item.ip_v6 = toPublicIpReachability(rawV6);
  }
  if (includeRealIp) {
    const v4Addr = toRealIpAddress(rawV4);
    const v6Addr = toRealIpAddress(rawV6);
    if (v4Addr) item.ip_v4_address = v4Addr;
    if (v6Addr) item.ip_v6_address = v6Addr;
  } else {
    delete item.ip_v4_address;
    delete item.ip_v6_address;
  }
  for (const field of ['data', 'payload', 'metrics']) {
    if (item[field] && typeof item[field] === 'object' && !Array.isArray(item[field])) {
      item[field] = normalizePublicIpFields({ ...item[field] }, false, { includeRealIp });
    }
  }
  return item;
}

function withoutPrivateServerFields(server, { includeRealIp = false } = {}) {
  const item = { ...server };
  delete item.bandwidth;
  delete item.note;
  delete item.auto_update;
  return normalizePublicIpFields(item, true, { includeRealIp });
}

function normalizeLatestReportSample(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const data = sample?.data || sample?.payload || sample?.metrics;
  if (!data || typeof data !== 'object') return null;

  const publicData = coerceNumericMetricFields(normalizePublicIpFields({ ...data }, false));
  const ts = sample.ts ?? sample.timestamp;
  return ts === undefined ? { data: publicData } : { ts, data: publicData };
}

function normalizeLatestReportUpdate(update) {
  if (!update || !Array.isArray(update.samples)) return null;

  const samples = update.samples
    .map(normalizeLatestReportSample)
    .filter(Boolean);
  if (samples.length === 0) return null;

  return {
    ...update,
    samples
  };
}

function attachLatencyHistoryToServers(servers, latencyHistory) {
  for (const server of servers || []) {
    const window = latencyHistory?.get(String(server.id)) || createEmptyLatencyWindow();
    server.ping = window.ping;
    server.loss = window.loss;
  }
}

async function getDurableRealtimeState(env, serverIds, sys) {
  const empty = { latestReportUpdates: [] };
  if (!env.METRICS_BROADCASTER || !Array.isArray(serverIds) || serverIds.length === 0) return empty;

  try {
    const id = env.METRICS_BROADCASTER.idFromName('global');
    const stub = env.METRICS_BROADCASTER.get(id);
    const updates = [];

    for (let offset = 0; offset < serverIds.length; offset += DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE) {
      const chunk = serverIds.slice(offset, offset + DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE);
      const response = await stub.fetch('http://internal/latest-report-updates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverIds: chunk, cfg: shieldConfig(sys) })
      });
      if (!response.ok) continue;
      const data = await response.json();
      isolateShield(env).observe(data);
      if (Array.isArray(data?.updates)) updates.push(...data.updates);
    }

    return { latestReportUpdates: updates };
  } catch (e) {
    console.warn('[Dashboard] Failed to read realtime state:', e?.message || e);
    return empty;
  }
}

function mergeLatestReportUpdates(serverIds, durableUpdates, workerUpdates) {
  const merged = new Map();

  for (const update of durableUpdates) {
    if (!update?.serverId || !Array.isArray(update.samples)) continue;
    merged.set(String(update.serverId), update);
  }

  // Worker 缓存后合并：样本更新时取更新的一包；同一包优先使用更准确的 Worker 接收时间。
  for (const update of workerUpdates) {
    if (!update?.serverId || !Array.isArray(update.samples)) continue;
    const serverId = String(update.serverId);
    const existing = merged.get(serverId);
    if (!existing || getLatestReportSampleTimestamp(update) >= getLatestReportSampleTimestamp(existing)) {
      merged.set(serverId, update);
    }
  }

  const now = Date.now();
  return serverIds.map(serverId => merged.get(String(serverId)))
    .filter(Boolean)
    .map(update => normalizeLatestReportUpdate({
      ...update,
      reportAgeMs: Math.max(0, now - Number(update.reportTs || now))
    }))
    .filter(Boolean);
}

// Share overlapping list/detail reads, including short-lived negative results.
// Only plain data crosses requests. Merge with the freshest local report below.
const realtimeReads = new WeakMap();

async function readRealtimeUpdates(env, ids, sys) {
  const binding = env.METRICS_BROADCASTER;
  if (!binding) return [];
  if (!realtimeReads.has(binding)) realtimeReads.set(binding, new Map());
  const entries = realtimeReads.get(binding);
  const now = Date.now();
  const missing = [];
  const requested = ids.map(id => {
    const entry = entries.get(id);
    if (entry && (entry.loading || entry.expires > now)) return entry;
    const next = { id };
    missing.push(next);
    entries.delete(id);
    entries.set(id, next);
    if (entries.size > LATEST_REPORT_CACHE_MAX_SERVERS) entries.delete(entries.keys().next().value);
    return next;
  });
  if (missing.length) {
    const loading = getDurableRealtimeState(env, missing.map(entry => entry.id), sys)
      .then(({ latestReportUpdates }) => {
        const updates = new Map(latestReportUpdates.map(update => [String(update.serverId), update]));
        for (const entry of missing) {
          entry.update = updates.get(entry.id);
          entry.expires = Date.now() + 3000;
          delete entry.loading;
        }
      });
    for (const entry of missing) entry.loading = loading;
  }
  await Promise.all(new Set(requested.map(entry => entry.loading).filter(Boolean)));
  return requested.map(entry => entry.update).filter(Boolean);
}

async function getRealtimeStateForServers(env, serverIds, sys) {
  const normalizedServerIds = Array.from(new Set(
    (Array.isArray(serverIds) ? serverIds : [])
      .map(serverId => String(serverId || '').trim())
      .filter(Boolean)
  ));
  if (normalizedServerIds.length === 0) {
    return { latestReportUpdates: [] };
  }

  const durableLatestReportUpdates = await readRealtimeUpdates(env, normalizedServerIds, sys);

  // DO 命中后反向预热当前 Worker isolate，降低随后 DO 休眠造成的空缓存概率。
  for (const update of durableLatestReportUpdates) {
    cacheLatestReportUpdate(update.serverId, update.samples, update.reportTs);
  }

  return {
    latestReportUpdates: mergeLatestReportUpdates(
      normalizedServerIds,
      durableLatestReportUpdates,
      getWorkerLatestReportUpdates(normalizedServerIds)
    )
  };
}

export async function handleServerAPI(request, env, sys, access = {}) {
  const isLoggedIn = access.admin ?? await checkAuth(request, env, sys);
  // App 口令只放宽可见范围（私有站点、隐藏服务器），与登录态等价，不涉及管理操作。
  const canViewPrivate = access.authenticated || isLoggedIn || hasAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  
  if (!id) return createBadRequestResponse('Missing ID');
  if (!canViewPrivate && access.shield) return staticResponse(env, sys, access.shield, id);
  markFrontendRealtimeActive();
  
  const server = await getDashboardServer(env.DB, id, canViewPrivate);
  if (!server) return createNotFoundResponse('Server not found');
  
  const { cache, time, ttl } = getLatestMetricsCache();
  const [latestMetrics, realtimeState] = await Promise.all([
    cache && Date.now() - time < ttl && cache.has(id) ? cache.get(id) : getLatestMetrics(env.DB, id, server),
    getRealtimeStateForServers(env, [id], sys)
  ]);
  const shield = !canViewPrivate && shieldMetadata(shieldConfig(sys), isolateShield(env).state);
  if (shield) return staticResponse(env, sys, shield, id);
  mergeMetricsIntoServer(server, latestMetrics);
  server.latestReportUpdates = realtimeState.latestReportUpdates;
  server.sysConfig = buildPublicDisplayConfig(sys);
  
  return createSuccessResponse(withoutPrivateServerFields(server, { includeRealIp: isLoggedIn }));
}

export async function handleServersAPI(request, env, sys, access = {}) {
  const isLoggedIn = access.admin ?? await checkAuth(request, env, sys);
  const canViewPrivate = access.authenticated || isLoggedIn || hasAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  if (!canViewPrivate && access.shield) return staticResponse(env, sys, access.shield);
  markFrontendRealtimeActive();
  const data = await buildDashboard(env, sys, canViewPrivate, isLoggedIn, false);
  const shield = !canViewPrivate && shieldMetadata(shieldConfig(sys), isolateShield(env).state);
  return shield ? staticResponse(env, sys, shield) : createSuccessResponse(data);
}

// Only build from the public projection. Never seed this with an authenticated
// result or a live sample. Query strings and unknown IDs cannot create entries.
async function staticResponse(env, sys, shield, id) {
  const local = isolateShield(env);
  let snapshot = local.snapshot;
  if (!snapshot || snapshot.expires <= Date.now() || snapshot.revision !== getServerRevision() ||
      snapshot.ttl !== shield.snapshotTtlSec) {
    snapshot = local.snapshot = { ttl: shield.snapshotTtlSec, revision: getServerRevision(), expires: Infinity };
    snapshot.loading = buildDashboard(env, sys, false, false, true).then(data => {
      snapshot.expires = Date.now() + snapshot.ttl * 1000;
      snapshot.byId = new Map(data.servers.map(server => [server.id, server]));
      return data;
    }).catch(error => {
      snapshot.expires = 0;
      throw error;
    });
  }
  const data = await snapshot.loading;
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!id) return createSuccessResponse({ ...data, shield }, headers);
  const server = snapshot.byId.get(id);
  if (!server) return createNotFoundResponse();
  return createSuccessResponse({ ...server, sysConfig: data.sysConfig, latestReportUpdates: [], shield }, headers);
}

async function buildDashboard(env, sys, canViewPrivate, isLoggedIn, frozen) {
  const results = (await getAllServers(env.DB, canViewPrivate)).map(s => withoutPrivateServerFields(s, { includeRealIp: isLoggedIn }));
  const sysConfig = buildPublicDisplayConfig(sys);
  
  const serverIds = results.map(server => server.id).filter(Boolean);
  const [latestMetricsMap, realtimeState, latencyHistory] = await Promise.all([
    getLatestMetricsForAllServers(env.DB, frozen ? { servers: results } : {}),
    frozen ? { latestReportUpdates: [] } : getRealtimeStateForServers(env, serverIds, sys),
    !frozen && sysConfig.show_three_net_details
      ? getDashboardLatencyHistory(env.DB, results)
      : Promise.resolve(new Map())
  ]);
  attachLatencyHistoryToServers(results, latencyHistory);
  
  const now = Date.now();
  let globalOnline = 0;
  let globalSpeedIn = 0, globalSpeedOut = 0, globalNetTx = 0, globalNetRx = 0;
  const regionStats = {};
  
  for (const server of results) {
    const latestMetrics = latestMetricsMap.get(server.id);
    
    let isOnline = false;
    
    if (latestMetrics) {
      isOnline = (now - latestMetrics.timestamp) < 300000;
      mergeMetricsIntoServer(server, latestMetrics);
    }
    normalizePublicIpFields(server, true, { includeRealIp: isLoggedIn });
    
    if (isOnline) {
      globalOnline++;
      globalSpeedIn += parseFloat(server.net_in_speed) || 0;
      globalSpeedOut += parseFloat(server.net_out_speed) || 0;
    }
    
    globalNetRx += parseFloat(server.net_rx || 0);
    globalNetTx += parseFloat(server.net_tx || 0);
    
    let cCode = (server.region || '').toUpperCase();
    if (cCode !== '') {
      regionStats[cCode] = (regionStats[cCode] || 0) + 1;
    }
  }
  
  const globalOffline = results.length - globalOnline;

  const data = {
    servers: results,
    latestReportUpdates: realtimeState.latestReportUpdates,
    stats: {
      total: results.length,
      online: globalOnline,
      offline: globalOffline,
      globalSpeedIn,
      globalSpeedOut,
      globalNetTx,
      globalNetRx
    },
    regionStats,
    sysConfig
  };

  return data;
}
