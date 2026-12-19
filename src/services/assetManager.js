import { syncShieldSettings } from '../services/surgeShield.js';
import { normalizeSecuritySettings } from '../shared/securitySettings.js';
import { normalizeReportSettings, buildReportUrl } from '../shared/agentReport.js';
// Shared Asset & Operations Service Layer for /api/v1/* and /mcp
//
// Centralizes validation, partial-merge (PATCH) semantics, D1 batching,
// secret masking, credential isolation, DO notification gating, and audit logging.

import {
  PING_NODE_FIELDS, ServiceError, normalizeBooleanFlag, normalizeServerRegion, sanitizeTags,
  normalizePingNodeFields, normalizeBillingFields, buildValidatedServerRowUpdate,
  normalizeNetworkInterfaceFieldValue, runWithMissingColumnRetry, applyServerPatches,
  saveChangedOrder, deleteServers, preparePartialUpdate
} from './serverMutations.js';
export { ServiceError } from './serverMutations.js';

import { initDatabase, getLatestMetrics, getLatestMetricsForAllServers, getMetricsHistory, clearHistory } from '../database/schema.js';
import { updateDatabase, addServerColumns } from '../database/updateDatabase.js';
import { HISTORY_PARTITION_PICK_SQL, insertServerWithPartition } from '../database/indexOptimization.js';
import {
  getAllServers,
  getServerDetail,
  clearServersListCache,
  getLatestMetricsCache,
  clearLatestMetricsCache
} from '../utils/cache.js';
import { DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE } from '../utils/config.js';
import {
  getLatestReportSampleTimestamp,
  getWorkerLatestReportUpdates
} from '../utils/latestReportCache.js';
import { coerceNumericMetricFields, mergeMetricsIntoServer } from '../utils/metrics.js';
import { parseFrameAncestorOrigins } from '../utils/csp.js';
import {
  GB,
  getTrafficUsageBytes,
  normalizePct,
  normalizePctOrNull,
  normalizeTrafficLimitGb,
  normalizeTrafficOveragePolicy
} from '../utils/traffic.js';
import {
  APPEARANCE_FIELDS,
  IMPORTABLE_APPEARANCE_FIELDS,
  IMPORTABLE_SITE_FIELDS,
  REPORT_FIELDS,
  SITE_FIELDS,
  isValidThemeOptions,
  hasWssScheduleChange,
  loadAppearanceOptions,
  loadSettings,
  loadSiteSettings,
  normalizeBooleanSetting,
  normalizeDefaultLanguage,
  normalizeExpireNotificationTime,
  normalizeExpireReminder,
  normalizeFrontendWsTimeoutMinutes,
  normalizeLongHistoryPoints,
  normalizeNotificationLanguage,
  normalizeNotificationTemplate,
  normalizeNotificationTimezone,
  normalizeNotificationWebhookBody,
  normalizeNotificationWebhookFormat,
  normalizeNotificationWebhookHeaders,
  normalizeNotificationWebhookMethod,
  normalizePreferredTheme,
  normalizeResourceAlertRules,
  normalizeTgNotify,
  normalizeWssReportHours,
  saveAppearanceOptions,
  saveSiteOptions,
  saveThemeOptions,
  validateAdminTheme,
  validateAppPassword,
  validateUserAgent
} from '../utils/settings.js';
import {
  normalizeConnectionMode,
  normalizePingMode,
  normalizeWssReportInterval
} from '../utils/agentConfig.js';
import { scheduleAgentConfigChanged, scheduleAgentReportModeChanged } from '../utils/agentConfigNotify.js';
import { normalizeBillingCycle } from '../utils/serverBilling.js';
import { clearResourceAlertState, isSmtpNotificationTarget, sendNotification } from './notification.js';
import { getNotificationMessages } from './notificationMessages.js';
import { hashPassword } from '../utils/common.js';
import { HISTORY_ALL_QUERY_COLUMNS } from '../utils/historyFields.js';
import { handleTheme } from '../handlers/theme.js';
import { getD1DailyUsage, normalizeThemeUrl, validateThemeUrlAvailable } from '../handlers/admin.js';
import {
  buildAutoDiscoveryInstallCommand,
  buildCustomInstallCommand,
  buildUninstallCommand
} from '../frontend/utils/install-command.js';
import {
  buildAssetMetaStatement,
  createEmptyAssetMeta,
  ensureHarnessTables,
  exportAllAssetMeta,
  findServerDdnsConfig,
  getAssetMeta,
  getAssetMetaMap,
  invalidateAssetMetaCache,
  invalidateDdnsCache,
  isAssetMetaEmpty,
  listAuditLogs,
  loadCachedDdnsMap,
  mergeAndValidateAssetMeta,
  parseDdnsDomains,
  recordAuditLog,
  upsertAssetMeta,
  upsertServerDdnsConfig
} from './harnessStorage.js';
import {
  isValidIpv4,
  isValidIpv6,
  listDdnsOverview,
  syncDdnsTargets,
  testCloudflareDdnsConnection
} from './ddnsService.js';

