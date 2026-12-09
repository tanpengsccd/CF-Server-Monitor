// Cloudflare Turnstile One-Click Widget Setup Service
//
// Features:
//   - Reuses an existing Turnstile widget covering the target domain(s) (fetching its secret via
//     GET /accounts/{account_id}/challenges/widgets/{sitekey}) to prevent duplicate widgets.
//   - Automatically creates a new widget via POST /accounts/{account_id}/challenges/widgets when
//     no matching widget exists, returning both sitekey and secret.
//   - Surfaces a structured `turnstile_permission_denied` code when the Cloudflare API Token
//     lacks Account -> Turnstile Sites: Edit permission so the UI can guide one-click token creation.

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const VALID_MODES = new Set(['managed', 'non-interactive', 'invisible']);
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const MAX_TURNSTILE_DOMAINS = 10;

export function normalizeTurnstileMode(rawMode, fallback = 'managed') {
  const value = String(rawMode || '').trim().toLowerCase();
  return VALID_MODES.has(value) ? value : fallback;
}

function extractCleanHostname(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch (_) {
      return '';
    }
  } else {
    // Strip optional path/port if pasted casually
    candidate = candidate.split('/')[0].split(':')[0];
  }
  candidate = candidate.trim().toLowerCase().replace(/\.+$/, '');
  if (!candidate || candidate.length > 253) return '';
  if (candidate === 'localhost' || HOSTNAME_RE.test(candidate)) {
    return candidate;
  }
  return '';
}

export function normalizeTurnstileDomains(rawDomains, fallbackHost = '') {
  const rawList = Array.isArray(rawDomains)
    ? rawDomains
    : String(rawDomains || '')
        .split(/[\s,;]+/)
        .filter(Boolean);

  const normalized = [];
  const invalid = [];
  const seen = new Set();

  for (const item of rawList) {
    const clean = extractCleanHostname(item);
    if (!clean) {
      if (String(item || '').trim()) invalid.push(String(item).trim());
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }

  if (normalized.length === 0 && invalid.length === 0 && fallbackHost) {
    const cleanFallback = extractCleanHostname(fallbackHost);
    if (cleanFallback) {
      normalized.push(cleanFallback);
    }
  }

  if (invalid.length > 0) {
    return { valid: false, domains: [], error: 'invalidTurnstileDomain', invalid };
  }
  if (normalized.length === 0) {
    return { valid: false, domains: [], error: 'turnstileDomainRequired', invalid: [] };
  }
  if (normalized.length > MAX_TURNSTILE_DOMAINS) {
    return { valid: false, domains: [], error: 'tooManyTurnstileDomains', invalid: [] };
  }

  return { valid: true, domains: normalized, error: '' };
}

function domainCoveredByWidget(targetDomain, widgetDomains = []) {
  const normalizedList = (Array.isArray(widgetDomains) ? widgetDomains : [])
    .map(d => String(d || '').trim().toLowerCase().replace(/\.+$/, ''))
    .filter(Boolean);

  let exact = false;
  let parent = false;
  for (const wd of normalizedList) {
    if (wd === targetDomain) {
      exact = true;
      break;
    }
    if (targetDomain.endsWith(`.${wd}`)) {
      parent = true;
    }
  }
  return { covered: exact || parent, exact };
}

export function findMatchingTurnstileWidget(widgets = [], requestedDomains = []) {
  if (!Array.isArray(widgets) || widgets.length === 0 || requestedDomains.length === 0) {
    return null;
  }

  let parentFallback = null;
  for (const widget of widgets) {
    if (!widget?.sitekey || !Array.isArray(widget.domains)) continue;
    let allCovered = true;
    let allExact = true;
    for (const domain of requestedDomains) {
      const check = domainCoveredByWidget(domain, widget.domains);
      if (!check.covered) {
        allCovered = false;
        break;
      }
      if (!check.exact) allExact = false;
    }
    if (allCovered) {
      if (allExact) return widget;
      if (!parentFallback) parentFallback = widget;
    }
  }
  return parentFallback;
}

function isTurnstilePermissionError(status, cfErrors = [], message = '') {
  if (status === 401 || status === 403) return true;
  const codes = new Set((Array.isArray(cfErrors) ? cfErrors : []).map(e => Number(e?.code)));
  if (codes.has(10000) || codes.has(9109)) return true;
  return /authentication|unauthorized|forbidden|permission/i.test(String(message || ''));
}

async function cfTurnstileRequest(path, token, { method = 'GET', body = null, fetchImpl = fetch } = {}) {
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  };
  if (body !== null && method !== 'GET') {
    init.body = JSON.stringify(body);
  }

  const res = await fetchImpl(`${CF_API_BASE}${path}`, init);
  let json = null;
  try {
    json = await res.json();
  } catch (_) {
    json = null;
  }

  if (!res.ok || !json || json.success === false) {
    const cfErrors = Array.isArray(json?.errors) ? json.errors : [];
    const cfMsg = cfErrors.map(e => e.message || e.code).filter(Boolean).join('; ');
    const err = new Error(cfMsg || `Cloudflare Turnstile API HTTP ${res.status}`);
    err.status = res.status;
    err.cfErrors = cfErrors;
    throw err;
  }

  return json;
}

