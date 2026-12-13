import { getHistoryIdRange } from '../database/indexOptimization.js';
import { addServerColumns } from '../database/updateDatabase.js';
import { clearLatestMetricsCache, clearServersListCache } from '../utils/cache.js';
import { scheduleAgentConfigChanged } from '../utils/agentConfigNotify.js';
import { isWssReportConfigured } from '../utils/settings.js';
import { normalizePctOrNull, normalizeTrafficOveragePolicy } from '../utils/traffic.js';
import { isValidTrafficCorrection, validateAgentConfigInput, validateNetworkInterfaces, validatePingNode } from '../utils/agentConfig.js';
import { detectBillingCycle, detectCurrencySymbol, normalizeBillingCycle, normalizeCurrency, normalizePrice, renewExpireDateIfNeeded } from '../utils/serverBilling.js';
import {
  buildAssetMetaStatement, deleteAssetMeta, deleteServerDdnsConfig, ensureHarnessTables,
  getAssetMetaMap, invalidateAssetMetaCache, isAssetMetaEmpty, mergeAndValidateAssetMeta
} from './harnessStorage.js';

export class ServiceError extends Error {
  constructor(code, message, status = 400) {
    super(message || code);
    this.name = 'ServiceError';
    this.code = code;
    this.status = status;
  }
}

export const PING_NODE_FIELDS = ['custom_ct', 'custom_cu', 'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4'];
// Only notify MetricsBroadcaster DO when agent-relevant fields actually change
const AGENT_FACING_SERVER_FIELDS = [
  'collect_interval',
  'report_interval',
  'wss_report_interval',
  'connection_mode',
  'ping_mode',
  'reset_day',
  'interface',
  'auto_update',
  'custom_ct',
  'custom_cu',
  'custom_cm',
  'custom_bd',
  'node_1',
  'node_2',
  'node_3',
  'node_4',
  'rx_correction',
  'tx_correction'
];

export function normalizeBooleanFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true' ? '1' : '0';
}

