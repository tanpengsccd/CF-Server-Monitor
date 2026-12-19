export const REPORT_DEFAULTS = Object.freeze({
  agent_report_host: '',
  agent_report_path: '',
  agent_report_host_only: 'false',
  agent_report_host_block_web: 'true',
  agent_allow_legacy_update: 'true',
  agent_ws_require_handshake_auth: 'false'
});

const reserved = /^\/(?:install|(?:admin|api|assets|static|files|mikus|flags|os-icons|oauth|mcp|\.well-known|cdn-cgi|theme|__do|favicon\.ico|updateDatabase|clearHistory)(?:\/|$))/i;

function reportHost(value, panel) {
  if (value === '') return '';
  const match = typeof value === 'string' && /^(?:https?:\/\/)?([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(value);
  const host = match && match[1].toLowerCase();
  if (!host || host.length > 253 || Number(match[2]) > 65535 ||
      !host.includes('.') || !/[a-z]/.test(host.split('.').at(-1)) ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('请输入合法的上报域名，不能包含路径或空格');
  }
  if (host === panel.toLowerCase().replace(/\.$/, '')) throw new Error('上报域名不能与当前管理面板域名相同');
  return host;
}

function reportPath(value) {
  if (value === '') return '';
  const path = typeof value === 'string' && '/' + value.replace(/^\/+/, '');
  if (!path || !/^\/[A-Za-z0-9/_-]{7,127}$/.test(path) || reserved.test(path)) {
    throw new Error('上报路径须为 8–128 位字母、数字、斜杠、下划线或连字符，且不能使用系统保留路径');
  }
  return path;
}

export function normalizeReportSettings(input, panel = '') {
  const result = {};
  for (const key of Object.keys(REPORT_DEFAULTS)) {
    const value = input[key];
    if (value === undefined) continue;
    if (key === 'agent_report_host') result[key] = reportHost(value, panel);
    else if (key === 'agent_report_path') result[key] = reportPath(value);
    else if (['true', 'false', true, false].includes(value)) result[key] = String(value);
    else throw new Error('上报开关只能为 true 或 false');
  }
  return result;
}

export function generateReportPath() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return '/u/' + btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_');
}

export function buildReportUrl(origin, settings) {
  const host = settings.agent_report_host ? 'https://' + settings.agent_report_host : origin.replace(/\/+$/, '');
  return host + (settings.agent_report_path || '/update');
}

// null = web route, false = isolated or retired endpoint.
export function matchAgentReportRoute(url, settings) {
  const host = settings.agent_report_host;
  const dedicated = !!host && url.hostname.toLowerCase().replace(/\.$/, '') === host;
  const path = settings.agent_report_path;
  if (url.pathname === '/update' || url.pathname === path) {
    if (host && !dedicated && settings.agent_report_host_only === 'true') return false;
    return url.pathname === path || !path || settings.agent_allow_legacy_update !== 'false';
  }
  return dedicated && settings.agent_report_host_block_web !== 'false' ? false : null;
}