const ONLINE_THRESHOLD_MS = 300000;
const LIVE_WORKER_FRESH_MS = 30 * 1000;
const LIVE_OVERLAY_DYNAMIC_FIELDS = Object.freeze([
  'cpu',
  'ram_used', 'ram_total',
  'swap_used', 'swap_total',
  'disk_used', 'disk_total',
  'net_in_speed', 'net_out_speed',
  'net_rx', 'net_tx',
  'processes', 'tcp_conn', 'udp_conn',
  'ping_ct', 'ping_cu', 'ping_cm', 'ping_bd',
  'ping_node_1', 'ping_node_2', 'ping_node_3', 'ping_node_4',
  'loss_ct', 'loss_cu', 'loss_cm', 'loss_bd',
  'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4'
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_SETTING_FIELDS = ['tg_bot_token', 'cloudflare_token', 'cf_dns_token', 'cf_waf_token', 'turnstile_secret_key', 'app_password'];
const CREDENTIAL_FIELDS = ['username', 'password', 'jwt_secret'];
const ALLOWED_HISTORY_HOURS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168];

const CYCLE_MONTHS = Object.freeze({
  month: 1,
  quarter: 3,
  half_year: 6,
  year: 12,
  two_years: 24,
  three_years: 36,
  four_years: 48,
  five_years: 60
});

const HISTORY_METRIC_GROUPS = Object.freeze({
  cpu: ['cpu', 'load_avg', 'processes', 'cpu_cores'],
  ram: ['ram_total', 'ram_used', 'swap_total', 'swap_used'],
  disk: ['disk_total', 'disk_used', 'disk_read_bps', 'disk_write_bps', 'disk_read_iops', 'disk_write_iops', 'disk_await_ms', 'disk_util'],
  net: ['net_in_speed', 'net_out_speed'],
  ping: ['ping_ct', 'ping_cu', 'ping_cm', 'ping_bd', 'ping_node_1', 'ping_node_2', 'ping_node_3', 'ping_node_4'],
  loss: ['loss_ct', 'loss_cu', 'loss_cm', 'loss_bd', 'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4'],
  connections: ['tcp_conn', 'udp_conn']
});

const INSTALL_TRANS_FALLBACK = Object.freeze({
  nonRootInstallRunStep: 'Install and start user service as cfsm',
  dedicatedUserSystemdRequired: 'Dedicated user mode requires systemd, loginctl, useradd, and runuser',
  nonRootInstallSudoRequired: 'Root or sudo privileges are required',
  dedicatedUserUninstallUnsupported: 'runuser is required to uninstall dedicated cfsm user service',
  nonRootUninstallUserMissing: 'Dedicated user cfsm does not exist'
});

const PROBE_SLOT_DEFS = Object.freeze([
  { key: 'ct', configField: 'custom_ct', nameKey: 'custom_ct_name', fallbackLabel: '电信', pingField: 'ping_ct', lossField: 'loss_ct', defaultEnabled: true },
  { key: 'cu', configField: 'custom_cu', nameKey: 'custom_cu_name', fallbackLabel: '联通', pingField: 'ping_cu', lossField: 'loss_cu', defaultEnabled: true },
  { key: 'cm', configField: 'custom_cm', nameKey: 'custom_cm_name', fallbackLabel: '移动', pingField: 'ping_cm', lossField: 'loss_cm', defaultEnabled: true },
  { key: 'bd', configField: 'custom_bd', nameKey: 'custom_bd_name', fallbackLabel: 'BGP', pingField: 'ping_bd', lossField: 'loss_bd', defaultEnabled: true },
  { key: 'node_1', configField: 'node_1', nameKey: 'node_1_name', fallbackLabel: 'Node 1', pingField: 'ping_node_1', lossField: 'loss_node_1', defaultEnabled: false },
  { key: 'node_2', configField: 'node_2', nameKey: 'node_2_name', fallbackLabel: 'Node 2', pingField: 'ping_node_2', lossField: 'loss_node_2', defaultEnabled: false },
  { key: 'node_3', configField: 'node_3', nameKey: 'node_3_name', fallbackLabel: 'Node 3', pingField: 'ping_node_3', lossField: 'loss_node_3', defaultEnabled: false },
  { key: 'node_4', configField: 'node_4', nameKey: 'node_4_name', fallbackLabel: 'Node 4', pingField: 'ping_node_4', lossField: 'loss_node_4', defaultEnabled: false }
]);

function parseProbeMetricNumber(value) {
  if (value === false || value === 'false' || value === null || value === undefined || value === '') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function evaluateServerProbeHealth(server, latestMetrics, sys = null, {
  isOnline = false,
  trafficExhausted = false,
  trafficOverageAction = 'none',
  trafficThrottleKbps = null,
  resetDay = 1
} = {}) {
  const timedOutProbes = [];
  const highLossProbes = [];
  const degradedReasons = [];

  if (trafficExhausted) {
    if (trafficOverageAction === 'throttle') {
      const detail = trafficThrottleKbps
        ? `月流量已用尽，已限速 ${trafficThrottleKbps} kb/s`
        : '月流量已用尽，已触发限速';
      degradedReasons.push({
        code: 'traffic_throttle',
        label: trafficThrottleKbps ? `限速 ${trafficThrottleKbps} kb/s` : '流量用尽限速',
        detail
      });
    } else if (trafficOverageAction === 'shutdown') {
      const resetNote = Number(resetDay) > 0
        ? `每月 ${Number(resetDay)} 日流量重置后自动开机`
        : '流量重置日自动开机';
      degradedReasons.push({
        code: 'traffic_shutdown',
        label: '流量用尽关机',
        detail: `月流量已用尽（${resetNote}）`
      });
    }
  }

  if (isOnline && latestMetrics && typeof latestMetrics === 'object') {
    for (const def of PROBE_SLOT_DEFS) {
      const cfgVal = server?.[def.configField];
      if (cfgVal === 0 || cfgVal === '0') continue;

      const rawPing = latestMetrics[def.pingField];
      const rawLoss = latestMetrics[def.lossField];
      if (rawPing === false || rawPing === 'false' || rawLoss === false || rawLoss === 'false') {
        continue;
      }

      const hasConfiguredTarget = Boolean(
        String(cfgVal ?? '').trim() || String(sys?.[def.configField] ?? '').trim()
      );
      const numPing = parseProbeMetricNumber(rawPing);
      const numLoss = parseProbeMetricNumber(rawLoss);

      if (!def.defaultEnabled) {
        // Optional node_1..4: skip unconfigured D1 default rows (ping=0, loss=null)
        if (!hasConfiguredTarget && numLoss === null && !(numPing !== null && numPing > 0)) {
          continue;
        }
      } else if (numPing === null && numLoss === null) {
        continue;
      }

      const label = String(sys?.[def.nameKey] || '').trim() || def.fallbackLabel;
      const isTimeout = (numPing !== null && numPing <= 0) || (numPing === null && numLoss !== null && numLoss >= 100);
      const isHighLoss = numLoss !== null && numLoss > 50;

      if (isTimeout) {
        timedOutProbes.push({ key: def.key, label });
        degradedReasons.push({
          code: 'probe_timeout',
          label: `${label}超时`,
          detail: `监测点「${label}」检测延迟超时`
        });
      }
      if (isHighLoss) {
        const roundedLoss = Math.round(numLoss * 10) / 10;
        highLossProbes.push({ key: def.key, label, loss: roundedLoss });
        degradedReasons.push({
          code: 'high_loss',
          label: `${label}丢包 ${roundedLoss}%`,
          detail: `监测点「${label}」丢包率 ${roundedLoss}%（> 50%）`
        });
      }
    }
  }

  return {
    has_timeout: timedOutProbes.length > 0,
    has_high_loss: highLossProbes.length > 0,
    timed_out_probes: timedOutProbes,
    high_loss_probes: highLossProbes,
    degraded: degradedReasons.length > 0,
    degraded_reasons: degradedReasons
  };
}

const IMPORT_SERVER_SQL = `
  WITH pref(p) AS (SELECT ?),
  next AS (
    SELECT ${HISTORY_PARTITION_PICK_SQL} AS pid
    FROM pref
  )
  INSERT INTO servers (id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal,
    currency, expire_date,
    traffic_limit, traffic_calc_type, "interface", reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode,
    auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction,
    offline_notify_disabled, is_hidden, sort_order, history_partition_id, timestamp, traffic_alert_percent,
    traffic_overage_action, traffic_throttle_kbps)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, pid, ?, ?, ?, ?
  FROM next
  WHERE pid IS NOT NULL
`;

function isValidUUID(id) {
  return UUID_RE.test(String(id || ''));
}

function toRealIpAddress(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === '0' || lower === '1' || lower === 'false' || lower === 'true') return '';
  return raw;
}

function computeDaysUntilExpire(expireDate, now = Date.now()) {
  const raw = String(expireDate || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const targetMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
  if (!Number.isFinite(targetMs)) return null;
  return Math.ceil((targetMs - now) / 86400000);
}

function sanitizeCspDomains(input) {
  if (!input || typeof input !== 'string') return '';
  return input
    .split(',')
    .map(s => s.trim())
    .map((raw) => {
      if (!raw || /[\s;"']/.test(raw)) return '';
      try {
        const url = new URL(raw);
        if (url.protocol !== 'https:') return '';
        if (url.username || url.password || url.search || url.hash) return '';
        if (url.pathname && url.pathname !== '/') return '';
        return url.origin;
      } catch (_) {
        return '';
      }
    })
    .filter(Boolean)
    .filter((d, idx, arr) => arr.indexOf(d) === idx)
    .join(',');
}

function assertMutatePermission(principal) {
  if (!principal?.authenticated) {
    throw new ServiceError('unauthorized', 'Authentication required', 401);
  }
  if (!principal.canMutate) {
    throw new ServiceError('insufficient_scope', 'This action requires a token with "full" scope', 403);
  }
}

function assertReadPermission(principal) {
  if (!principal?.authenticated || !principal.canRead) {
    throw new ServiceError('unauthorized', 'Authentication required', 401);
  }
}

function assertConfirmed(confirm, actionLabel) {
  const isConfirmed = confirm === true || confirm === 'true' || confirm === 1 || confirm === '1';
  if (!isConfirmed) {
    throw new ServiceError(
      'confirmation_required',
      `Destructive operation "${actionLabel}" requires explicit confirm=true`,
      400
    );
  }
}

async function auditMutation(db, principal, { action, targetType, targetId = '', summary = '' }) {
  if (!db || !principal) return;
  await recordAuditLog(db, {
    actorType: principal.kind || 'api_token',
    actorId: principal.id || '',
    actorName: principal.name || '',
    action,
    targetType,
    targetId: String(targetId || ''),
    summary,
    ip: principal.ip || ''
  });
}

function enrichServerItem(server, latestMetrics, assetMeta, globalTrafficThreshold = 0, now = Date.now(), sys = null) {
  const item = { ...server, region_override: server.region || '' };
  let isOnline = false;

  if (latestMetrics) {
    isOnline = (now - Number(latestMetrics.timestamp || 0)) < ONLINE_THRESHOLD_MS;
    mergeMetricsIntoServer(item, latestMetrics);
  } else {
    item.last_updated = 0;
    item.is_online = false;
    item.cpu_cores = 0;
    item.cpu_info = '';
    item.arch = '';
    item.os = '';
    item.agent_version = '';
    item.ip_v4 = '0';
    item.ip_v6 = '0';
    item.boot_time = '';
  }

  item.is_online = isOnline;
  if (!item.region) item.region = server.region || '';
  delete item.bandwidth;

  const ipV4Real = toRealIpAddress(item.ip_v4);
  const ipV6Real = toRealIpAddress(item.ip_v6);
  item.ip_v4_address = ipV4Real;
  item.ip_v6_address = ipV6Real;

  const limitGb = normalizeTrafficLimitGb(item.traffic_limit);
  const usedBytes = getTrafficUsageBytes(item.net_rx_monthly, item.net_tx_monthly, item.traffic_calc_type);
  const limitBytes = limitGb > 0 ? limitGb * GB : 0;
  const usedPercent = limitBytes > 0 ? Number(((usedBytes / limitBytes) * 100).toFixed(2)) : null;

  item.traffic_used_bytes = usedBytes;
  item.traffic_limit_bytes = limitBytes;
  item.traffic_used_percent = usedPercent;
  item.traffic_exhausted = Boolean(limitBytes > 0 && usedBytes >= limitBytes);
  const overagePolicy = normalizeTrafficOveragePolicy(item.traffic_overage_action, item.traffic_throttle_kbps);
  item.traffic_overage_action = overagePolicy.traffic_overage_action;
  item.traffic_throttle_kbps = overagePolicy.traffic_throttle_kbps;
  item.days_until_expire = computeDaysUntilExpire(item.expire_date, now);
  item.asset_meta = assetMeta || createEmptyAssetMeta();

  const effectiveAlertPct = item.traffic_alert_percent !== null && item.traffic_alert_percent !== undefined
    ? Number(item.traffic_alert_percent)
    : globalTrafficThreshold;
  item.traffic_alert_active = Boolean(
    effectiveAlertPct > 0 && usedPercent !== null && usedPercent >= effectiveAlertPct
  );

  item.probe_health = evaluateServerProbeHealth(item, latestMetrics, sys, {
    isOnline,
    trafficExhausted: item.traffic_exhausted,
    trafficOverageAction: item.traffic_overage_action,
    trafficThrottleKbps: item.traffic_throttle_kbps,
    resetDay: item.reset_day ?? 1
  });

  return item;
}

function toCompactServerItem(item) {
  const ramTotal = Number(item.ram_total) || 0;
  const ramUsed = Number(item.ram_used) || 0;
  const diskTotal = Number(item.disk_total) || 0;
  const diskUsed = Number(item.disk_used) || 0;

  const compact = {
    id: item.id,
    name: item.name,
    server_group: item.server_group,
    region: item.region,
    tags: item.tags,
    is_online: item.is_online,
    is_hidden: item.is_hidden === '1' || item.is_hidden === 1,
    last_updated: item.last_updated,
    cpu: Number(item.cpu) || 0,
    ram_percent: ramTotal > 0 ? Number(((ramUsed / ramTotal) * 100).toFixed(1)) : 0,
    disk_percent: diskTotal > 0 ? Number(((diskUsed / diskTotal) * 100).toFixed(1)) : 0,
    net_in_speed: Number(item.net_in_speed) || 0,
    net_out_speed: Number(item.net_out_speed) || 0,
    traffic_used_percent: item.traffic_used_percent,
    traffic_exhausted: Boolean(item.traffic_exhausted),
    traffic_overage_action: item.traffic_overage_action || 'none',
    traffic_throttle_kbps: item.traffic_throttle_kbps ?? null,
    degraded: Boolean(item.probe_health?.degraded),
    price: item.price,
    currency: item.currency,
    billing_cycle: item.billing_cycle,
    expire_date: item.expire_date,
    days_until_expire: item.days_until_expire,
    ip_v4_address: item.ip_v4_address,
    ip_v6_address: item.ip_v6_address
  };

  if (!isAssetMetaEmpty(item.asset_meta)) {
    compact.asset_meta = {
      provider: item.asset_meta.provider,
      ssh_alias: item.asset_meta.ssh_alias,
      ssh_host: item.asset_meta.ssh_host,
      ssh_port: item.asset_meta.ssh_port,
      purpose: item.asset_meta.purpose
    };
  }
  return compact;
}

function isTruthyFlag(value) {
  return value === true || value === 'true' || value === '1' || value === 1;
}

function normalizeLiveTimestampMs(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return num < 10000000000 ? num * 1000 : num;
}

function computeUptimeSeconds(bootTime, referenceMs) {
  if (bootTime === null || bootTime === undefined || bootTime === '') return null;
  let bootTimeMs = null;
  const num = Number(bootTime);
  if (Number.isFinite(num) && num > 0) {
    bootTimeMs = num < 1e12 ? num * 1000 : num;
  } else {
    const parsed = Date.parse(String(bootTime).trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      bootTimeMs = parsed;
    }
  }
  if (bootTimeMs === null) return null;
  const refMs = Number(referenceMs);
  if (!Number.isFinite(refMs) || refMs <= 0) return null;
  const normalizedRefMs = refMs < 1e12 ? refMs * 1000 : refMs;
  const diffSec = Math.floor((normalizedRefMs - bootTimeMs) / 1000);
  return diffSec >= 0 ? diffSec : null;
}

function projectCardProbeMetric(item, configField, metricField) {
  const cfgVal = item?.[configField];
  if (cfgVal === 0 || cfgVal === '0') return false;
  const value = item?.[metricField];
  if (value === false || value === 'false') return false;
  return value ?? null;
}

function buildDdnsSummaryForServer(ddnsCfg, item) {
  const domains = ddnsCfg ? parseDdnsDomains(ddnsCfg.domains?.length ? ddnsCfg.domains : ddnsCfg.domain) : [];
  const enabled = Boolean(ddnsCfg?.enabled);
  const recordTypes = ddnsCfg?.record_types || 'both';
  const lastSyncedIpv4 = ddnsCfg?.last_synced_ipv4 || '';
  const lastSyncedIpv6 = ddnsCfg?.last_synced_ipv6 || '';
  const currentIpv4 = isValidIpv4(item?.ip_v4_address || item?.ip_v4)
    ? String(item.ip_v4_address || item.ip_v4).trim()
    : '';
  const currentIpv6 = isValidIpv6(item?.ip_v6_address || item?.ip_v6)
    ? String(item.ip_v6_address || item.ip_v6).trim()
    : '';
  const ipv4Drifted = Boolean(
    enabled && domains.length > 0 &&
    (recordTypes === 'A' || recordTypes === 'both') &&
    currentIpv4 && currentIpv4 !== lastSyncedIpv4
  );
  const ipv6Drifted = Boolean(
    enabled && domains.length > 0 &&
    (recordTypes === 'AAAA' || recordTypes === 'both') &&
    currentIpv6 && currentIpv6 !== lastSyncedIpv6
  );
  return {
    enabled,
    domains,
    record_types: recordTypes,
    proxied: Boolean(ddnsCfg?.proxied),
    last_synced_ipv4: lastSyncedIpv4,
    last_synced_ipv6: lastSyncedIpv6,
    last_status: ddnsCfg?.last_status || '',
    ip_drifted: ipv4Drifted || ipv6Drifted
  };
}

function buildDdnsDetailForServer(ddnsCfg, item) {
  if (!ddnsCfg) return null;
  const summary = buildDdnsSummaryForServer(ddnsCfg, item);
  return {
    ...summary,
    domain: ddnsCfg.domain || summary.domains.join(','),
    ttl: ddnsCfg.ttl ?? 1,
    zone_id: ddnsCfg.zone_id || '',
    last_synced_at: Number(ddnsCfg.last_synced_at) || 0,
    last_trigger: ddnsCfg.last_trigger || '',
    last_error: ddnsCfg.last_error || '',
    updated_at: Number(ddnsCfg.updated_at) || 0
  };
}

function toCardServerItem(item, ddnsSummary = undefined) {
  const ramTotal = Number(item.ram_total) || 0;
  const ramUsed = Number(item.ram_used) || 0;
  const diskTotal = Number(item.disk_total) || 0;
  const diskUsed = Number(item.disk_used) || 0;
  const isOnline = Boolean(item.is_online);

  const card = {
    id: item.id,
    name: item.name,
    server_group: item.server_group,
    region: item.region,
    tags: item.tags,
    note: item.note || '',
    is_hidden: item.is_hidden === '1' || item.is_hidden === 1,
    sort_order: Number(item.sort_order) || 0,
    price: item.price,
    currency: item.currency,
    billing_cycle: item.billing_cycle,
    expire_date: item.expire_date,
    auto_renewal: item.auto_renewal === '1' || item.auto_renewal === 1,
    days_until_expire: item.days_until_expire,
    traffic_limit: item.traffic_limit,
    traffic_calc_type: item.traffic_calc_type,
    traffic_overage_action: item.traffic_overage_action || 'none',
    traffic_throttle_kbps: item.traffic_throttle_kbps ?? null,
    traffic_exhausted: Boolean(item.traffic_exhausted),
    traffic_alert_active: Boolean(item.traffic_alert_active),
    reset_day: item.reset_day ?? 1,
    traffic_used_percent: item.traffic_used_percent,
    status: isOnline ? 'online' : 'offline',
    is_online: isOnline,
    degraded: Boolean(item.probe_health?.degraded),
    last_updated: item.last_updated,
    uptime_seconds: computeUptimeSeconds(item.boot_time, item.last_updated),
    cpu: Number(item.cpu) || 0,
    load_avg: item.load_avg ?? '0 0 0',
    ram_used: ramUsed,
    ram_total: ramTotal,
    ram_percent: ramTotal > 0 ? Number(((ramUsed / ramTotal) * 100).toFixed(1)) : 0,
    swap_used: Number(item.swap_used) || 0,
    swap_total: Number(item.swap_total) || 0,
    disk_used: diskUsed,
    disk_total: diskTotal,
    disk_percent: diskTotal > 0 ? Number(((diskUsed / diskTotal) * 100).toFixed(1)) : 0,
    net_in_speed: Number(item.net_in_speed) || 0,
    net_out_speed: Number(item.net_out_speed) || 0,
    net_rx: Number(item.net_rx) || 0,
    net_tx: Number(item.net_tx) || 0,
    net_rx_monthly: Number(item.net_rx_monthly) || 0,
    net_tx_monthly: Number(item.net_tx_monthly) || 0,
    processes: Number(item.processes) || 0,
    tcp_conn: Number(item.tcp_conn) || 0,
    udp_conn: Number(item.udp_conn) || 0,
    ping_ct: projectCardProbeMetric(item, 'custom_ct', 'ping_ct'),
    ping_cu: projectCardProbeMetric(item, 'custom_cu', 'ping_cu'),
    ping_cm: projectCardProbeMetric(item, 'custom_cm', 'ping_cm'),
    ping_bd: projectCardProbeMetric(item, 'custom_bd', 'ping_bd'),
    loss_ct: projectCardProbeMetric(item, 'custom_ct', 'loss_ct'),
    loss_cu: projectCardProbeMetric(item, 'custom_cu', 'loss_cu'),
    loss_cm: projectCardProbeMetric(item, 'custom_cm', 'loss_cm'),
    loss_bd: projectCardProbeMetric(item, 'custom_bd', 'loss_bd'),
    ip_v4_address: item.ip_v4_address || '',
    ip_v6_address: item.ip_v6_address || '',
    os: item.os || '',
    arch: item.arch || '',
    kernel_version: item.kernel_version || '',
    agent_version: item.agent_version || '',
    cpu_cores: Number(item.cpu_cores) || 0,
    cpu_info: item.cpu_info || '',
    boot_time: item.boot_time || '',
    asset_meta: {
      provider: item.asset_meta?.provider || '',
      instance_id: item.asset_meta?.instance_id || '',
      ssh_alias: item.asset_meta?.ssh_alias || '',
      ssh_host: item.asset_meta?.ssh_host || '',
      ssh_port: Number(item.asset_meta?.ssh_port) || 22,
      ssh_user: item.asset_meta?.ssh_user || '',
      panel_url: item.asset_meta?.panel_url || '',
      renewal_url: item.asset_meta?.renewal_url || '',
      purpose: item.asset_meta?.purpose || ''
    }
  };

  if (ddnsSummary !== undefined) {
    card.ddns = ddnsSummary;
  }

  return card;
}

async function loadLiveUpdatesForServers(env, serverIds, { bypassWorkerFreshness = false, now = Date.now() } = {}) {
  const normalizedIds = Array.from(new Set(
    (Array.isArray(serverIds) ? serverIds : [])
      .map(id => String(id || '').trim())
      .filter(Boolean)
  ));
  const merged = new Map();
  if (normalizedIds.length === 0) return merged;

  for (const update of getWorkerLatestReportUpdates(normalizedIds, now)) {
    if (!update?.serverId || !Array.isArray(update.samples) || update.samples.length === 0) continue;
    merged.set(String(update.serverId), update);
  }

  const idsForDo = bypassWorkerFreshness
    ? normalizedIds
    : normalizedIds.filter(id => {
        const cached = merged.get(id);
        return !cached || (now - Number(cached.reportTs || 0)) >= LIVE_WORKER_FRESH_MS;
      });

  if (idsForDo.length === 0 || !env?.METRICS_BROADCASTER) {
    return merged;
  }

  try {
    const stub = env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global'));
    for (let offset = 0; offset < idsForDo.length; offset += DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE) {
      const chunk = idsForDo.slice(offset, offset + DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE);
      const res = await stub.fetch('http://internal/latest-report-updates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverIds: chunk })
      });
      if (!res.ok) continue;
      const payload = await res.json();
      if (!Array.isArray(payload?.updates)) continue;
      for (const update of payload.updates) {
        if (!update?.serverId || !Array.isArray(update.samples) || update.samples.length === 0) continue;
        const sid = String(update.serverId);
        const existing = merged.get(sid);
        if (!existing || getLatestReportSampleTimestamp(update) > getLatestReportSampleTimestamp(existing)) {
          merged.set(sid, update);
        }
      }
    }
  } catch (_) {
    // 静默降级：保留 Worker 缓存与 D1 指标，不影响主响应
  }

  return merged;
}

function overlayLiveSampleOnMetrics(baseMetrics, liveUpdate) {
  if (!liveUpdate || !Array.isArray(liveUpdate.samples) || liveUpdate.samples.length === 0) {
    return baseMetrics;
  }

  let latestSample = null;
  let latestSampleTs = 0;
  for (const sample of liveUpdate.samples) {
    if (!sample || typeof sample !== 'object') continue;
    const rawData = sample.data || sample.payload || sample.metrics;
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) continue;
    const ts = normalizeLiveTimestampMs(
      sample.ts ?? sample.timestamp ?? rawData.sample_timestamp ?? rawData.last_updated ?? rawData.timestamp ?? liveUpdate.reportTs,
      0
    );
    if (ts >= latestSampleTs) {
      latestSampleTs = ts;
      latestSample = rawData;
    }
  }

  if (!latestSample || latestSampleTs <= 0) return baseMetrics;
  const baseTs = Number(baseMetrics?.timestamp || 0);
  if (latestSampleTs <= baseTs) return baseMetrics;

  const coerced = coerceNumericMetricFields(latestSample);
  const next = baseMetrics ? { ...baseMetrics } : {};

  for (const field of LIVE_OVERLAY_DYNAMIC_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(coerced, field) && coerced[field] !== undefined) {
      next[field] = coerced[field];
    }
  }
  if (Object.prototype.hasOwnProperty.call(coerced, 'load') && coerced.load !== undefined) {
    delete next.load;
    next.load_avg = String(coerced.load);
  } else if (Object.prototype.hasOwnProperty.call(coerced, 'load_avg') && coerced.load_avg !== undefined) {
    delete next.load;
    next.load_avg = String(coerced.load_avg);
  }
  next.timestamp = latestSampleTs;
  return next;
}

// ============================================================================
// 1. Overview & Fleet / Billing Summary
// ============================================================================

export async function getFleetOverview(env, principal, options = {}) {
  assertReadPermission(principal);
  await initDatabase(env.DB);

  const expiringWithinDays = Math.max(1, Math.min(365, Number(options.expiring_within_days) || 30));
  const includeDoHealth = options.include_do_health === true || options.include_do_health === 'true';

  const [servers, latestMetricsMap, assetMetaMap, sys] = await Promise.all([
    getAllServers(env.DB, true),
    getLatestMetricsForAllServers(env.DB),
    getAssetMetaMap(env.DB),
    loadSiteSettings(env.DB)
  ]);

  const globalTrafficThreshold = normalizePct(sys?.traffic_alert_threshold);
  const now = Date.now();

  let online = 0;
  let offline = 0;
  let hidden = 0;
  let cpuSum = 0;
  let ramPctSum = 0;
  let ramCount = 0;
  let diskPctSum = 0;
  let diskCount = 0;
  let netInBps = 0;
  let netOutBps = 0;

  const offlineServers = [];
  const highTrafficServers = [];
  const expiringServers = [];
  const billingByCurrency = {};
  const groupCounts = {};

  for (const server of servers) {
    const item = enrichServerItem(
      server,
      latestMetricsMap.get(server.id),
      assetMetaMap.get(String(server.id)),
      globalTrafficThreshold,
      now,
      sys
    );

    if (item.is_hidden === '1' || item.is_hidden === 1) hidden++;
    const groupName = item.server_group || 'Default';
    groupCounts[groupName] = (groupCounts[groupName] || 0) + 1;

    if (item.is_online) {
      online++;
      cpuSum += Number(item.cpu) || 0;
      netInBps += Number(item.net_in_speed) || 0;
      netOutBps += Number(item.net_out_speed) || 0;
      if (Number(item.ram_total) > 0) {
        ramPctSum += (Number(item.ram_used) / Number(item.ram_total)) * 100;
        ramCount++;
      }
      if (Number(item.disk_total) > 0) {
        diskPctSum += (Number(item.disk_used) / Number(item.disk_total)) * 100;
        diskCount++;
      }
    } else {
      offline++;
      offlineServers.push({
        id: item.id,
        name: item.name,
        server_group: item.server_group,
        last_updated: item.last_updated,
        provider: item.asset_meta?.provider || '',
        ssh_alias: item.asset_meta?.ssh_alias || ''
      });
    }

    if (item.traffic_alert_active || (item.traffic_used_percent !== null && item.traffic_used_percent >= 85)) {
      highTrafficServers.push({
        id: item.id,
        name: item.name,
        traffic_used_percent: item.traffic_used_percent,
        traffic_limit_gb: normalizeTrafficLimitGb(item.traffic_limit)
      });
    }

    if (item.days_until_expire !== null && item.days_until_expire <= expiringWithinDays) {
      expiringServers.push({
        id: item.id,
        name: item.name,
        expire_date: item.expire_date,
        days_until_expire: item.days_until_expire,
        auto_renewal: item.auto_renewal === '1' || item.auto_renewal === 1,
        price: item.price,
        currency: item.currency,
        billing_cycle: item.billing_cycle,
        renewal_url: item.asset_meta?.renewal_url || ''
      });
    }

    const numericPrice = Number.parseFloat(item.price);
    if (Number.isFinite(numericPrice) && numericPrice > 0) {
      const currency = item.currency || '¥';
      const cycleMonths = CYCLE_MONTHS[normalizeBillingCycle(item.billing_cycle)] || 1;
      const monthly = numericPrice / cycleMonths;
      if (!billingByCurrency[currency]) {
        billingByCurrency[currency] = { server_count: 0, monthly_cost: 0, annual_cost: 0 };
      }
      billingByCurrency[currency].server_count++;
      billingByCurrency[currency].monthly_cost += monthly;
      billingByCurrency[currency].annual_cost += monthly * 12;
    }
  }

  for (const bucket of Object.values(billingByCurrency)) {
    bucket.monthly_cost = Number(bucket.monthly_cost.toFixed(2));
    bucket.annual_cost = Number(bucket.annual_cost.toFixed(2));
  }

  expiringServers.sort((a, b) => a.days_until_expire - b.days_until_expire);
  highTrafficServers.sort((a, b) => (b.traffic_used_percent || 0) - (a.traffic_used_percent || 0));

  let doHealth = undefined;
  if (includeDoHealth) {
    if (!env.METRICS_BROADCASTER) {
      doHealth = { ok: false, reason: 'DO not bound' };
    } else {
      try {
        const stub = env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global'));
        const res = await stub.fetch('http://internal/health');
        doHealth = await res.json();
      } catch (e) {
        doHealth = { ok: false, reason: e?.message || String(e) };
      }
    }
  }

  const alertRules = normalizeResourceAlertRules(sys?.resource_alert_rules);

  return {
    timestamp: now,
    counts: {
      total: servers.length,
      online,
      offline,
      hidden
    },
    metrics_summary: {
      avg_cpu_percent: online > 0 ? Number((cpuSum / online).toFixed(2)) : 0,
      avg_ram_percent: ramCount > 0 ? Number((ramPctSum / ramCount).toFixed(2)) : 0,
      avg_disk_percent: diskCount > 0 ? Number((diskPctSum / diskCount).toFixed(2)) : 0,
      total_net_in_bps: Math.round(netInBps),
      total_net_out_bps: Math.round(netOutBps)
    },
    groups: groupCounts,
    billing_by_currency: billingByCurrency,
    alerts: {
      offline_notify_minutes: Number(normalizeTgNotify(sys?.tg_notify)) || 0,
      expire_reminder_days: Number(normalizeExpireReminder(sys?.expire_reminder)) || 0,
      traffic_alert_threshold_percent: globalTrafficThreshold,
      resource_alert_rules_count: alertRules.length
    },
    offline_servers: offlineServers,
    high_traffic_servers: highTrafficServers,
    expiring_servers: expiringServers,
    ...(doHealth !== undefined ? { durable_object_health: doHealth } : {})
  };
}

// ============================================================================
// 2. Server Assets CRUD, Partial Patch, Batch & Reorder
// ============================================================================

export async function listServersForHarness(env, principal, filters = {}) {
  assertReadPermission(principal);
  await initDatabase(env.DB);

  const refresh = isTruthyFlag(filters.refresh);
  const includeDdns = isTruthyFlag(filters.include_ddns);
  const live = isTruthyFlag(filters.live);
  const view = filters.view === 'card' ? 'card' : '';

  if (refresh) {
    clearServersListCache();
    clearLatestMetricsCache();
    invalidateAssetMetaCache(env.DB);
    invalidateDdnsCache(env.DB);
  }

  const [servers, latestMetricsMap, assetMetaMap, sys, ddnsMap] = await Promise.all([
    getAllServers(env.DB, true),
    getLatestMetricsForAllServers(env.DB),
    getAssetMetaMap(env.DB),
    loadSiteSettings(env.DB),
    includeDdns ? loadCachedDdnsMap(env.DB) : Promise.resolve(null)
  ]);

  const globalTrafficThreshold = normalizePct(sys?.traffic_alert_threshold);
  const now = Date.now();
  const liveUpdatesMap = live
    ? await loadLiveUpdatesForServers(
        env,
        servers.map(s => s.id).filter(Boolean),
        { bypassWorkerFreshness: refresh, now }
      )
    : null;

  const statusFilter = String(filters.status || 'all').trim().toLowerCase();
  const groupFilter = String(filters.group || '').trim().toLowerCase();
  const regionFilter = String(filters.region || '').trim().toUpperCase();
  const tagFilter = String(filters.tag || '').trim().toLowerCase();
  const providerFilter = String(filters.provider || '').trim().toLowerCase();
  const purposeFilter = String(filters.purpose || '').trim().toLowerCase();
  const searchFilter = String(filters.search || '').trim().toLowerCase();
  const expiringDays = filters.expiring_within_days !== undefined && filters.expiring_within_days !== ''
    ? Number(filters.expiring_within_days)
    : null;
  const compact = view !== 'card' && (filters.compact === true || filters.compact === 'true');

  const matched = [];
  for (const server of servers) {
    const baseMetrics = latestMetricsMap.get(server.id);
    const effectiveMetrics = liveUpdatesMap
      ? overlayLiveSampleOnMetrics(baseMetrics, liveUpdatesMap.get(String(server.id)))
      : baseMetrics;

    const enriched = enrichServerItem(
      server,
      effectiveMetrics,
      assetMetaMap.get(String(server.id)),
      globalTrafficThreshold,
      now,
      sys
    );

    const ddnsSummary = includeDdns
      ? buildDdnsSummaryForServer(ddnsMap?.get(String(server.id)), enriched)
      : undefined;

    if (statusFilter === 'online' && !enriched.is_online) continue;
    if (statusFilter === 'offline' && enriched.is_online) continue;
    if (groupFilter && String(enriched.server_group || '').toLowerCase() !== groupFilter) continue;
    if (regionFilter && String(enriched.region || '').toUpperCase() !== regionFilter) continue;
    if (tagFilter) {
      const serverTags = String(enriched.tags || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
      if (!serverTags.includes(tagFilter)) continue;
    }
    if (providerFilter && !String(enriched.asset_meta?.provider || '').toLowerCase().includes(providerFilter)) continue;
    if (purposeFilter && !String(enriched.asset_meta?.purpose || '').toLowerCase().includes(purposeFilter)) continue;
    if (expiringDays !== null && Number.isFinite(expiringDays)) {
      if (enriched.days_until_expire === null || enriched.days_until_expire > expiringDays) continue;
    }
    if (searchFilter) {
      const haystack = [
        enriched.id,
        enriched.name,
        enriched.server_group,
        enriched.region,
        enriched.tags,
        enriched.note,
        enriched.ip_v4_address,
        enriched.ip_v6_address,
        enriched.asset_meta?.provider,
        enriched.asset_meta?.instance_id,
        enriched.asset_meta?.ssh_alias,
        enriched.asset_meta?.ssh_host,
        enriched.asset_meta?.purpose,
        ...(ddnsSummary?.domains || [])
      ].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(searchFilter)) continue;
    }

    if (view === 'card') {
      matched.push(toCardServerItem(enriched, ddnsSummary));
    } else if (compact) {
      const compactItem = toCompactServerItem(enriched);
      if (ddnsSummary !== undefined) compactItem.ddns = ddnsSummary;
      matched.push(compactItem);
    } else {
      if (ddnsSummary !== undefined) enriched.ddns = ddnsSummary;
      matched.push(enriched);
    }
  }

  return {
    total: matched.length,
    compact,
    ...(view ? { view } : {}),
    servers: matched
  };
}

export async function getServerForHarness(env, principal, id, options = {}) {
  assertReadPermission(principal);
  if (!isValidUUID(id)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  await initDatabase(env.DB);

  const includeDdns = isTruthyFlag(options?.include_ddns);
  const [server, assetMeta, sys, ddnsConfig] = await Promise.all([
    getServerDetail(env.DB, id, true),
    getAssetMeta(env.DB, id),
    loadSiteSettings(env.DB),
    includeDdns ? findServerDdnsConfig(env.DB, id) : Promise.resolve(undefined)
  ]);

  if (!server) {
    throw new ServiceError('server_not_found', `Server ${id} not found`, 404);
  }

  const now = Date.now();
  const metricsCache = getLatestMetricsCache();
  const latestMetrics = (metricsCache.cache && (now - metricsCache.time) < metricsCache.ttl)
    ? metricsCache.cache.get(server.id)
    : await getLatestMetrics(env.DB, server.id, server);

  const enriched = enrichServerItem(
    server,
    latestMetrics,
    assetMeta,
    normalizePct(sys?.traffic_alert_threshold),
    now,
    sys
  );

  if (includeDdns) {
    enriched.ddns = buildDdnsDetailForServer(ddnsConfig, enriched);
  }

  return enriched;
}

function prepareServerUpdateStatement(db, nextRow) {
  return db.prepare(`
    UPDATE servers
    SET name = ?, server_group = ?, region = ?, tags = ?, note = ?,
        price = ?, billing_cycle = ?, auto_renewal = ?, currency = ?, expire_date = ?,
        traffic_limit = ?, traffic_calc_type = ?, "interface" = ?, reset_day = ?,
        collect_interval = ?, report_interval = ?, wss_report_interval = ?, connection_mode = ?, ping_mode = ?,
        auto_update = ?, custom_ct = ?, custom_cu = ?, custom_cm = ?, custom_bd = ?,
        node_1 = ?, node_2 = ?, node_3 = ?, node_4 = ?,
        rx_correction = ?, tx_correction = ?, offline_notify_disabled = ?, is_hidden = ?,
        traffic_alert_percent = ?, traffic_overage_action = ?, traffic_throttle_kbps = ?
    WHERE id = ?
  `).bind(
    nextRow.name,
    nextRow.server_group,
    nextRow.region,
    nextRow.tags,
    nextRow.note,
    nextRow.price,
    nextRow.billing_cycle,
    nextRow.auto_renewal,
    nextRow.currency,
    nextRow.expire_date,
    nextRow.traffic_limit,
    nextRow.traffic_calc_type,
    nextRow.interface,
    nextRow.reset_day,
    nextRow.collect_interval,
    nextRow.report_interval,
    nextRow.wss_report_interval,
    nextRow.connection_mode,
    nextRow.ping_mode,
    nextRow.auto_update,
    nextRow.custom_ct ?? '',
    nextRow.custom_cu ?? '',
    nextRow.custom_cm ?? '',
    nextRow.custom_bd ?? '',
    nextRow.node_1 ?? '',
    nextRow.node_2 ?? '',
    nextRow.node_3 ?? '',
    nextRow.node_4 ?? '',
    nextRow.rx_correction,
    nextRow.tx_correction,
    nextRow.offline_notify_disabled,
    nextRow.is_hidden,
    nextRow.traffic_alert_percent,
    nextRow.traffic_overage_action,
    nextRow.traffic_throttle_kbps,
    nextRow.id
  );
}

export async function createServerForHarness(env, ctx, principal, payload = {}, request = null) {
  assertMutatePermission(principal);
  await initDatabase(env.DB);

  const name = String(payload.name || 'New Server').trim();
  if (!name || name.length > 100) {
    throw new ServiceError('invalid_server_name', 'Server name must be 1..100 characters', 400);
  }
  const iface = normalizeNetworkInterfaceFieldValue(payload.interface);
  const group = String(payload.server_group || 'Default').trim().slice(0, 64) || 'Default';
  const region = normalizeServerRegion(payload.region);
  const id = crypto.randomUUID();

  // Validate optional asset_meta upfront before inserting the server row
  let validatedAssetMeta = null;
  if (payload.asset_meta !== undefined && payload.asset_meta !== null) {
    const metaRes = mergeAndValidateAssetMeta(null, payload.asset_meta);
    if (!metaRes.valid) {
      throw new ServiceError(metaRes.error, `Invalid asset_meta: ${metaRes.error}`, 400);
    }
    validatedAssetMeta = metaRes;
  }

  await runWithMissingColumnRetry(env.DB, () => insertServerWithPartition(env.DB, {
    id,
    name,
    group,
    region,
    iface
  }));

  const sys = await loadSiteSettings(env.DB);
  const insertedRow = await env.DB.prepare('SELECT * FROM servers WHERE id = ?').bind(id).first();
  if (!insertedRow) {
    throw new ServiceError('server_create_failed', 'Failed to allocate history partition or create server', 500);
  }

  const hasExtendedFields = Object.keys(payload).some(k => ![
    'name', 'server_group', 'region', 'interface', 'asset_meta', 'include_install_command', 'install_options'
  ].includes(k));

  if (hasExtendedFields || (validatedAssetMeta && !isAssetMetaEmpty(validatedAssetMeta.meta))) {
    const statements = [];
    if (hasExtendedFields) {
      const { nextRow } = buildValidatedServerRowUpdate(insertedRow, payload, sys);
      statements.push(prepareServerUpdateStatement(env.DB, nextRow));
    }
    if (validatedAssetMeta && !isAssetMetaEmpty(validatedAssetMeta.meta)) {
      await ensureHarnessTables(env.DB);
      statements.push(buildAssetMetaStatement(env.DB, id, validatedAssetMeta.meta, validatedAssetMeta.extraJson));
    }
    if (statements.length > 0) {
      await runWithMissingColumnRetry(env.DB, () => env.DB.batch(statements));
      invalidateAssetMetaCache(env.DB);
    }
  }

  clearServersListCache();
  await auditMutation(env.DB, principal, {
    action: 'server.create',
    targetType: 'server',
    targetId: id,
    summary: `Created server "${name}" (${group})`
  });

  const server = await getServerForHarness(env, principal, id);
  const result = { server };

  if (payload.include_install_command === true || (payload.install_options && typeof payload.install_options === 'object')) {
    const cmdRes = await generateProbeCommandForHarness(env, principal, {
      ...(payload.install_options || {}),
      mode: 'install',
      server_id: id,
      _skipAudit: true
    }, request);
    result.install_command = cmdRes;
  }

  return result;
}

export async function patchServerForHarness(env, ctx, principal, id, patch = {}) {
  assertMutatePermission(principal);
  if (!isValidUUID(id)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ServiceError('invalid_payload', 'Patch body must be a JSON object', 400);
  }

  await initDatabase(env.DB);
  const existingRow = await env.DB.prepare('SELECT * FROM servers WHERE id = ?').bind(id).first();
  if (!existingRow) {
    throw new ServiceError('server_not_found', `Server ${id} not found`, 404);
  }

  const sys = await loadSiteSettings(env.DB);
  const { nextRow } = buildValidatedServerRowUpdate(existingRow, patch, sys);
  const { statement, agentConfigChanged } = preparePartialUpdate(env.DB, existingRow, nextRow, patch, sys);
  const statements = statement ? [statement] : [];

  if (patch.asset_meta !== undefined) {
    const existingMeta = await getAssetMeta(env.DB, id);
    const mergedMeta = mergeAndValidateAssetMeta(existingMeta, patch.asset_meta);
    if (!mergedMeta.valid) {
      throw new ServiceError(mergedMeta.error, `Invalid asset_meta: ${mergedMeta.error}`, 400);
    }
    if (!isAssetMetaEmpty(mergedMeta.meta) || !isAssetMetaEmpty(existingMeta)) {
      await ensureHarnessTables(env.DB);
      statements.push(buildAssetMetaStatement(env.DB, id, mergedMeta.meta, mergedMeta.extraJson));
    }
  }

  if (statements.length) await runWithMissingColumnRetry(env.DB, () => env.DB.batch(statements));
  clearServersListCache();
  if (patch.asset_meta !== undefined) {
    invalidateAssetMetaCache(env.DB);
  }

  if (agentConfigChanged) {
    scheduleAgentConfigChanged(env, ctx, id);
  }

  await auditMutation(env.DB, principal, {
    action: 'server.patch',
    targetType: 'server',
    targetId: id,
    summary: `Updated server "${nextRow.name}" (fields: ${Object.keys(patch).join(', ')})`
  });

  return await getServerForHarness(env, principal, id);
}

export async function batchPatchServersForHarness(env, ctx, principal, payload = {}) {
  assertMutatePermission(principal);
  const ids = Array.isArray(payload.ids) ? [...new Set(payload.ids.map(v => String(v || '').trim()))] : [];
  if (ids.length === 0) {
    throw new ServiceError('missing_server_ids', 'ids must be a non-empty array of server UUIDs', 400);
  }
  for (const id of ids) {
    if (!isValidUUID(id)) {
      throw new ServiceError('invalid_server_id', `Invalid server UUID: ${id}`, 400);
    }
  }

  const patch = payload.patch && typeof payload.patch === 'object' && !Array.isArray(payload.patch)
    ? { ...payload.patch }
    : {};
  if (payload.add_tags !== undefined) patch.add_tags = payload.add_tags;
  if (payload.remove_tags !== undefined) patch.remove_tags = payload.remove_tags;
  if (payload.asset_meta !== undefined) patch.asset_meta = payload.asset_meta;

  delete patch.id;
  delete patch.name; // Prevent accidentally naming all servers identically in batch patch

  if (Object.keys(patch).length === 0) {
    throw new ServiceError('empty_patch', 'No fields provided in patch', 400);
  }

  await initDatabase(env.DB);
  const result = await applyServerPatches(env, ctx, ids, patch, await loadSiteSettings(env.DB));
  const updatedIds = result.updated_ids;

  await auditMutation(env.DB, principal, {
    action: 'server.batch_patch',
    targetType: 'server',
    targetId: `${updatedIds.length}_servers`,
    summary: `Batch updated ${updatedIds.length} servers (fields: ${Object.keys(patch).join(', ')})`
  });

  return result;
}

export async function reorderServersForHarness(env, principal, payload = {}) {
  assertMutatePermission(principal);
  const inputIds = Array.isArray(payload.ids || payload.orders)
    ? [...new Set((payload.ids || payload.orders).map(v => String(v || '').trim()))]
    : [];
  if (inputIds.length === 0) {
    throw new ServiceError('missing_sort_ids', 'ids array is required', 400);
  }
  for (const id of inputIds) {
    if (!isValidUUID(id)) {
      throw new ServiceError('invalid_server_id', `Invalid server UUID: ${id}`, 400);
    }
  }

  await initDatabase(env.DB);
  const { results: allServers } = await env.DB.prepare('SELECT id, sort_order FROM servers ORDER BY sort_order ASC').all();
  const existingOrderedIds = allServers.map(s => String(s.id));
  const existingSet = new Set(existingOrderedIds);

  const finalOrder = [
    ...inputIds.filter(id => existingSet.has(id)),
    ...existingOrderedIds.filter(id => !inputIds.includes(id))
  ];

  const changedCount = await saveChangedOrder(env.DB, finalOrder, allServers);

  await auditMutation(env.DB, principal, {
    action: 'server.reorder',
    targetType: 'server',
    targetId: `${finalOrder.length}_servers`,
    summary: `Reordered ${finalOrder.length} servers`
  });

  return { ordered_ids: finalOrder, changed_count: changedCount };
}

export async function deleteServerForHarness(env, principal, id, { confirm } = {}) {
  assertMutatePermission(principal);
  if (!isValidUUID(id)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  assertConfirmed(confirm, 'delete_server');

  await initDatabase(env.DB);
  const existing = await getServerDetail(env.DB, id, true);
  if (!existing) {
    throw new ServiceError('server_not_found', `Server ${id} not found`, 404);
  }

  const affected = await deleteServers(env.DB, [id]);
  await auditMutation(env.DB, principal, {
    action: 'server.delete',
    targetType: 'server',
    targetId: id,
    summary: `Deleted server "${existing.name || id}"`
  });

  return { affected, deleted: true, id, name: existing.name || '' };
}

export async function batchDeleteServersForHarness(env, principal, { ids, confirm } = {}) {
  assertMutatePermission(principal);
  assertConfirmed(confirm, 'batch_delete_servers');

  const cleanIds = Array.isArray(ids) ? [...new Set(ids.map(v => String(v || '').trim()))] : [];
  if (cleanIds.length === 0) {
    throw new ServiceError('missing_server_ids', 'ids must be a non-empty array', 400);
  }
  for (const id of cleanIds) {
    if (!isValidUUID(id)) {
      throw new ServiceError('invalid_server_id', `Invalid server UUID: ${id}`, 400);
    }
  }

  await initDatabase(env.DB);
  const affected = await deleteServers(env.DB, cleanIds);
  await auditMutation(env.DB, principal, {
    action: 'server.batch_delete',
    targetType: 'server',
    targetId: `${cleanIds.length}_servers`,
    summary: `Batch deleted ${cleanIds.length} servers`
  });

  return { affected, deleted_count: cleanIds.length, deleted_ids: cleanIds };
}

// ============================================================================
// 3. Server Metrics History & Probe Command Generation
// ============================================================================

export async function queryServerHistoryForHarness(env, principal, id, { hours = 24, metrics = 'all' } = {}) {
  assertReadPermission(principal);
  if (!isValidUUID(id)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  const numericHours = Number(hours);
  if (!ALLOWED_HISTORY_HOURS.includes(numericHours)) {
    throw new ServiceError(
      'invalid_hours',
      `hours must be one of: ${ALLOWED_HISTORY_HOURS.join(', ')}`,
      400
    );
  }

  await initDatabase(env.DB);
  const [server, sys] = await Promise.all([
    getServerDetail(env.DB, id, true),
    loadSiteSettings(env.DB)
  ]);
  if (!server) {
    throw new ServiceError('server_not_found', `Server ${id} not found`, 404);
  }

  let selectedColumns;
  const rawMetrics = Array.isArray(metrics) ? metrics.join(',') : String(metrics || 'all').trim();
  if (!rawMetrics || rawMetrics === 'all') {
    selectedColumns = HISTORY_ALL_QUERY_COLUMNS;
  } else {
    const colSet = new Set();
    for (const token of rawMetrics.split(',').map(s => s.trim()).filter(Boolean)) {
      if (HISTORY_METRIC_GROUPS[token]) {
        for (const col of HISTORY_METRIC_GROUPS[token]) colSet.add(col);
      } else if (HISTORY_ALL_QUERY_COLUMNS.includes(token)) {
        colSet.add(token);
      } else {
        throw new ServiceError('invalid_metric_selector', `Unknown metric column or group: "${token}"`, 400);
      }
    }
    selectedColumns = [...colSet];
  }

  const longHistoryPoints = numericHours > 1
    ? Number(normalizeLongHistoryPoints(sys?.long_history_points))
    : undefined;

  const points = await getMetricsHistory(
    env.DB,
    id,
    numericHours,
    selectedColumns.join(', '),
    server,
    longHistoryPoints
  );

  return {
    server_id: id,
    server_name: server.name,
    hours: numericHours,
    count: points.length,
    points
  };
}

export async function generateProbeCommandForHarness(env, principal, options = {}, request = null) {
  assertMutatePermission(principal);
  await initDatabase(env.DB);

  const mode = String(options.mode || 'install').trim().toLowerCase();
  const targetOs = String(options.target_os || options.targetOs || 'linux').trim().toLowerCase();
  if (!['linux', 'docker', 'windows', 'mac'].includes(targetOs)) {
    throw new ServiceError('invalid_target_os', 'target_os must be linux, docker, windows, or mac', 400);
  }

  const installMode = String(options.install_mode || options.installMode || 'current-user').trim();
  if (!['current-user', 'cfsm-user'].includes(installMode)) {
    throw new ServiceError('invalid_install_mode', 'install_mode must be current-user or cfsm-user', 400);
  }

  let host = String(options.host || '').trim().replace(/\/+$/, '');
  if (host) {
    try {
      const parsed = new URL(host);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('bad protocol');
      }
      host = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch (_) {
      throw new ServiceError('invalid_host', 'host must be a valid http(s) URL', 400);
    }
  } else if (request?.url) {
    host = new URL(request.url).origin;
  }

  const sys = await loadSiteSettings(env.DB);
  const ua = sys?.ua && sys.ua !== 'cfsm' ? sys.ua : '';
  const ghProxy = String(options.gh_proxy || options.ghProxy || '').trim();
  const version = String(options.version || '').trim();
  const instance = String(options.instance || '').trim();

  if (mode === 'uninstall') {
    const serverId = String(options.server_id || options.serverId || '').trim();
    const command = buildUninstallCommand({
      host,
      targetOs: targetOs === 'docker' ? 'linux' : targetOs,
      version: 'go',
      ghProxy,
      installMode,
      instance,
      all: Boolean(options.all),
      trans: INSTALL_TRANS_FALLBACK
    });
    if (!options._skipAudit) {
      await auditMutation(env.DB, principal, {
        action: 'agent_command.generate',
        targetType: serverId ? 'server' : 'agent_command',
        targetId: serverId || 'uninstall',
        summary: `Generated probe uninstall command (os=${targetOs}, install_mode=${installMode})`
      });
    }
    return { mode, target_os: targetOs, host, command };
  }

  if (mode === 'auto_discovery') {
    const command = buildAutoDiscoveryInstallCommand({
      host,
      reportUrl: buildReportUrl(host, sys),
      targetOs: targetOs === 'docker' ? 'linux' : targetOs,
      installMode,
      ghProxy,
      name: String(options.name || '').trim(),
      instance,
      version,
      autoUpdate: Boolean(options.auto_update ?? options.autoUpdate),
      secret: env.API_SECRET,
      ua,
      trans: INSTALL_TRANS_FALLBACK
    });
    if (!options._skipAudit) {
      await auditMutation(env.DB, principal, {
        action: 'agent_command.auto_discovery',
        targetType: 'agent_command',
        targetId: 'auto_discovery',
        summary: `Generated auto-discovery probe command (os=${targetOs}, install_mode=${installMode})`
      });
    }
    return {
      mode,
      target_os: targetOs,
      auto_discovery_enabled: sys?.auto_discovery === 'true',
      host,
      command
    };
  }

  if (mode !== 'install') {
    throw new ServiceError('invalid_command_mode', 'mode must be install, uninstall, or auto_discovery', 400);
  }

  const serverId = String(options.server_id || options.serverId || '').trim();
  if (!isValidUUID(serverId)) {
    throw new ServiceError('invalid_server_id', 'Valid server_id UUID is required for mode="install"', 400);
  }
  const server = await getServerDetail(env.DB, serverId, true);
  if (!server) {
    throw new ServiceError('server_not_found', `Server ${serverId} not found`, 404);
  }

  const autoUpdate = options.auto_update !== undefined
    ? Boolean(options.auto_update)
    : (server.auto_update === '1' || server.auto_update === 1);

  const command = buildCustomInstallCommand({
    host,
    reportUrl: buildReportUrl(host, sys),
    targetOs,
    installMode,
    ghProxy,
    version,
    instance,
    autoUpdate,
    serverId,
    secret: env.API_SECRET,
    ua,
    trans: INSTALL_TRANS_FALLBACK
  });

  if (!options._skipAudit) {
    await auditMutation(env.DB, principal, {
      action: 'agent_command.generate',
      targetType: 'server',
      targetId: serverId,
      summary: `Generated probe install command for "${server.name || serverId}" (os=${targetOs}, install_mode=${installMode})`
    });
  }

  return {
    mode,
    server_id: serverId,
    server_name: server.name,
    target_os: targetOs,
    install_mode: installMode,
    host,
    command
  };
}

// ============================================================================
// 4. Settings, Notifications, Usage, Themes, Backup & Maintenance
// ============================================================================

export async function getSettingsForHarness(env, principal, { includeSecrets = false } = {}) {
  assertReadPermission(principal);
  const wantSecrets = includeSecrets === true || includeSecrets === 'true';
  if (wantSecrets && !principal.canMutate) {
    throw new ServiceError('insufficient_scope', 'include_secrets=true requires a token with "full" scope', 403);
  }

  await initDatabase(env.DB);
  const full = await loadSettings(env.DB);
  const { password, jwt_secret, ...rest } = full || {};

  const settings = {
    ...rest,
    password_configured: Boolean(String(password || '').trim())
  };

  if (!wantSecrets) {
    for (const key of ['agent_report_host', 'agent_report_path']) {
      settings[key + '_configured'] = Boolean(settings[key]);
      delete settings[key];
    }
    for (const key of SECRET_SETTING_FIELDS) {
      if (settings[key] && String(settings[key]).trim().length > 0) {
        settings[key] = '***configured***';
      }
    }
  }

  return {
    settings,
    api_secret: wantSecrets ? env.API_SECRET : '***configured***',
    secrets_masked: !wantSecrets
  };
}

export async function patchSettingsForHarness(env, ctx, principal, patchInput = {}, request = null) {
  assertMutatePermission(principal);
  if (!patchInput || typeof patchInput !== 'object' || Array.isArray(patchInput)) {
    throw new ServiceError('invalid_payload', 'Settings patch must be a JSON object', 400);
  }

  const patch = patchInput.settings && typeof patchInput.settings === 'object' && !Array.isArray(patchInput.settings)
    ? patchInput.settings
    : patchInput;

  let report;
  try {
    report = normalizeReportSettings(patch, request ? new URL(request.url).hostname : '');
  } catch (e) {
    throw new ServiceError('invalid_report_settings', e.message, 400);
  }

  let security;
  try {
    security = normalizeSecuritySettings(patch);
  } catch (e) {
    throw new ServiceError('invalid_security_settings', e.message, 400);
  }

  // Enforce credential isolation for API tokens & env keys
  if (!principal.canManageCredentials) {
    for (const forbidden of CREDENTIAL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(patch, forbidden)) {
        throw new ServiceError(
          'credential_modification_forbidden',
          `API tokens cannot modify administrator credential field "${forbidden}"`,
          403
        );
      }
    }
  }

  await initDatabase(env.DB);
  const sys = await loadSettings(env.DB);

  let normalizedThemeUrl;
  if (patch.theme_url !== undefined) {
    normalizedThemeUrl = normalizeThemeUrl(patch.theme_url);
    if (normalizedThemeUrl === null) {
      throw new ServiceError('invalid_theme_url', 'Invalid GitHub theme_url format', 400);
    }
    if (normalizedThemeUrl && !await validateThemeUrlAvailable(normalizedThemeUrl)) {
      throw new ServiceError('theme_url_unreachable', 'Provided theme_url index.html is unreachable', 400);
    }
  }

  const nextTurnstileEnabled = patch.turnstile_enabled !== undefined
    ? normalizeBooleanSetting(patch.turnstile_enabled) === 'true'
    : (sys.turnstile_enabled === 'true');
  const nextTurnstileLoginEnabled = patch.turnstile_login_enabled !== undefined
    ? normalizeBooleanSetting(patch.turnstile_login_enabled) === 'true'
    : (sys.turnstile_login_enabled === 'true');

  if (nextTurnstileEnabled || nextTurnstileLoginEnabled) {
    const effSiteKey = patch.turnstile_site_key !== undefined ? patch.turnstile_site_key : sys.turnstile_site_key;
    const effSecretKey = patch.turnstile_secret_key !== undefined ? patch.turnstile_secret_key : sys.turnstile_secret_key;
    if (!effSiteKey || !String(effSiteKey).trim()) {
      throw new ServiceError('turnstile_site_key_required', 'turnstile_site_key is required when Turnstile is enabled', 400);
    }
    if (!effSecretKey || !String(effSecretKey).trim()) {
      throw new ServiceError('turnstile_secret_key_required', 'turnstile_secret_key is required when Turnstile is enabled', 400);
    }
  }

  const hasResourceAlertRulesInput = patch.resource_alert_rules !== undefined;
  const tgNotify = patch.tg_notify !== undefined ? normalizeTgNotify(patch.tg_notify) : normalizeTgNotify(sys.tg_notify);
  const expireReminder = patch.expire_reminder !== undefined
    ? normalizeExpireReminder(patch.expire_reminder)
    : normalizeExpireReminder(sys.expire_reminder);
  const normalizedResourceAlertRules = hasResourceAlertRulesInput
    ? normalizeResourceAlertRules(patch.resource_alert_rules)
    : normalizeResourceAlertRules(sys.resource_alert_rules);
  const resourceAlertEnabled = normalizedResourceAlertRules.length > 0;

  if (tgNotify !== '0' || expireReminder !== '0' || resourceAlertEnabled) {
    const webhookEnabled = patch.notification_webhook_enabled !== undefined
      ? normalizeBooleanSetting(patch.notification_webhook_enabled) === 'true'
      : normalizeBooleanSetting(sys.notification_webhook_enabled) === 'true';
    const effectiveWebhookUrl = patch.notification_webhook_url !== undefined
      ? patch.notification_webhook_url
      : sys.notification_webhook_url;
    const effectiveTgBotToken = patch.tg_bot_token !== undefined ? patch.tg_bot_token : sys.tg_bot_token;

    if (webhookEnabled) {
      if (!effectiveWebhookUrl || !String(effectiveWebhookUrl).trim()) {
        throw new ServiceError('webhook_url_required', 'notification_webhook_url is required when webhook alerts are enabled', 400);
      }
    } else if (!isSmtpNotificationTarget(effectiveTgBotToken) && (!effectiveTgBotToken || !String(effectiveTgBotToken).trim())) {
      throw new ServiceError('tg_bot_token_required', 'tg_bot_token (or smtp:// target) is required when alerts are enabled', 400);
    }
  }

  const pingNodes = normalizePingNodeFields(patch);
  if (!pingNodes.valid) {
    throw new ServiceError('invalid_ping_node', `Invalid ping node in field "${pingNodes.field}"`, 400);
  }

  let normalizedUserAgent;
  if (patch.ua !== undefined) {
    const uaRes = validateUserAgent(patch.ua);
    if (!uaRes.valid) {
      throw new ServiceError('invalid_user_agent', 'Invalid custom User-Agent characters or length', 400);
    }
    normalizedUserAgent = uaRes.value;
  }

  let normalizedAppPassword;
  if (patch.app_password !== undefined) {
    const appPwdRes = validateAppPassword(patch.app_password);
    if (!appPwdRes.valid) {
      throw new ServiceError('invalid_app_password', 'app_password must be empty or 16..32 visible ASCII characters', 400);
    }
    normalizedAppPassword = appPwdRes.value;
  }

  let normalizedAdminTheme;
  if (patch.admin_theme !== undefined) {
    normalizedAdminTheme = validateAdminTheme(patch.admin_theme);
    if (normalizedAdminTheme === null) {
      throw new ServiceError('invalid_admin_theme', 'admin_theme must be "builtin", "follow", or a valid GitHub tree theme URL', 400);
    }
  }

  let normalizedCfDnsToken;
  if (patch.cf_dns_token !== undefined) {
    const cleanedToken = String(patch.cf_dns_token ?? '').trim();
    if (cleanedToken && (/[\u0000-\u0020\u007f]/.test(cleanedToken) || cleanedToken.length > 256)) {
      throw new ServiceError('invalid_cf_dns_token', 'cf_dns_token must not contain whitespace/control characters and must be <= 256 chars', 400);
    }
    normalizedCfDnsToken = cleanedToken;
  }

  let normalizedCfDnsZoneId;
  if (patch.cf_dns_zone_id !== undefined) {
    const cleanedZoneId = String(patch.cf_dns_zone_id ?? '').trim();
    if (cleanedZoneId && !/^[A-Za-z0-9_-]{1,64}$/.test(cleanedZoneId)) {
      throw new ServiceError('invalid_cf_dns_zone_id', 'cf_dns_zone_id must be empty or 1..64 alphanumeric/underscore/hyphen characters', 400);
    }
    normalizedCfDnsZoneId = cleanedZoneId;
  }

  // Appearance partial merge
  const appearanceUpdates = {};
  const nestedThemeOpts = patch.appearance_options?.theme_options ?? patch.theme_options;
  for (const field of APPEARANCE_FIELDS) {
    if (field === 'theme_options') {
      if (nestedThemeOpts !== undefined) {
        if (!isValidThemeOptions(nestedThemeOpts)) {
          throw new ServiceError('invalid_theme_options', 'theme_options must be a plain JSON object', 400);
        }
        appearanceUpdates.theme_options = nestedThemeOpts;
      }
      continue;
    }
    if (patch[field] !== undefined) {
      if (field === 'csp_static' || field === 'csp_api') {
        appearanceUpdates[field] = sanitizeCspDomains(patch[field]);
      } else if (field === 'csp_frame_ancestors' || field === 'csp_admin_frame_ancestors') {
        appearanceUpdates[field] = parseFrameAncestorOrigins(patch[field]).join(',');
      } else if (field === 'preferred_theme') {
        appearanceUpdates[field] = normalizePreferredTheme(patch[field]);
      } else if (field === 'default_language') {
        appearanceUpdates[field] = normalizeDefaultLanguage(patch[field]);
      } else if (field === 'admin_theme') {
        appearanceUpdates[field] = normalizedAdminTheme;
      } else {
        appearanceUpdates[field] = patch[field];
      }
    }
  }

  // Site partial merge
  const siteUpdates = {};
  for (const field of SITE_FIELDS) {
    if (REPORT_FIELDS.includes(field)) continue;
    if (patch[field] === undefined) continue;
    if (field === 'password') {
      if (patch.password && String(patch.password).length > 0) {
        siteUpdates.password = await hashPassword(patch.password);
      }
    } else if (PING_NODE_FIELDS.includes(field)) {
      siteUpdates[field] = pingNodes.values[field];
    } else if (field === 'tg_notify') {
      siteUpdates.tg_notify = tgNotify;
    } else if (field === 'expire_reminder') {
      siteUpdates.expire_reminder = expireReminder;
    } else if (field === 'long_history_points') {
      siteUpdates.long_history_points = normalizeLongHistoryPoints(patch[field]);
    } else if (field === 'frontend_ws_timeout_minutes') {
      siteUpdates.frontend_ws_timeout_minutes = normalizeFrontendWsTimeoutMinutes(patch[field]);
    } else if (field === 'resource_alert_rules') {
      siteUpdates.resource_alert_rules = normalizedResourceAlertRules;
    } else if (['wss_report_enabled', 'auto_discovery', 'show_three_net_details', 'notification_webhook_enabled', 'is_public', 'show_price', 'show_expire', 'show_tf', 'turnstile_enabled', 'turnstile_login_enabled', 'cf_dns_enabled', 'cf_dns_reuse_cf_token', 'cf_dns_notify'].includes(field)) {
      siteUpdates[field] = normalizeBooleanSetting(patch[field]);
    } else if (field === 'cf_dns_token') {
      siteUpdates.cf_dns_token = normalizedCfDnsToken;
    } else if (field === 'cf_dns_zone_id') {
      siteUpdates.cf_dns_zone_id = normalizedCfDnsZoneId;
    } else if (field === 'wss_report_hours') {
      siteUpdates.wss_report_hours = normalizeWssReportHours(patch[field]);
    } else if (field === 'notification_timezone') {
      siteUpdates.notification_timezone = normalizeNotificationTimezone(patch[field]);
    } else if (field === 'notification_language') {
      siteUpdates.notification_language = normalizeNotificationLanguage(patch[field]);
    } else if (field === 'expire_notification_time') {
      siteUpdates.expire_notification_time = normalizeExpireNotificationTime(patch[field]);
    } else if (field === 'notification_webhook_method') {
      siteUpdates.notification_webhook_method = normalizeNotificationWebhookMethod(patch[field]);
    } else if (field === 'notification_webhook_format') {
      siteUpdates.notification_webhook_format = normalizeNotificationWebhookFormat(patch[field]);
    } else if (field === 'notification_webhook_headers') {
      siteUpdates.notification_webhook_headers = normalizeNotificationWebhookHeaders(patch[field]);
    } else if (field === 'notification_webhook_body') {
      siteUpdates.notification_webhook_body = normalizeNotificationWebhookBody(patch[field]);
    } else if (field === 'notification_template') {
      siteUpdates.notification_template = normalizeNotificationTemplate(patch[field]);
    } else if (field === 'theme_url') {
      siteUpdates.theme_url = normalizedThemeUrl;
    } else if (field === 'ua') {
      siteUpdates.ua = normalizedUserAgent;
    } else if (field === 'app_password') {
      siteUpdates.app_password = normalizedAppPassword;
    } else {
      siteUpdates[field] = patch[field];
    }
  }

  Object.assign(siteUpdates, report, security);

  const updatedKeys = [...Object.keys(appearanceUpdates), ...Object.keys(siteUpdates)];
  if (updatedKeys.length === 0) {
    throw new ServiceError('empty_patch', 'No recognized settings fields provided', 400);
  }

  if (Object.keys(appearanceUpdates).length > 0) {
    if (Object.keys(appearanceUpdates).length === 1 && appearanceUpdates.theme_options !== undefined) {
      await saveThemeOptions(env.DB, appearanceUpdates.theme_options);
    } else {
      await saveAppearanceOptions(env.DB, appearanceUpdates);
    }
  }

  if (Object.keys(siteUpdates).length > 0) {
    const savedSite = await saveSiteOptions(env.DB, siteUpdates);
    await syncShieldSettings(env, savedSite, siteUpdates, sys);
    try {
      await addServerColumns(env.DB);
    } catch (_) {}
  }

  if (hasResourceAlertRulesInput && !resourceAlertEnabled) {
    await clearResourceAlertState(env.DB);
  }

  if (hasWssScheduleChange(sys, siteUpdates)) {
    scheduleAgentReportModeChanged(env, ctx);
  }

  await auditMutation(env.DB, principal, {
    action: 'settings.patch',
    targetType: 'settings',
    targetId: 'global',
    summary: `Updated settings: ${updatedKeys.join(', ')}`
  });

  return {
    updated_fields: updatedKeys,
    ...(await getSettingsForHarness(env, principal, { includeSecrets: false }))
  };
}

export async function sendTestNotificationForHarness(env, principal, overrides = {}) {
  assertMutatePermission(principal);
  await initDatabase(env.DB);
  const sys = await loadSiteSettings(env.DB);

  const effective = {
    tg_bot_token: overrides.tg_bot_token ?? sys.tg_bot_token ?? '',
    tg_chat_id: overrides.tg_chat_id ?? sys.tg_chat_id ?? '',
    notification_webhook_enabled: normalizeBooleanSetting(overrides.notification_webhook_enabled ?? sys.notification_webhook_enabled),
    notification_webhook_url: overrides.notification_webhook_url ?? sys.notification_webhook_url ?? '',
    notification_webhook_method: normalizeNotificationWebhookMethod(overrides.notification_webhook_method ?? sys.notification_webhook_method),
    notification_webhook_format: normalizeNotificationWebhookFormat(overrides.notification_webhook_format ?? sys.notification_webhook_format),
    notification_webhook_headers: normalizeNotificationWebhookHeaders(overrides.notification_webhook_headers ?? sys.notification_webhook_headers),
    notification_webhook_body: normalizeNotificationWebhookBody(overrides.notification_webhook_body ?? sys.notification_webhook_body),
    notification_template: normalizeNotificationTemplate(overrides.notification_template ?? sys.notification_template),
    notification_timezone: normalizeNotificationTimezone(overrides.notification_timezone ?? sys.notification_timezone),
    notification_language: normalizeNotificationLanguage(overrides.notification_language ?? sys.notification_language),
    expire_notification_time: normalizeExpireNotificationTime(overrides.expire_notification_time ?? sys.expire_notification_time)
  };

  if (effective.notification_webhook_enabled === 'true') {
    if (!String(effective.notification_webhook_url).trim()) {
      throw new ServiceError('webhook_url_required', 'notification_webhook_url is not configured', 400);
    }
  } else if (!isSmtpNotificationTarget(effective.tg_bot_token) && !String(effective.tg_bot_token).trim()) {
    throw new ServiceError('tg_bot_token_required', 'tg_bot_token or smtp:// target is not configured', 400);
  }

  const messages = getNotificationMessages({ notification_language: effective.notification_language });
  const err = await sendNotification(effective, messages.testMessage, {
    event: messages.events.test,
    emoji: '✅',
    clients: ['CF Server Monitor'],
    count: 1,
    message: messages.testMessage
  });

  if (err) {
    throw new ServiceError('notification_failed', `Test notification failed: ${err}`, 502);
  }

  await auditMutation(env.DB, principal, {
    action: 'notification.test',
    targetType: 'notification',
    targetId: 'global',
    summary: 'Triggered test notification'
  });

  return { sent: true };
}

export async function getCloudflareUsageForHarness(env, principal, overrides = {}) {
  assertReadPermission(principal);
  await initDatabase(env.DB);
  const sys = await loadSiteSettings(env.DB);
  const token = String(overrides.cloudflare_token ?? sys?.cloudflare_token ?? '').trim();
  const accountId = String(overrides.cloudflare_account_id ?? sys?.cloudflare_account_id ?? '').trim();

  try {
    const usage = await getD1DailyUsage(token, accountId);
    return { usage };
  } catch (e) {
    throw new ServiceError('usage_query_failed', e?.message || 'Failed to query Cloudflare usage', 400);
  }
}

export async function listThemesForHarness(principal) {
  assertReadPermission(principal);
  const res = await handleTheme();
  if (!res.ok) {
    throw new ServiceError('theme_store_unavailable', res.error || 'Failed to fetch theme store', 502);
  }
  return {
    cached: Boolean(res.cached),
    theme_store: res.themeStore
  };
}

export async function exportBackupForHarness(env, principal) {
  assertMutatePermission(principal);
  await initDatabase(env.DB);

  const serversRes = await env.DB.prepare('SELECT * FROM servers ORDER BY sort_order ASC').all();
  const servers = serversRes?.results || [];
  const [siteSettings, appearanceSettings, assetMeta] = await Promise.all([
    loadSiteSettings(env.DB),
    loadAppearanceOptions(env.DB),
    exportAllAssetMeta(env.DB, servers.map(s => s.id))
  ]);

  const site = {};
  for (const field of IMPORTABLE_SITE_FIELDS) {
    if (siteSettings[field] !== undefined) site[field] = siteSettings[field];
  }
  const appearance = {};
  for (const field of IMPORTABLE_APPEARANCE_FIELDS) {
    if (appearanceSettings[field] !== undefined) appearance[field] = appearanceSettings[field];
  }

  await auditMutation(env.DB, principal, {
    action: 'backup.export',
    targetType: 'backup',
    targetId: 'global',
    summary: `Exported backup (${servers.length} servers, ${Object.keys(assetMeta).length} asset_meta)`
  });

  return {
    exported_at: Date.now(),
    servers,
    asset_meta: assetMeta,
    settings: { site, appearance }
  };
}

export async function importBackupForHarness(env, ctx, principal, payload = {}) {
  assertMutatePermission(principal);
  const importServers = Array.isArray(payload.servers) ? payload.servers : [];
  const importSettings = payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)
    ? payload.settings
    : null;
  const importAssetMeta = payload.asset_meta && typeof payload.asset_meta === 'object' && !Array.isArray(payload.asset_meta)
    ? payload.asset_meta
    : {};
  const upsert = payload.upsert === true || payload.upsert === 'true';

  if (importServers.length === 0 && !importSettings && Object.keys(importAssetMeta).length === 0) {
    throw new ServiceError('empty_backup', 'Backup payload contains no servers, settings, or asset_meta', 400);
  }

  await initDatabase(env.DB);
  const sys = await loadSiteSettings(env.DB);

  if (importServers.length > 0) {
    try {
      await addServerColumns(env.DB);
    } catch (_) {}
  }

  const existingRes = importServers.length > 0
    ? await env.DB.prepare('SELECT * FROM servers').all()
    : { results: [] };
  const existingMap = new Map((existingRes.results || []).map(r => [String(r.id), r]));

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const skippedIds = [];
  const updateStatements = [];

  for (const server of importServers) {
    if (!server || typeof server !== 'object' || Array.isArray(server) || !isValidUUID(server.id)) {
      skipped++;
      skippedIds.push(server?.id || '(invalid)');
      continue;
    }

    const id = String(server.id);
    if (existingMap.has(id)) {
      if (!upsert) {
        skipped++;
        skippedIds.push(id);
        continue;
      }
      try {
        const { nextRow } = buildValidatedServerRowUpdate(existingMap.get(id), server, sys);
        updateStatements.push(prepareServerUpdateStatement(env.DB, nextRow));
        updated++;
      } catch (_) {
        skipped++;
        skippedIds.push(id);
      }
      continue;
    }

    let ifaceVal;
    try {
      ifaceVal = normalizeNetworkInterfaceFieldValue(server.interface);
    } catch (_) {
      skipped++;
      skippedIds.push(id);
      continue;
    }

    const billing = normalizeBillingFields(server);
    const overage = normalizeTrafficOveragePolicy(server.traffic_overage_action, server.traffic_throttle_kbps);
    try {
      const res = await env.DB.prepare(IMPORT_SERVER_SQL).bind(
        Number(server.history_partition_id) || 0,
        id,
        String(server.name || '').slice(0, 100),
        String(server.server_group || 'Default').slice(0, 64),
        normalizeServerRegion(server.region),
        sanitizeTags(server.tags),
        String(server.note || '').slice(0, 500),
        billing.price,
        billing.billing_cycle,
        billing.auto_renewal,
        billing.currency,
        billing.expire_date,
        server.traffic_limit || '',
        server.traffic_calc_type || 'total',
        ifaceVal,
        server.reset_day ?? 1,
        server.collect_interval ?? 0,
        server.report_interval ?? 60,
        normalizeWssReportInterval(server.wss_report_interval),
        normalizeConnectionMode(server.connection_mode) || 'auto',
        normalizePingMode(server.ping_mode) || 'tcp',
        normalizeBooleanFlag(server.auto_update),
        server.custom_ct ?? '',
        server.custom_cu ?? '',
        server.custom_cm ?? '',
        server.custom_bd ?? '',
        server.node_1 ?? '',
        server.node_2 ?? '',
        server.node_3 ?? '',
        server.node_4 ?? '',
        server.rx_correction ?? null,
        server.tx_correction ?? null,
        normalizeBooleanFlag(server.offline_notify_disabled),
        normalizeBooleanFlag(server.is_hidden),
        server.sort_order ?? 0,
        server.timestamp || Date.now(),
        normalizePctOrNull(server.traffic_alert_percent),
        overage.traffic_overage_action,
        overage.traffic_throttle_kbps
      ).run();

      if (res?.meta?.changes === 0) {
        skipped++;
        skippedIds.push(id);
        continue;
      }
      existingMap.set(id, server);
      imported++;
    } catch (_) {
      skipped++;
      skippedIds.push(id);
    }
  }

  if (updateStatements.length > 0) {
    await env.DB.batch(updateStatements);
  }

  // Merge inline server.asset_meta + top-level asset_meta map
  const combinedMetaEntries = new Map();
  for (const server of importServers) {
    if (server?.id && isValidUUID(server.id) && server.asset_meta && typeof server.asset_meta === 'object') {
      combinedMetaEntries.set(String(server.id), server.asset_meta);
    }
  }
  for (const [serverId, metaObj] of Object.entries(importAssetMeta)) {
    if (isValidUUID(serverId) && metaObj && typeof metaObj === 'object') {
      combinedMetaEntries.set(serverId, metaObj);
    }
  }

  let assetMetaCount = 0;
  if (combinedMetaEntries.size > 0) {
    await ensureHarnessTables(env.DB);
    const currentMetaMap = await getAssetMetaMap(env.DB);
    const metaStmts = [];
    for (const [serverId, metaPatch] of combinedMetaEntries.entries()) {
      const merged = mergeAndValidateAssetMeta(currentMetaMap.get(serverId), metaPatch);
      if (merged.valid && !isAssetMetaEmpty(merged.meta)) {
        metaStmts.push(buildAssetMetaStatement(env.DB, serverId, merged.meta, merged.extraJson));
        assetMetaCount++;
      }
    }
    if (metaStmts.length > 0) {
      await env.DB.batch(metaStmts);
      invalidateAssetMetaCache(env.DB);
    }
  }

  if (imported > 0 || updated > 0) {
    clearServersListCache();
  }

  let importedSiteCount = 0;
  let importedAppearanceCount = 0;
  if (importSettings) {
    const siteUpdates = {};
    if (importSettings.site && typeof importSettings.site === 'object' && !Array.isArray(importSettings.site)) {
      for (const field of IMPORTABLE_SITE_FIELDS) {
        if (importSettings.site[field] === undefined) continue;
        if (field === 'theme_url') {
          const norm = normalizeThemeUrl(importSettings.site.theme_url);
          if (norm !== null) siteUpdates.theme_url = norm;
        } else {
          siteUpdates[field] = importSettings.site[field];
        }
      }
    }
    const appearanceUpdates = {};
    if (importSettings.appearance && typeof importSettings.appearance === 'object' && !Array.isArray(importSettings.appearance)) {
      for (const field of IMPORTABLE_APPEARANCE_FIELDS) {
        if (importSettings.appearance[field] === undefined) continue;
        if (field === 'theme_options' && !isValidThemeOptions(importSettings.appearance.theme_options)) continue;
        appearanceUpdates[field] = importSettings.appearance[field];
      }
    }
    importedSiteCount = Object.keys(siteUpdates).length;
    importedAppearanceCount = Object.keys(appearanceUpdates).length;
    if (importedSiteCount > 0) {
      const savedSite = await saveSiteOptions(env.DB, siteUpdates);
      await syncShieldSettings(env, savedSite, siteUpdates, sys);
    }
    if (importedAppearanceCount > 0) await saveAppearanceOptions(env.DB, appearanceUpdates);
    if (importedSiteCount > 0 && ('wss_report_enabled' in siteUpdates || 'wss_report_hours' in siteUpdates)) {
      scheduleAgentReportModeChanged(env, ctx);
    }
  }

  await auditMutation(env.DB, principal, {
    action: 'backup.import',
    targetType: 'backup',
    targetId: 'global',
    summary: `Imported ${imported} servers, updated ${updated}, skipped ${skipped}, asset_meta ${assetMetaCount}`
  });

  return {
    imported,
    updated,
    skipped,
    skipped_ids: skippedIds,
    asset_meta_imported: assetMetaCount,
    settings_imported: {
      site_fields: importedSiteCount,
      appearance_fields: importedAppearanceCount
    }
  };
}

export async function runDatabaseUpgradeForHarness(env, principal) {
  assertMutatePermission(principal);
  await initDatabase(env.DB);
  await ensureHarnessTables(env.DB);
  const result = await updateDatabase(env.DB);
  await auditMutation(env.DB, principal, {
    action: 'maintenance.upgrade_db',
    targetType: 'database',
    targetId: 'd1',
    summary: 'Executed database schema upgrade'
  });
  return result;
}

export async function runClearHistoryForHarness(env, principal, { confirm } = {}) {
  assertMutatePermission(principal);
  assertConfirmed(confirm, 'clear_history');
  const result = await clearHistory(env.DB);
  await auditMutation(env.DB, principal, {
    action: 'maintenance.clear_history',
    targetType: 'database',
    targetId: 'metrics_history',
    summary: 'Cleared and rebuilt metrics_history tables'
  });
  return result;
}

export async function queryAuditLogsForHarness(env, principal, filters = {}) {
  assertReadPermission(principal);
  const logs = await listAuditLogs(env.DB, {
    limit: filters.limit,
    action: filters.action,
    targetType: filters.target_type || filters.targetType
  });
  return {
    count: logs.length,
    logs
  };
}

export async function listDdnsForHarness(env, principal) {
  assertReadPermission(principal);
  return await listDdnsOverview(env);
}

export async function configureDdnsForHarness(env, principal, serverId, payload = {}) {
  assertMutatePermission(principal);
  if (!isValidUUID(serverId)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  let existing = null;
  try {
    existing = await getServerDetail(env.DB, serverId, true);
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e || ''))) {
      throw e;
    }
  }
  if (!existing) {
    throw new ServiceError('server_not_found', `Server ${serverId} not found`, 404);
  }
  const saved = await upsertServerDdnsConfig(env.DB, serverId, payload);
  if (!saved.ok) {
    throw new ServiceError(saved.error || 'invalid_ddns_config', `Invalid DDNS configuration: ${saved.error}`, 400);
  }
  await auditMutation(env.DB, principal, {
    action: 'ddns.configure',
    targetType: 'ddns',
    targetId: serverId,
    summary: `Configured DDNS for ${existing.name || serverId}: ${saved.config.enabled ? 'enabled' : 'disabled'} ${saved.config.domain || '(none)'}`
  });
  return {
    server_id: serverId,
    server_name: existing.name || '',
    config: saved.config
  };
}

