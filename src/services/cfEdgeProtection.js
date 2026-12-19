import { edgeHosts, generateEdgeRules, assertStrictlyHostScoped } from './cfEdgeRules.js';
import { hostname } from '../shared/securitySettings.js';

const managed = rule => String(rule.ref || '').startsWith('cfsmx_');
// Strip only Cloudflare Rulesets GET read-only metadata before whole-list PUT;
// preserve id, ref, enabled, description, action_parameters, logging, ratelimit, etc.
const writableRule = ({ version, last_updated, categories, ...rest }) => rest;
const phases = { custom: 'http_request_firewall_custom', rate: 'http_ratelimit' };
const inZone = (name, zone) => name === zone || name.endsWith('.' + zone);
const failure = (error, message) => Object.assign(new Error(message), { error });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function client(token, fetcher) {
  return async (path, method = 'GET', body = null) => {
    if (!token) throw failure('missing_token', '请配置 WAF Token 或启用复用');
    let response;
    try {
      response = await fetcher('https://api.cloudflare.com/client/v4' + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(12000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      throw failure('network_error', 'Cloudflare 请求失败，请重新预览核实状态');
    }
    if (response.status === 404 && method === 'GET' && path.endsWith('/entrypoint')) return { rules: [] };
    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.success) {
      // Never reflect raw Cloudflare errors, headers or upstream payloads in the response/audit.
      const detail = JSON.stringify(json?.errors || []);
      if ([401, 403].includes(response.status) || /authentication|permission|not authorized|10000/.test(detail.toLowerCase())) {
        throw failure('permission_denied', '请检查 Token 权限和 Zone 范围');
      }
      if (/mitigation[_ ]timeout/i.test(detail)) throw failure('mitigation_timeout', '限流缓解时间不支持');
      if (/quota|maximum|too many|exceed|limit.*rules|rules.*limit/i.test(detail)) throw failure('slots', '规则槽位不足');
      throw failure('cloudflare_error', 'Cloudflare 操作失败，HTTP ' + response.status + '，请检查权限、配置及套餐');
    }
    if (json.result_info?.total_pages > 1) throw failure('partial_response', '存在多页记录，请手工核对');
    return json.result;
  };
}

async function resolveZone(api, cfg, panel) {
  const id = cfg.cf_waf_zone_id || cfg.cf_dns_zone_id;
  if (id) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw failure('invalid_zone', 'Zone ID 无效');
    const zone = await api('/zones/' + id);
    return { id, name: hostname(zone?.name) };
  }
  const labels = panel.split('.');
  while (labels.length >= 2) {
    const name = labels.join('.');
    const zones = await api('/zones?name=' + name);
    const matches = zones.filter(zone => zone.name === name && typeof zone.id === 'string');
    if (matches.length > 1) throw failure('ambiguous_zone', '请指定唯一 Zone ID');
    if (matches.length && /^[a-zA-Z0-9_-]{1,64}$/.test(matches[0].id)) return { id: matches[0].id, name };
    labels.shift();
  }
  throw failure('zone_unavailable', '找不到 Zone，请填写 Zone ID 并检查 Zone Read 权限');
}