export async function autoSetupCloudflareTurnstile({
  accountId = '',
  token = '',
  domains = [],
  fallbackHost = '',
  name = '',
  mode = 'managed',
  fetchImpl = fetch
} = {}) {
  const cleanAccountId = String(accountId || '').trim();
  const cleanToken = String(token || '').trim();

  if (!cleanAccountId) {
    return {
      ok: false,
      status: 400,
      error: 'missingCloudflareAccountId',
      code: 'missing_cloudflare_account_id',
      message: 'Cloudflare Account ID is required'
    };
  }
  if (!ACCOUNT_ID_RE.test(cleanAccountId)) {
    return {
      ok: false,
      status: 400,
      error: 'invalidCloudflareAccountId',
      code: 'invalid_cloudflare_account_id',
      message: 'Cloudflare Account ID must be a 32-character hex string'
    };
  }
  if (!cleanToken) {
    return {
      ok: false,
      status: 400,
      error: 'missingCloudflareToken',
      code: 'missing_cloudflare_token',
      message: 'Cloudflare API Token is required'
    };
  }

  const parsedDomains = normalizeTurnstileDomains(domains, fallbackHost);
  if (!parsedDomains.valid) {
    return {
      ok: false,
      status: 400,
      error: parsedDomains.error,
      code: parsedDomains.error,
      message: `Invalid Turnstile domain(s): ${(parsedDomains.invalid || []).join(', ') || 'empty'}`
    };
  }

  const normalizedMode = normalizeTurnstileMode(mode, 'managed');
  const widgetName = String(name || '').trim().slice(0, 120) || `CFSM (${parsedDomains.domains[0]})`;
  const basePath = `/accounts/${encodeURIComponent(cleanAccountId)}/challenges/widgets`;

  try {
    // 1. Check existing widgets first so repeated clicks reuse instead of creating duplicates
    const listRes = await cfTurnstileRequest(`${basePath}?per_page=100`, cleanToken, { fetchImpl });
    const existingWidgets = Array.isArray(listRes.result) ? listRes.result : [];
    const matched = findMatchingTurnstileWidget(existingWidgets, parsedDomains.domains);

    if (matched?.sitekey) {
      // List endpoint omits `secret`; fetch full widget detail to retrieve the secret key
      const detailRes = await cfTurnstileRequest(
        `${basePath}/${encodeURIComponent(matched.sitekey)}`,
        cleanToken,
        { fetchImpl }
      );
      const detail = detailRes.result || {};
      if (detail.sitekey && detail.secret) {
        return {
          ok: true,
          action: 'reused',
          sitekey: String(detail.sitekey),
          secret: String(detail.secret),
          widget: {
            name: String(detail.name || matched.name || widgetName),
            domains: Array.isArray(detail.domains) ? detail.domains : (matched.domains || parsedDomains.domains),
            mode: String(detail.mode || matched.mode || normalizedMode),
            region: String(detail.region || 'world')
          }
        };
      }
    }

    // 2. Create a new Turnstile widget for the requested domain(s)
    const createRes = await cfTurnstileRequest(basePath, cleanToken, {
      method: 'POST',
      body: {
        name: widgetName,
        domains: parsedDomains.domains,
        mode: normalizedMode,
        region: 'world'
      },
      fetchImpl
    });
    const created = createRes.result || {};
    if (!created.sitekey || !created.secret) {
      return {
        ok: false,
        status: 502,
        error: 'turnstileAutoSetupFailed',
        code: 'turnstile_incomplete_response',
        message: 'Cloudflare API did not return both sitekey and secret'
      };
    }

    return {
      ok: true,
      action: 'created',
      sitekey: String(created.sitekey),
      secret: String(created.secret),
      widget: {
        name: String(created.name || widgetName),
        domains: Array.isArray(created.domains) ? created.domains : parsedDomains.domains,
        mode: String(created.mode || normalizedMode),
        region: String(created.region || 'world')
      }
    };
  } catch (err) {
    if (isTurnstilePermissionError(err?.status, err?.cfErrors, err?.message)) {
      return {
        ok: false,
        status: 403,
        error: 'turnstilePermissionDenied',
        code: 'turnstile_permission_denied',
        message: err?.message || 'Cloudflare API Token lacks Account Turnstile Sites: Edit permission'
      };
    }
    return {
      ok: false,
      status: err?.status >= 400 && err?.status < 600 ? err.status : 502,
      error: 'turnstileAutoSetupFailed',
      code: 'turnstile_auto_setup_failed',
      message: err?.message || String(err)
    };
  }
}