export function normalizeServerRegion(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

export function sanitizeTags(tagsInput) {
  const list = Array.isArray(tagsInput) ? tagsInput.join(',') : String(tagsInput || '');
  return list
    .split(',')
    .map(tag => tag.trim().replace(/[^\p{L}\p{N} ._\-]/gu, '').slice(0, 32))
    .filter(Boolean)
    .filter((tag, idx, arr) => arr.indexOf(tag) === idx)
    .slice(0, 12)
    .join(',');
}

function mergeTagsList(existingTags, addTags, removeTags) {
  const current = sanitizeTags(existingTags).split(',').filter(Boolean);
  const toAdd = sanitizeTags(addTags).split(',').filter(Boolean);
  const toRemove = new Set(sanitizeTags(removeTags).split(',').filter(Boolean));
  const merged = [...current];
  for (const tag of toAdd) {
    if (!merged.includes(tag)) merged.push(tag);
  }
  return sanitizeTags(merged.filter(tag => !toRemove.has(tag)));
}

export function normalizePingNodeFields(source, fields = PING_NODE_FIELDS) {
  const values = {};
  for (const field of fields) {
    if (source?.[field] === undefined) continue;
    const rawVal = source[field] === null ? '' : source[field];
    const result = validatePingNode(rawVal);
    if (!result.valid) {
      return { valid: false, field };
    }
    values[field] = rawVal === 0 || rawVal === '0' ? '0' : result.value;
  }
  return { valid: true, values };
}

export function normalizeBillingFields(data = {}) {
  const billingCycle = normalizeBillingCycle(data.billing_cycle || detectBillingCycle(data.price));
  const autoRenewal = normalizeBooleanFlag(data.auto_renewal);
  return {
    price: normalizePrice(data.price),
    billing_cycle: billingCycle,
    auto_renewal: autoRenewal,
    currency: normalizeCurrency(data.currency || detectCurrencySymbol(data.price) || '¥') || '¥',
    expire_date: renewExpireDateIfNeeded(data.expire_date || '', billingCycle, autoRenewal).expire_date
  };
}

export function buildValidatedServerRowUpdate(existingRow, patch, sys) {
  const mergedName = patch.name !== undefined ? String(patch.name || '').trim() : String(existingRow.name || '');
  if (!mergedName || mergedName.length > 100) {
    throw new ServiceError('invalid_server_name', 'Server name must be 1..100 characters', 400);
  }

  const rawConnMode = patch.connection_mode !== undefined ? patch.connection_mode : (existingRow.connection_mode || 'auto');
  const effectiveConnectionMode = isWssReportConfigured(sys) ? rawConnMode : 'http';
  const agentConfigResult = validateAgentConfigInput({
    collect_interval: patch.collect_interval !== undefined ? patch.collect_interval : (existingRow.collect_interval ?? 0),
    report_interval: patch.report_interval !== undefined ? patch.report_interval : (existingRow.report_interval ?? 60),
    wss_report_interval: patch.wss_report_interval !== undefined ? patch.wss_report_interval : (existingRow.wss_report_interval ?? 2),
    reset_day: patch.reset_day !== undefined ? patch.reset_day : (existingRow.reset_day ?? 1),
    connection_mode: effectiveConnectionMode,
    ping_mode: patch.ping_mode !== undefined ? patch.ping_mode : (existingRow.ping_mode || 'tcp')
  });
  if (!agentConfigResult.valid) {
    throw new ServiceError('invalid_agent_config', agentConfigResult.error || 'Invalid agent configuration', 400);
  }
  const normalizedAgent = agentConfigResult.config;

  const pingPatchSource = {};
  for (const field of PING_NODE_FIELDS) {
    if (patch[field] !== undefined) {
      pingPatchSource[field] = patch[field];
    }
  }
  const pingValidation = normalizePingNodeFields(pingPatchSource);
  if (!pingValidation.valid) {
    throw new ServiceError('invalid_ping_node', `Invalid ping node format in field "${pingValidation.field}"`, 400);
  }

  const mergedPing = {};
  for (const field of PING_NODE_FIELDS) {
    mergedPing[field] = Object.prototype.hasOwnProperty.call(pingValidation.values, field)
      ? pingValidation.values[field]
      : (existingRow[field] ?? '');
  }

  const ifaceInput = patch.interface !== undefined ? patch.interface : (existingRow.interface ?? '');
  const ifaceResult = normalizeNetworkInterfaceFieldValue(ifaceInput);

  let nextTags;
  if (patch.tags !== undefined) {
    nextTags = sanitizeTags(patch.tags);
  } else if (patch.add_tags !== undefined || patch.remove_tags !== undefined) {
    nextTags = mergeTagsList(existingRow.tags, patch.add_tags, patch.remove_tags);
  } else {
    nextTags = sanitizeTags(existingRow.tags);
  }

  const nextNote = patch.note !== undefined
    ? String(patch.note || '').trim().slice(0, 500)
    : String(existingRow.note || '');

  const resolveCorrection = (patchVal, existingVal) => {
    const candidate = patchVal !== undefined ? patchVal : existingVal;
    if (candidate === null || candidate === undefined || candidate === '') return null;
    if (!isValidTrafficCorrection(candidate)) {
      throw new ServiceError('invalid_traffic_correction', 'Invalid traffic correction value', 400);
    }
    return Number(candidate);
  };
  const safeRx = resolveCorrection(patch.rx_correction, existingRow.rx_correction);
  const safeTx = resolveCorrection(patch.tx_correction, existingRow.tx_correction);

  const billing = normalizeBillingFields({
    price: patch.price !== undefined ? patch.price : existingRow.price,
    billing_cycle: patch.billing_cycle !== undefined ? patch.billing_cycle : existingRow.billing_cycle,
    auto_renewal: patch.auto_renewal !== undefined ? patch.auto_renewal : existingRow.auto_renewal,
    currency: patch.currency !== undefined ? patch.currency : existingRow.currency,
    expire_date: patch.expire_date !== undefined ? patch.expire_date : existingRow.expire_date
  });

  const nextTrafficCalcType = ['total', 'ul', 'dl', 'max'].includes(patch.traffic_calc_type)
    ? patch.traffic_calc_type
    : (existingRow.traffic_calc_type || 'total');

  const rawOverageAction = patch.traffic_overage_action !== undefined
    ? patch.traffic_overage_action
    : existingRow.traffic_overage_action;
  const rawThrottleKbps = patch.traffic_throttle_kbps !== undefined
    ? patch.traffic_throttle_kbps
    : existingRow.traffic_throttle_kbps;
  const normalizedOverage = normalizeTrafficOveragePolicy(rawOverageAction, rawThrottleKbps);

  const nextRow = {
    id: existingRow.id,
    name: mergedName,
    server_group: patch.server_group !== undefined ? (String(patch.server_group || '').trim().slice(0, 64) || 'Default') : (existingRow.server_group || 'Default'),
    region: patch.region !== undefined ? normalizeServerRegion(patch.region) : normalizeServerRegion(existingRow.region),
    tags: nextTags,
    note: nextNote,
    price: billing.price,
    billing_cycle: billing.billing_cycle,
    auto_renewal: billing.auto_renewal,
    currency: billing.currency,
    expire_date: billing.expire_date,
    traffic_limit: patch.traffic_limit !== undefined ? String(patch.traffic_limit ?? '').trim() : String(existingRow.traffic_limit ?? ''),
    traffic_calc_type: nextTrafficCalcType,
    interface: ifaceResult,
    reset_day: normalizedAgent.reset_day,
    collect_interval: normalizedAgent.collect_interval,
    report_interval: normalizedAgent.report_interval,
    wss_report_interval: normalizedAgent.wss_report_interval,
    connection_mode: normalizedAgent.connection_mode,
    ping_mode: normalizedAgent.ping_mode,
    auto_update: patch.auto_update !== undefined ? normalizeBooleanFlag(patch.auto_update) : normalizeBooleanFlag(existingRow.auto_update),
    custom_ct: mergedPing.custom_ct,
    custom_cu: mergedPing.custom_cu,
    custom_cm: mergedPing.custom_cm,
    custom_bd: mergedPing.custom_bd,
    node_1: mergedPing.node_1,
    node_2: mergedPing.node_2,
    node_3: mergedPing.node_3,
    node_4: mergedPing.node_4,
    rx_correction: safeRx,
    tx_correction: safeTx,
    offline_notify_disabled: patch.offline_notify_disabled !== undefined
      ? normalizeBooleanFlag(patch.offline_notify_disabled)
      : normalizeBooleanFlag(existingRow.offline_notify_disabled),
    is_hidden: patch.is_hidden !== undefined
      ? normalizeBooleanFlag(patch.is_hidden)
      : normalizeBooleanFlag(existingRow.is_hidden),
    traffic_alert_percent: patch.traffic_alert_percent !== undefined
      ? normalizePctOrNull(patch.traffic_alert_percent)
      : normalizePctOrNull(existingRow.traffic_alert_percent),
    traffic_overage_action: normalizedOverage.traffic_overage_action,
    traffic_throttle_kbps: normalizedOverage.traffic_throttle_kbps
  };

  return { nextRow };
}

export function hasAgentConfigChange(existing, patch, sys) {
  return AGENT_FACING_SERVER_FIELDS.some(field => {
    if (!Object.hasOwn(patch, field)) return false;
    if (field === 'connection_mode' && !isWssReportConfigured(sys)) return false;
    return String(existing[field] ?? '') !== String(patch[field] ?? '');
  });
}

export function normalizeNetworkInterfaceFieldValue(value) {
  const result = validateNetworkInterfaces(value);
  if (!result.valid) {
    throw new ServiceError('invalid_network_interface', 'Invalid network interface specification', 400);
  }
  return result.value;
}

export async function runWithMissingColumnRetry(db, execFn) {
  try {
    return await execFn();
  } catch (e) {
    const msg = String(e?.message || e);
    if (/no such column|has no column/i.test(msg)) {
      await addServerColumns(db);
      return await execFn();
    }
    throw e;
  }
}

// Column names come exclusively from the validated row, never request keys.
export function preparePartialUpdate(db, existing, next, patch, sys) {
  const selected = new Set(Object.keys(patch));
  if (selected.has('add_tags') || selected.has('remove_tags')) selected.add('tags');
  if (selected.has('traffic_overage_action') && next.traffic_throttle_kbps !== (existing.traffic_throttle_kbps ?? null)) {
    selected.add('traffic_throttle_kbps');
  }
  if ((selected.has('auto_renewal') || selected.has('billing_cycle') || selected.has('expire_date')) &&
      next.expire_date !== (existing.expire_date ?? '')) {
    selected.add('expire_date');
  }
  const keys = Object.keys(next).filter(key => key !== 'id' && selected.has(key));
  const values = Object.fromEntries(keys.map(key => [key, next[key]]));
  const statement = keys.length ? db.prepare(
    'UPDATE servers SET ' + keys.map(key => '"' + key + '" = ?').join(', ') + ' WHERE id = ?'
  ).bind(...Object.values(values), existing.id) : null;
  return { statement, agentConfigChanged: hasAgentConfigChange(existing, values, sys) };
}

// REST/MCP retain validation and atomic batch semantics. The admin batch
// action additionally reports validation and transaction failures per item.
export async function applyServerPatches(env, ctx, ids, patch, sys, { partial = false } = {}) {
  const db = env.DB;
  const [rows, metadata] = await Promise.all([
    ids.length === 1
      ? db.prepare('SELECT * FROM servers WHERE id = ?').bind(ids[0]).all()
      : db.prepare('SELECT * FROM servers').all(),
    patch.asset_meta !== undefined ? getAssetMetaMap(db) : null
  ]);
  const existing = new Map(rows.results.map(row => [row.id, row]));
  const items = [];
  const results = [];
  for (const id of ids) {
    const row = existing.get(id);
    if (!row) {
      results.push({ id, ok: false, error: 'server_not_found' });
      continue;
    }
    try {
      const { nextRow } = buildValidatedServerRowUpdate(row, patch, sys);
      const { statement, agentConfigChanged } = preparePartialUpdate(db, row, nextRow, patch, sys);
      const statements = statement ? [statement] : [];
      if (metadata) {
        const old = metadata.get(id);
        const merged = mergeAndValidateAssetMeta(old, patch.asset_meta);
        if (!merged.valid) throw new ServiceError(merged.error, 'Invalid asset_meta');
        if (!isAssetMetaEmpty(merged.meta) || (old && !isAssetMetaEmpty(old))) {
          statements.push(buildAssetMetaStatement(db, id, merged.meta, merged.extraJson));
        }
      } else if (!statement && partial) {
        throw new ServiceError('empty_patch');
      }
      const result = { id, ok: true };
      results.push(result);
      items.push({ statements, agentConfigChanged, result });
    } catch (e) {
      if (!partial || !(e instanceof ServiceError)) throw e;
      results.push({ id, ok: false, error: e.code });
    }
  }
  if (metadata && items.some(item => item.statements.length)) await ensureHarnessTables(db);
  const statements = items.flatMap(item => item.statements);
  async function execute(batch) {
    const results = await db.batch(batch);
    const failed = results.find(result => result.success === false);
    if (failed) throw new Error(failed.error || 'Server update failed');
  }
  if (statements.length) {
    try {
      await runWithMissingColumnRetry(db, () => execute(statements));
    } catch (error) {
      if (!partial) throw error;
      // D1 rolled back the batch. Isolate the failed rows without splitting a
      // server update from the corresponding asset update.
      for (const item of items) {
        if (!item.statements.length) continue;
        try {
          await execute(item.statements);
        } catch {
          Object.assign(item.result, { ok: false, error: 'server_update_failed' });
        }
      }
    }
    clearServersListCache();
    if (metadata) invalidateAssetMetaCache(db);
  }
  const changed = items.filter(item => item.result.ok && item.agentConfigChanged).map(item => item.result.id);
  if (changed.length) scheduleAgentConfigChanged(env, ctx, changed);
  const updated = results.filter(item => item.ok).map(item => item.id);
  return {
    updated_count: updated.length, updated_ids: updated,
    missing_ids: results.filter(item => item.error === 'server_not_found').map(item => item.id),
    failed_count: results.length - updated.length, results
  };
}

export async function saveChangedOrder(db, ids, rows = null) {
  const current = rows ?? (await db.prepare('SELECT id, sort_order FROM servers').all()).results;
  const positions = new Map(current.map(row => [row.id, row.sort_order]));
  const writes = [];
  for (const [id, position] of new Map(ids.map((id, index) => [id, index]))) {
    if (!positions.has(id) || positions.get(id) === position) continue;
    writes.push(db.prepare('UPDATE servers SET sort_order = ? WHERE id = ?').bind(position, id));
  }
  if (writes.length) {
    await db.batch(writes);
    clearServersListCache();
  }
  return writes.length;
}

const HISTORY_DELETE_LIMIT = 1000;

export async function deleteServers(db, input) {
  const ids = [...new Set(input)];
  const [schema, servers] = await Promise.all([
    db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('metrics_history','metrics_history_old')").all(),
    db.prepare('SELECT id, history_partition_id FROM servers').all()
  ]);
  const partitions = new Map(servers.results.map(row => [row.id, row.history_partition_id]));
  const affected = { servers: 0, metrics_history: 0, metrics_history_old: 0 };
  const tasks = [];
  for (const table of schema.results) {
    if (!['metrics_history', 'metrics_history_old'].includes(table.name)) continue;
    // Legacy FK tables predate encoded ids. Modern tables use a rowid range
    // plus an ownership check so partition reuse cannot remove another host.
    const legacy = /REFERENCES/i.test(table.sql || '');
    for (const id of ids) {
      const pid = partitions.get(id);
      const range = !legacy && Number(pid) > 0 ? getHistoryIdRange(pid) : null;
      const predicate = range ? 'id BETWEEN ? AND ? AND server_id = ?' : 'server_id = ?';
      const params = range ? [range.startId, range.endId, id] : [id];
      tasks.push({
        table: table.name,
        statement: db.prepare(`DELETE FROM ${table.name} WHERE rowid IN (
          SELECT rowid FROM ${table.name} WHERE ${predicate} LIMIT ${HISTORY_DELETE_LIMIT}
        )`).bind(...params)
      });
    }
  }
  while (tasks.length) {
    const chunk = tasks.splice(0, 32);
    const results = await db.batch(chunk.map(task => task.statement));
    results.forEach((result, index) => {
      const changes = Number(result?.meta?.changes) || 0;
      affected[chunk[index].table] += changes;
      if (changes === HISTORY_DELETE_LIMIT) tasks.push(chunk[index]);
    });
  }
  for (let i = 0; i < ids.length; i += 64) {
    const chunk = ids.slice(i, i + 64);
    const placeholders = chunk.map(() => '?').join(',');
    const removed = await db.prepare(`DELETE FROM servers WHERE id IN (${placeholders})`).bind(...chunk).run();
    affected.servers += Number(removed?.meta?.changes) || 0;
    clearServersListCache();
    clearLatestMetricsCache();
    await deleteAssetMeta(db, chunk);
    await deleteServerDdnsConfig(db, chunk);
  }
  return affected;
}