async function provision(api, root, host, script, result) {
  if (host.split('.').length !== result.zoneName.split('.').length + 1) {
    throw failure('wildcard_mismatch', '通配证书只覆盖 Zone 下一级子域');
  }
  const dnsPath = root + '/dns_records';
  const routesPath = root + '/workers/routes';
  const pattern = host + '/*';
  result.permission = 'Zone DNS Edit';
  const records = await api(dnsPath + '?name=' + host);
  if (!Array.isArray(records)) throw failure('invalid_response', '无法核对现有 DNS');
  if (records.some(r => r.type !== 'AAAA' || r.content !== '100::' || !r.proxied)) {
    result.dns = 'skipped';
    throw failure('dns_conflict', '已有其他 DNS 记录，未修改 DNS 或接管流量');
  }
  result.dns = records.length ? 'existing' : 'pending';
  result.permission = 'Workers Routes Edit';
  const routes = await api(routesPath);
  if (!Array.isArray(routes) || routes.some(item => typeof item?.pattern !== 'string')) throw failure('invalid_response', '无法核对现有路由');
  const exact = routes.filter(r => {
    const norm = r.pattern?.toLowerCase().replace(/^https?:\/\//, '');
    return norm === host || norm.startsWith(host + '/') || norm.startsWith(host + '*');
  });
  if (exact.some(r => r.pattern !== pattern || r.script !== script)) {
    throw failure('route_conflict', '该域已有其他路由，请手工核对');
  }
  result.route = exact.length ? 'existing' : 'pending';
  if (!records.length) {
    result.permission = 'Zone DNS Edit';
    await api(dnsPath, 'POST', { type: 'AAAA', name: host, content: '100::', proxied: true, ttl: 1 });
    result.dns = 'created';
  }
  if (!exact.length) {
    result.permission = 'Workers Routes Edit';
    await api(routesPath, 'POST', { pattern, script });
    result.route = 'created';
  }
  delete result.permission;
}

async function readRules(api, path, phase) {
  const value = await api(path);
  // Existing entrypoints emptied by PUT { rules: [] } may omit `rules` in Cloudflare GET responses.
  const rules = value?.rules === undefined && typeof value?.id === 'string' && value?.phase === phase
    ? []
    : value?.rules;
  if (!Array.isArray(rules) || rules.some(rule => !rule || typeof rule !== 'object' || Array.isArray(rule))) {
    throw failure('invalid_response', '无法确认现有规则，已停止同步');
  }
  return rules;
}

function describe(before, after) {
  const preserved = before.filter(rule => !managed(rule));
  const previous = before.filter(managed);
  return {
    count: preserved.length,
    summary: preserved.map(({ ref, description, action }) => ({ ref, description, action })),
    message: '将保留 ' + preserved.length + ' 条其他域名规则',
    diff: { before: previous, after }
  };
}

function slotConflict(result, phase) {
  const used = result[phase].count;
  result.conflict = { phase, used, remaining: Math.max(0, (phase === 'custom' ? 5 : 1) - used),
    required: result.rules[phase].length };
  return failure('slots', '规则槽位不足，请压缩合并或手工调整其他规则');
}

async function synchronize(api, root, action, result, allowed) {
  const remove = action === 'cf_waf_remove';
  const plan = [];
  for (const [key, phase] of Object.entries(phases)) {
    const path = root + '/rulesets/phases/' + phase + '/entrypoint';
    const before = await readRules(api, path, phase);
    result.preflight[key] = true;
    const preserved = before.filter(rule => !managed(rule));
    const after = remove ? [] : result.rules[key];
    const skip = key === 'rate' && preserved.length && !remove;
    result[key] = describe(before, skip ? before.filter(managed) : after);
    if (skip) {
      result.rateLimitSkipped = 'occupied_by_other_rule';
      result.warnings.push('已有其他限流规则，跳过整个限流阶段');
      continue;
    }
    if (after.length || before.some(managed)) plan.push({ key, phase, path, before, after, preserved });
  }
  if (!remove && result.custom.count + result.rules.custom.length > 5) throw slotConflict(result, 'custom');
  if (action === 'cf_waf_preview') return;

  for (const { key, phase, path, before, after, preserved } of plan) {
    const write = async () => {
      // Recheck immediately before each whole-list PUT, including fallback.
      if (!same(before, await readRules(api, path, phase))) throw failure('changed', '规则已变化，请重新预览');
      for (const rule of after) assertStrictlyHostScoped(rule, allowed);
      try {
        await api(path, 'PUT', { rules: [...preserved.map(writableRule), ...after] });
      } catch (e) {
        if (e.error === 'slots') throw slotConflict(result, key);
        throw e;
      }
    };
    try {
      await write();
    } catch (e) {
      if (key !== 'rate' || e.error !== 'mitigation_timeout' || !after.length) throw e;
      after[0].ratelimit.mitigation_timeout = 60;
      await write();
    }
    result.written.push(key);
    if (key === 'rate' && after.length) result.mitigationTimeout = after[0].ratelimit.mitigation_timeout;
  }
}

export async function runEdgeAction(settings, panel, { action, script = 'cf-server-monitor' }, fetcher = fetch) {
  const route = action === 'cf_ingest_route_provision';
  const token = settings.cf_waf_token || (settings.cf_waf_reuse_cf_token !== 'false' && settings.cloudflare_token);
  const api = client(token, fetcher);
  const result = { success: false, warnings: [], written: [], preflight: { zone: false, custom: false, rate: false, write: 'unverified' } };
  try {
    if (!['cf_waf_preview', 'cf_waf_apply', 'cf_waf_remove', 'cf_ingest_route_provision'].includes(action)) {
      throw failure('unknown_action', '未知动作');
    }
    const { panels, ingest, allowed } = edgeHosts(settings, panel);
    if (route) {
      if (!ingest || typeof script !== 'string' || !/^[a-zA-Z0-9_-]{1,63}$/.test(script)) throw failure('invalid_route', '请先配置独立上报域和有效脚本名');
      result.permission = 'Zone Read';
      result.manual = ['在 DNS 添加代理 AAAA ' + ingest + ' → 100::', '在 Workers Routes 添加 ' + ingest + '/* → ' + script];
    }
    const previewRules = zone => {
      if (route || action === 'cf_waf_remove') return;
      result.rules = generateEdgeRules(settings, panel, zone);
      if (ingest && settings.agent_report_host_block_web === 'false') result.warnings.push('边缘仍将阻止独立上报域的网页和静态资源');
    };
    let zone;
    try {
      zone = await resolveZone(api, settings, panels[0]);
    } catch (e) {
      previewRules(panels[0].split('.').slice(-2).join('.'));
      if (result.rules) result.warnings.push('Zone 未确认，复制限流表达式前请核对 upstream_zone 根域名');
      throw e;
    }
    result.zoneName = zone.name;
    result.preflight.zone = true;
    if (!allowed.every(name => inZone(name, zone.name))) throw failure('zone_mismatch', '面板或上报域不属于目标 Zone');
    const root = '/zones/' + zone.id;
    if (route) await provision(api, root, ingest, script, result);
    else {
      previewRules(zone.name);
      await synchronize(api, root, action, result, allowed);
    }
    result.success = true;
  } catch (e) {
    result.error = e.error || 'invalid_configuration';
    result.message = (e.error || e.message?.startsWith('请')) ? e.message : '请检查域名及安全设置';
    if (route && !['missing_token', 'permission_denied'].includes(result.error)) {
      delete result.manual;
      delete result.permission;
    }
    if (result.error === 'permission_denied' && !route) result.permission = result.preflight.zone ? 'Zone WAF Read / Edit' : 'Zone Read';
  }
  return result;
}