export async function syncDdnsForHarness(env, principal, { server_id = '', force = undefined } = {}) {
  assertMutatePermission(principal);
  const id = String(server_id || '').trim();
  if (id && !isValidUUID(id)) {
    throw new ServiceError('invalid_server_id', 'Invalid server UUID', 400);
  }
  const effectiveForce = force !== undefined ? Boolean(force) : Boolean(id);
  const result = await syncDdnsTargets(env, {
    serverId: id,
    trigger: 'manual',
    force: effectiveForce,
    actor: principal
  });
  if (result.error === 'serverNotFound') {
    throw new ServiceError('server_not_found', `Server ${id} not found`, 404);
  }
  return result;
}

export async function testDdnsForHarness(env, principal, overrides = {}) {
  assertMutatePermission(principal);
  const data = overrides && typeof overrides === 'object' ? overrides : {};
  const siteSettings = await loadSiteSettings(env.DB);

  const hasExplicitReuse = Object.prototype.hasOwnProperty.call(data, 'cf_dns_reuse_cf_token');
  const hasExplicitDedicated = Object.prototype.hasOwnProperty.call(data, 'cf_dns_token');
  const hasExplicitCfToken = Object.prototype.hasOwnProperty.call(data, 'cloudflare_token');

  const effectiveSettings = { ...siteSettings };
  if (hasExplicitReuse) {
    effectiveSettings.cf_dns_reuse_cf_token = normalizeBooleanSetting(data.cf_dns_reuse_cf_token, 'false');
  }
  if (hasExplicitDedicated) {
    effectiveSettings.cf_dns_token = String(data.cf_dns_token ?? '').trim();
  }
  if (hasExplicitCfToken) {
    effectiveSettings.cloudflare_token = String(data.cloudflare_token ?? '').trim();
  }

  let tokenOverride = String(data.token ?? '').trim();
  if (!tokenOverride && hasExplicitCfToken && !hasExplicitReuse && !hasExplicitDedicated) {
    tokenOverride = effectiveSettings.cloudflare_token;
  }

  const result = await testCloudflareDdnsConnection(effectiveSettings, {
    tokenOverride,
    zoneIdOverride: data.cf_dns_zone_id ?? data.zone_id ?? ''
  });
  if (!result.ok) {
    throw new ServiceError(result.error || 'ddns_test_failed', result.message || 'Cloudflare DNS test failed', 400);
  }
  return result;
}
