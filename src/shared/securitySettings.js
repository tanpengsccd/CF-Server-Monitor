export const SECURITY_DEFAULTS = Object.freeze({
  cf_waf_token: '',
  cf_waf_reuse_cf_token: 'true',
  cf_waf_zone_id: '',
  cf_waf_panel_hosts: '',
  cf_waf_rate_limit_enabled: 'true',
  cf_waf_rate_limit_10s: '60',
  surge_shield_mode: 'auto',
  surge_shield_req_10s: '120',
  surge_shield_ws_concurrent: '30',
  surge_shield_ws_connect_10s: '25',
  surge_shield_cooldown_sec: '300',
  surge_shield_snapshot_ttl_sec: '45'
});
export const SECURITY_FIELDS = Object.freeze(Object.keys(SECURITY_DEFAULTS));
export const SECURITY_RANGES = Object.freeze({
  cf_waf_rate_limit_10s: [10, 300],
  surge_shield_req_10s: [20, 5000],
  surge_shield_ws_concurrent: [5, 500],
  surge_shield_ws_connect_10s: [5, 500],
  surge_shield_cooldown_sec: [30, 3600],
  surge_shield_snapshot_ttl_sec: [10, 300]
});

export function hostname(value) {
  const host = String(value).trim().toLowerCase().replace(/\.$/, '');
  if (host.length > 253 || !/\.[a-z][a-z0-9-]*$/.test(host) ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('请输入纯域名，不能包含通配符、端口或路径');
  }
  return host;
}

export function normalizeSecuritySettings(input) {
  const result = {};
  for (const key of SECURITY_FIELDS) {
    const raw = input[key];
    if (raw === undefined) continue;
    const invalid = () => { throw new Error('设置值无效 ' + key); };
    if (SECURITY_RANGES[key]) {
      const [min, max] = SECURITY_RANGES[key];
      if (!['string', 'number'].includes(typeof raw) || !/^\d+$/.test(raw) || +raw < min || +raw > max) {
        throw new Error(key + ' 须为 ' + min + '–' + max + ' 的整数');
      }
      result[key] = String(+raw);
    } else if (key === 'cf_waf_rate_limit_enabled' || key === 'cf_waf_reuse_cf_token') {
      if (![true, false, 'true', 'false'].includes(raw)) invalid();
      result[key] = String(raw);
    } else {
      if (typeof raw !== 'string') invalid();
      let value = raw.trim();
      if (key === 'cf_waf_panel_hosts' && value) value = [...new Set(value.split(',').map(hostname))].join(',');
      if (key === 'cf_waf_zone_id' && !/^[a-zA-Z0-9_-]{0,64}$/.test(value)) invalid();
      if (key === 'cf_waf_token' && (!/^[!-~]{0,256}$/.test(value) || value === '***configured***')) invalid();
      if (key === 'surge_shield_mode' && !['auto', 'always_static', 'off'].includes(value)) invalid();
      result[key] = value;
    }
  }
  return result;
}
