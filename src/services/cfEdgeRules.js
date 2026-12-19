import { hostname, normalizeSecuritySettings, SECURITY_DEFAULTS } from '../shared/securitySettings.js';
import { normalizeReportSettings } from '../shared/agentReport.js';

const quote = JSON.stringify;
const set = values => '{' + values.map(value => quote(value)).join(' ') + '}';
const hosts = names => '(http.host in ' + set(names) + ')';
const path = 'http.request.uri.path';
const exact = values => path + ' in ' + set(values);
const prefix = value => 'starts_with(' + path + ', ' + quote(value) + ')';

// Accept only a positive host predicate AND a single balanced group. Quoted
// parentheses (e.g. in a UA) cannot terminate the group or introduce a root OR.
export function assertStrictlyHostScoped(rule, allowedHosts) {
  const expression = rule?.expression || '';
  const match = /^\(http\.host (?:in \{("[a-z0-9.-]+"(?: "[a-z0-9.-]+")*)\}|eq ("[a-z0-9.-]+"))\) and (\(.+\))$/.exec(expression);
  const allowed = new Set(allowedHosts);
  const reject = () => { throw new Error('规则缺少严格的顶层域名限制'); };
  if (!match || /[\r\n]/.test(expression)) reject();
  for (const item of (match[1] || match[2]).split(' ')) {
    const name = JSON.parse(item);
    if (hostname(name) !== name || !allowed.has(name)) reject();
  }
  let depth = 0;
  let quoted = false;
  const body = match[3];
  for (let i = 0; i < body.length; i++) {
    if (quoted && body[i] === '\\') i++;
    else if (body[i] === '"') quoted = !quoted;
    else if (!quoted && body[i] === '(') depth++;
    else if (!quoted && body[i] === ')' && --depth <= 0 && i < body.length - 1) reject();
  }
  if (quoted || depth) reject();
  return true;
}

export function edgeHosts(settings, panel) {
  const panels = settings.cf_waf_panel_hosts
    ? [...new Set(settings.cf_waf_panel_hosts.split(',').map(hostname))] : [hostname(panel)];
  const ingest = settings.agent_report_host && hostname(settings.agent_report_host);
  const currentPanel = String(panel || '').trim().toLowerCase().replace(/\.$/, '');
  if (ingest && (panels.includes(ingest) || ingest === currentPanel)) throw new Error('上报域不能与面板域相同');
  return { panels, ingest, allowed: ingest ? [...panels, ingest] : panels };
}

export function generateEdgeRules(settings, panel, zoneName) {
  const cfg = { ...SECURITY_DEFAULTS, ...normalizeSecuritySettings(settings), ...normalizeReportSettings(settings) };
  const { panels, ingest, allowed } = edgeHosts(cfg, panel);
  const custom = [];
  const make = (ref, scope, body) => {
    const rule = { ref, description: ref, action: 'block', enabled: true, expression: hosts(scope) + ' and (' + body + ')' };
    assertStrictlyHostScoped(rule, scope);
    if (rule.expression.length > 4096) throw new Error('规则过长，请减少面板域名数量');
    return rule;
  };
  const dangers = [
    exact(['/__do/health', '/clearHistory', '/updateDatabase']),
    '(' + path + ' eq "/api/ws" and not any(lower(http.request.headers["upgrade"][*])[*] eq "websocket"))',
    ...['..', '.env', '.git', '.php', '.map'].map(part => 'lower(' + path + ') contains ' + quote(part))
  ];
  custom.push(make('cfsmx_block_dangerous_and_invalid_ws', allowed, dangers.join(' or ')));

  const dynamic = cfg.agent_report_path;
  const allPaths = dynamic ? ['/update', dynamic] : ['/update'];
  const paths = dynamic && cfg.agent_allow_legacy_update === 'false' ? [dynamic] : allPaths;
  const sealed = ingest && cfg.agent_report_host_only === 'true';
  const ua = settings.ua ? ' and (http.user_agent eq ' + quote(settings.ua) + ')' : '';
  const valid = '(' + exact(paths) + ua + ')';
  const deny = ['(' + hosts(panels) + ' and ' + exact(allPaths) + (sealed ? '' : ' and not ' + valid) + ')'];
  // Dedicated ingress is always closed to web traffic at the edge, even during
  // a migration with the Worker-side block disabled (warn in preview).
  if (ingest) deny.push('(' + hosts([ingest]) + ' and not ' + valid + ')');
  custom.push(make('cfsmx_ingest_guard', allowed, deny.join(' or ')));

  const routes = ['/', '/admin', '/favicon.ico', '/robots.txt', '/manifest.json', '/manifest.webmanifest',
    '/apple-touch-icon.png', '/sw.js', '/theme', '/admin/api', '/mcp', '/install-agent.sh', '/install-agent.ps1',
    '/install.sh', ...(sealed ? [] : paths)];
  const prefixes = ['/api/', '/assets/', '/admin/assets/', '/static/', '/flags/', '/os-icons/', '/images/',
    '/fonts/', '/oauth/', '/.well-known/oauth-', '/.well-known/openid-', '/mcp/', '/cdn-cgi/'];
  custom.push(make('cfsmx_path_allowlist', panels, 'not (' + [exact(routes), ...prefixes.map(prefix)].join(' or ') + ')'));

  const rate = [];
  if (cfg.cf_waf_rate_limit_enabled === 'true') {
    const rule = make('cfsmx_edge_rate_limit', panels,
      'not (' + exact(allPaths) + ' or ' + prefix('/cdn-cgi/') + ') and (cf.worker.upstream_zone eq "" or cf.worker.upstream_zone ne ' + quote(hostname(zoneName)) + ')');
    rule.ratelimit = { characteristics: ['cf.colo.id', 'ip.src'], period: 10,
      requests_per_period: +cfg.cf_waf_rate_limit_10s, mitigation_timeout: 10 };
    rate.push(rule);
  }
  return { custom, rate };
}
