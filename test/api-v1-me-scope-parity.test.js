import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { generateToken } from '../src/middleware/auth.js';
import { hashPassword } from '../src/utils/common.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { applyCors } from '../src/utils/cors.js';
import { hasRecentFrontendRealtimeActivity } from '../src/utils/realtimeBroadcastGate.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import {
  clearHarnessCaches,
  createApiToken,
  invalidateDdnsCache,
  upsertServerDdnsConfig
} from '../src/services/harnessStorage.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: {
    PARITY_DB: 'api-v1-me-scope-parity-test-db'
  }
});

const db = await miniflare.getD1Database('PARITY_DB');

after(async () => {
  await miniflare.dispose();
});

const ORIGIN = 'https://panel.example.com';
const EMBED_ORIGIN = 'https://app.example.org';
const ADMIN_PASSWORD = 'StrongAdminPassword!2026';
const ENV_MCP_KEY = 'demo_env_mcp_key_placeholder_123456';
const PROBE_SECRET = 'demo_probe_secret_placeholder_987654';
const CF_MAIN_TOKEN = 'demo_cf_main_token_placeholder';
const CF_DNS_TOKEN = 'demo_cf_dns_token_placeholder';
const TG_BOT_TOKEN = '123456:demo_tg_bot_token_placeholder';

function createCountingDb(rawDb) {
  const queries = [];
  return {
    queries,
    prepare(sql) {
      const stmt = rawDb.prepare(sql);
      const wrapStmt = (target) => ({
        bind(...args) {
          return wrapStmt(target.bind(...args));
        },
        async first(...args) {
          queries.push({ op: 'first', sql: String(sql) });
          return target.first(...args);
        },
        async all(...args) {
          queries.push({ op: 'all', sql: String(sql) });
          return target.all(...args);
        },
        async run(...args) {
          queries.push({ op: 'run', sql: String(sql) });
          return target.run(...args);
        },
        async raw(...args) {
          queries.push({ op: 'raw', sql: String(sql) });
          return target.raw(...args);
        }
      });
      return wrapStmt(stmt);
    },
    async batch(stmts) {
      queries.push({ op: 'batch', sql: `BATCH(${stmts.length})` });
      return rawDb.batch(stmts);
    },
    async exec(sql) {
      queries.push({ op: 'exec', sql: String(sql) });
      return rawDb.exec(sql);
    }
  };
}

function buildEnv(database = db, extra = {}) {
  return {
    API_SECRET: PROBE_SECRET,
    API_USER_NAME: 'admin',
    MCP_API_KEY: ENV_MCP_KEY,
    CORS_ALLOWED_ORIGINS: EMBED_ORIGIN,
    DB: database,
    ...extra
  };
}

async function apiV1(env, authHeader, method, path, { body = undefined, headers = {} } = {}) {
  const reqHeaders = {
    ...(authHeader ? { Authorization: authHeader } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...headers
  };
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers: reqHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }), env, { waitUntil() {} });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

async function sha256Base64Url(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function extractHiddenInputs(html) {
  const out = {};
  const regex = /<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"/g;
  let m;
  while ((m = regex.exec(html)) !== null) {
    out[m[1]] = m[2]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }
  return out;
}

async function mintOAuthAccessToken(env, { scope = 'read', expiresAt = null } = {}) {
  const ctx = { waitUntil() {} };
  const redirectUri = 'https://oauth-redirect.example.org/callback';
  const dcrRes = await worker.fetch(new Request(`${ORIGIN}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'OAuth Test Client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none'
    })
  }), env, ctx);
  assert.equal(dcrRes.status, 201);
  const dcr = await dcrRes.json();

  const verifier = 'oauth_pkce_verifier_placeholder_0123456789abcdef_XYZ';
  const challenge = await sha256Base64Url(verifier);
  const authUrl = `${ORIGIN}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=st_me&scope=${scope === 'full' ? 'mcp:full' : 'mcp:read'}&resource=${encodeURIComponent(`${ORIGIN}/mcp`)}`;
  const consentRes = await worker.fetch(new Request(authUrl), env, ctx);
  assert.equal(consentRes.status, 200);
  const csrfCookie = (consentRes.headers.get('Set-Cookie') || '').split(';')[0];
  const hiddenFields = extractHiddenInputs(await consentRes.text());

  const approveRes = await worker.fetch(new Request(`${ORIGIN}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
    body: new URLSearchParams({
      ...hiddenFields,
      username: 'admin',
      password: ADMIN_PASSWORD,
      granted_scope: scope,
      decision: 'approve'
    }).toString()
  }), env, ctx);
  assert.equal(approveRes.status, 302);
  const code = new URL(approveRes.headers.get('Location')).searchParams.get('code');
  assert.ok(code);

  const tokenRes = await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: dcr.client_id,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`
    }).toString()
  }), env, ctx);
  assert.equal(tokenRes.status, 200);
  const tokenJson = await tokenRes.json();
  assert.ok(tokenJson.access_token.startsWith('cfsm_oat.'));

  if (expiresAt !== null) {
    await db.prepare("UPDATE api_tokens SET expires_at = ? WHERE name LIKE 'OAuth: OAuth Test Client%'")
      .bind(expiresAt)
      .run();
    clearHarnessCaches(db);
  }

  return tokenJson.access_token;
}

test('GET /api/v1/me covers all 5 principal kinds with expires_at, no-store, X-CFSM-Token-Scope, and zero extra D1/DO overhead', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  const sys = await saveSiteOptions(db, {
    username: 'admin',
    password: await hashPassword(ADMIN_PASSWORD),
    jwt_secret: 's'.repeat(40)
  });

  const futureExpiryMs = Date.UTC(2030, 5, 15, 12, 0, 0);
  const readToken = await createApiToken(db, { name: 'Read Sensor', scope: 'read', expiresAt: futureExpiryMs });
  const fullToken = await createApiToken(db, { name: 'Full Harness', scope: 'full' });
  const oauthExpiryMs = Date.UTC(2031, 0, 1, 0, 0, 0);
  const oauthAccessToken = await mintOAuthAccessToken(env, { scope: 'read', expiresAt: oauthExpiryMs });
  const adminJwt = await generateToken(env, sys);

  // 1. read static token
  const readMe = await apiV1(env, `Bearer ${readToken.token}`, 'GET', '/api/v1/me');
  assert.equal(readMe.status, 200);
  assert.equal(readMe.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(readMe.headers.get('X-CFSM-Token-Scope'), 'read');
  assert.deepEqual(readMe.json, {
    ok: true,
    data: {
      kind: 'api_token',
      id: readToken.record.id,
      name: 'Read Sensor',
      token_prefix: readToken.record.token_prefix,
      scope: 'read',
      expires_at: new Date(futureExpiryMs).toISOString(),
      capabilities: {
        can_read: true,
        can_mutate: false,
        can_manage_credentials: false
      }
    }
  });
  assert.equal(readMe.text.includes(readToken.token), false, 'raw token must never leak');
  assert.equal(readMe.text.includes('token_hash'), false, 'token_hash must never leak');

  // 2. full static token (expires_at = null)
  const fullMe = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', '/api/v1/me');
  assert.equal(fullMe.status, 200);
  assert.equal(fullMe.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(fullMe.headers.get('X-CFSM-Token-Scope'), 'full');
  assert.deepEqual(fullMe.json.data, {
    kind: 'api_token',
    id: fullToken.record.id,
    name: 'Full Harness',
    token_prefix: fullToken.record.token_prefix,
    scope: 'full',
    expires_at: null,
    capabilities: {
      can_read: true,
      can_mutate: true,
      can_manage_credentials: false
    }
  });
  assert.equal(fullMe.text.includes(fullToken.token), false);

  // 3. oauth_token
  const oauthMe = await apiV1(env, `Bearer ${oauthAccessToken}`, 'GET', '/api/v1/me');
  assert.equal(oauthMe.status, 200);
  assert.equal(oauthMe.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(oauthMe.headers.get('X-CFSM-Token-Scope'), 'read');
  assert.equal(oauthMe.json.data.kind, 'oauth_token');
  assert.equal(oauthMe.json.data.scope, 'read');
  assert.equal(oauthMe.json.data.expires_at, new Date(oauthExpiryMs).toISOString());
  assert.deepEqual(oauthMe.json.data.capabilities, {
    can_read: true,
    can_mutate: false,
    can_manage_credentials: false
  });
  assert.equal(oauthMe.text.includes(oauthAccessToken), false);

  // 4. env_key (verify 0 D1 calls & 0 DO calls!)
  let doCalls = 0;
  const countingDb = createCountingDb(db);
  const countingEnv = buildEnv(countingDb, {
    METRICS_BROADCASTER: {
      idFromName: () => 'global',
      get: () => ({ fetch: async () => { doCalls += 1; return new Response('{}'); } })
    }
  });
  const envKeyMe = await apiV1(countingEnv, `Bearer ${ENV_MCP_KEY}`, 'GET', '/api/v1/me');
  assert.equal(envKeyMe.status, 200);
  assert.equal(envKeyMe.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(envKeyMe.headers.get('X-CFSM-Token-Scope'), 'full');
  assert.deepEqual(envKeyMe.json.data, {
    kind: 'env_key',
    id: 'env:MCP_API_KEY',
    name: 'env:MCP_API_KEY',
    token_prefix: 'env:MCP_API_KEY',
    scope: 'full',
    expires_at: null,
    capabilities: {
      can_read: true,
      can_mutate: true,
      can_manage_credentials: false
    }
  });
  assert.equal(countingDb.queries.length, 0, 'GET /api/v1/me with env_key must issue 0 D1 queries');
  assert.equal(doCalls, 0, 'GET /api/v1/me must issue 0 DO calls');
  assert.equal(hasRecentFrontendRealtimeActivity(), false, 'GET /api/v1/me must not mark frontend realtime active');

  // Verify cached static token also performs 0 D1 queries on warm repeat
  const warmWarmup = await apiV1(countingEnv, `Bearer ${fullToken.token}`, 'GET', '/api/v1/me');
  assert.equal(warmWarmup.status, 200);
  countingDb.queries.length = 0;
  const warmRepeat = await apiV1(countingEnv, `Bearer ${fullToken.token}`, 'GET', '/api/v1/me');
  assert.equal(warmRepeat.status, 200);
  assert.equal(countingDb.queries.length, 0, 'Warm GET /api/v1/me must issue 0 D1 queries (cached principal + throttled touch)');

  // 5. admin_session
  const adminMe = await apiV1(env, `Bearer ${adminJwt}`, 'GET', '/api/v1/me');
  assert.equal(adminMe.status, 200);
  assert.equal(adminMe.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(adminMe.headers.get('X-CFSM-Token-Scope'), 'full');
  assert.deepEqual(adminMe.json.data, {
    kind: 'admin_session',
    id: 'admin',
    name: 'admin',
    token_prefix: 'jwt',
    scope: 'full',
    expires_at: null,
    capabilities: {
      can_read: true,
      can_mutate: true,
      can_manage_credentials: true
    }
  });

  // Unauthenticated /api/v1/me -> 401 without X-CFSM-Token-Scope
  const unauthMe = await apiV1(env, '', 'GET', '/api/v1/me');
  assert.equal(unauthMe.status, 401);
  assert.equal(unauthMe.headers.get('X-CFSM-Token-Scope'), null);

  // Method not allowed on /api/v1/me -> 405 with X-CFSM-Token-Scope
  const postMe = await apiV1(env, `Bearer ${readToken.token}`, 'POST', '/api/v1/me');
  assert.equal(postMe.status, 405);
  assert.equal(postMe.headers.get('X-CFSM-Token-Scope'), 'read');
});

test('X-CFSM-Token-Scope header is present on 200/304/403 responses and exposed via CORS Access-Control-Expose-Headers', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  const readToken = await createApiToken(db, { name: 'CORS Read', scope: 'read' });

  // GET /api/v1/servers 200 + CORS expose headers
  const srv200 = await apiV1(env, `Bearer ${readToken.token}`, 'GET', '/api/v1/servers', {
    headers: { Origin: EMBED_ORIGIN }
  });
  assert.equal(srv200.status, 200);
  assert.equal(srv200.headers.get('X-CFSM-Token-Scope'), 'read');
  const etag = srv200.headers.get('ETag');
  assert.ok(etag);
  const exposed = srv200.headers.get('Access-Control-Expose-Headers') || '';
  assert.match(exposed, /X-CFSM-Token-Scope/i);
  assert.match(exposed, /ETag/i);

  // GET /api/v1/servers 304 Not Modified still carries X-CFSM-Token-Scope + CORS expose headers
  const srv304 = await apiV1(env, `Bearer ${readToken.token}`, 'GET', '/api/v1/servers', {
    headers: { Origin: EMBED_ORIGIN, 'If-None-Match': etag }
  });
  assert.equal(srv304.status, 304);
  assert.equal(srv304.headers.get('X-CFSM-Token-Scope'), 'read');
  assert.match(srv304.headers.get('Access-Control-Expose-Headers') || '', /X-CFSM-Token-Scope/i);

  // GET /api/v1/overview 200 & 304
  const ov200 = await apiV1(env, `Bearer ${readToken.token}`, 'GET', '/api/v1/overview', {
    headers: { Origin: EMBED_ORIGIN }
  });
  assert.equal(ov200.status, 200);
  assert.equal(ov200.headers.get('X-CFSM-Token-Scope'), 'read');
  const ovEtag = ov200.headers.get('ETag');
  const ov304 = await apiV1(env, `Bearer ${readToken.token}`, 'GET', '/api/v1/overview', {
    headers: { Origin: EMBED_ORIGIN, 'If-None-Match': ovEtag }
  });
  assert.equal(ov304.status, 304);
  assert.equal(ov304.headers.get('X-CFSM-Token-Scope'), 'read');

  // 403 insufficient_scope still carries X-CFSM-Token-Scope
  const denied = await apiV1(env, `Bearer ${readToken.token}`, 'POST', '/api/v1/servers', {
    body: { name: 'Denied' }
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('X-CFSM-Token-Scope'), 'read');

  // applyCors merges existing Access-Control-Expose-Headers without duplicates
  const req = new Request(ORIGIN, { headers: { Origin: EMBED_ORIGIN } });
  const merged = applyCors(new Response(null, {
    headers: { 'Access-Control-Expose-Headers': 'X-Custom, etag' }
  }), req, [EMBED_ORIGIN]);
  assert.equal(merged.headers.get('Access-Control-Expose-Headers'), 'X-Custom, etag, X-CFSM-Token-Scope');
});

test('GET /api/v1/servers/:id?include_ddns=true merges single-row DDNS config without breaking default response or calling DO', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  const fullToken = await createApiToken(db, { name: 'Detail DDNS', scope: 'full' });

  const created = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/servers', {
    body: { name: 'Tokyo Edge' }
  });
  assert.equal(created.status, 201);
  const serverId = created.json.data.server.id;

  // Default GET /api/v1/servers/:id omits ddns for 100% backward compatibility
  const defaultDetail = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', `/api/v1/servers/${serverId}`);
  assert.equal(defaultDetail.status, 200);
  assert.equal('ddns' in defaultDetail.json.data, false);

  // include_ddns=true when unconfigured returns ddns: null
  const unconfigured = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', `/api/v1/servers/${serverId}?include_ddns=true`);
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.json.data.ddns, null);

  // Configure DDNS for this server
  const savedDdns = await upsertServerDdnsConfig(db, serverId, {
    enabled: true,
    domain: 'tokyo.example.com,edge.example.com',
    record_types: 'A',
    proxied: true,
    ttl: 120,
    zone_id: 'zone_tokyo_01'
  });
  assert.equal(savedDdns.ok, true);

  // Cold DDNS cache: must use single-row WHERE server_id = ? LIMIT 1 and 0 DO calls
  let doCalls = 0;
  const countingDb = createCountingDb(db);
  const countingEnv = buildEnv(countingDb, {
    METRICS_BROADCASTER: {
      idFromName: () => 'global',
      get: () => ({ fetch: async () => { doCalls += 1; return new Response('{}'); } })
    }
  });
  invalidateDdnsCache(countingDb);
  const withDdns = await apiV1(countingEnv, `Bearer ${fullToken.token}`, 'GET', `/api/v1/servers/${serverId}?include_ddns=true`);
  assert.equal(withDdns.status, 200);
  assert.equal(doCalls, 0);
  assert.deepEqual(withDdns.json.data.ddns.domains, ['tokyo.example.com', 'edge.example.com']);
  assert.equal(withDdns.json.data.ddns.domain, 'tokyo.example.com,edge.example.com');
  assert.equal(withDdns.json.data.ddns.enabled, true);
  assert.equal(withDdns.json.data.ddns.record_types, 'A');
  assert.equal(withDdns.json.data.ddns.proxied, true);
  assert.equal(withDdns.json.data.ddns.ttl, 120);
  assert.equal(withDdns.json.data.ddns.zone_id, 'zone_tokyo_01');
  const ddnsQueries = countingDb.queries.filter(q => q.sql.includes('server_ddns_configs'));
  assert.equal(ddnsQueries.length, 1);
  assert.match(ddnsQueries[0].sql, /WHERE\s+server_id\s*=\s*\?\s*LIMIT\s+1/i);
  assert.equal(ddnsQueries[0].op, 'first');

  // Warm DDNS cache via /api/v1/ddns -> subsequent GET /api/v1/servers/:id?include_ddns=true does 0 DDNS D1 reads
  const listDdns = await apiV1(countingEnv, `Bearer ${fullToken.token}`, 'GET', '/api/v1/ddns');
  assert.equal(listDdns.status, 200);
  countingDb.queries.length = 0;
  const warmDetail = await apiV1(countingEnv, `Bearer ${fullToken.token}`, 'GET', `/api/v1/servers/${serverId}?include_ddns=true`);
  assert.equal(warmDetail.status, 200);
  assert.equal(warmDetail.json.data.ddns.zone_id, 'zone_tokyo_01');
  const warmDdnsQueries = countingDb.queries.filter(q => q.sql.includes('server_ddns_configs'));
  assert.equal(warmDdnsQueries.length, 0);
});

test('PATCH /api/v1/settings validates admin_theme, normalizes cf_dns_*, and preserves credential isolation', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  const fullToken = await createApiToken(db, { name: 'Settings Parity', scope: 'full' });

  // Invalid admin_theme rejected with 400
  const badTheme = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
    body: { admin_theme: 'https://evil.example.com/theme' }
  });
  assert.equal(badTheme.status, 400);
  assert.equal(badTheme.json.error.code, 'invalid_admin_theme');

  const badThemeStr = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
    body: { admin_theme: 'legacy-unknown' }
  });
  assert.equal(badThemeStr.status, 400);
  assert.equal(badThemeStr.json.error.code, 'invalid_admin_theme');

  // Invalid cf_dns_zone_id / cf_dns_token rejected with 400
  const badZone = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
    body: { cf_dns_zone_id: '../zones/evil' }
  });
  assert.equal(badZone.status, 400);
  assert.equal(badZone.json.error.code, 'invalid_cf_dns_zone_id');

  const badDnsTok = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
    body: { cf_dns_token: 'bad token with spaces' }
  });
  assert.equal(badDnsTok.status, 400);
  assert.equal(badDnsTok.json.error.code, 'invalid_cf_dns_token');

  // Valid admin_theme + cf_dns_* boolean normalization & trimming
  const okPatch = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
    body: {
      admin_theme: 'follow',
      cf_dns_enabled: true,
      cf_dns_reuse_cf_token: 1,
      cf_dns_notify: false,
      cf_dns_zone_id: '  023e105f4ecef8ad9ca31a8372d0c353  ',
      cf_dns_token: `  ${CF_DNS_TOKEN}  `
    }
  });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.json.data.settings.admin_theme, 'follow');
  assert.equal(okPatch.json.data.settings.cf_dns_enabled, 'true');
  assert.equal(okPatch.json.data.settings.cf_dns_reuse_cf_token, 'true');
  assert.equal(okPatch.json.data.settings.cf_dns_notify, 'false');
  assert.equal(okPatch.json.data.settings.cf_dns_zone_id, '023e105f4ecef8ad9ca31a8372d0c353');
  assert.equal(okPatch.json.data.settings.cf_dns_token, '***configured***');

  const revealed = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', '/api/v1/settings?include_secrets=true');
  assert.equal(revealed.status, 200);
  assert.equal(revealed.json.data.settings.cf_dns_token, CF_DNS_TOKEN);

  // Credential isolation remains strictly enforced (403)
  for (const field of ['username', 'password', 'jwt_secret']) {
    const blocked = await apiV1(env, `Bearer ${fullToken.token}`, 'PATCH', '/api/v1/settings', {
      body: { [field]: 'blocked_value_placeholder_1234567890' }
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.error.code, 'credential_modification_forbidden');
  }
});

test('POST /api/v1/ddns/test supports cf_dns_reuse_cf_token preview overrides aligned with admin.js', async (t) => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await saveSiteOptions(db, {
    cloudflare_token: CF_MAIN_TOKEN,
    cf_dns_token: CF_DNS_TOKEN,
    cf_dns_reuse_cf_token: 'false',
    cf_dns_zone_id: ''
  });
  const fullToken = await createApiToken(db, { name: 'DDNS Test Preview', scope: 'full' });

  const seenTokens = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const auth = init.headers?.Authorization || '';
    seenTokens.push(auth);
    return Response.json({
      success: true,
      result: [{ id: 'zone_demo_01', name: 'example.com', status: 'active' }]
    });
  });

  // 1. Clearing dedicated token with cf_dns_reuse_cf_token=false fails instead of falling back
  const noReuseRes = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/ddns/test', {
    body: { cf_dns_token: '', cf_dns_reuse_cf_token: false }
  });
  assert.equal(noReuseRes.status, 400);
  assert.equal(noReuseRes.json.error.code, 'missingCloudflareDnsToken');
  assert.equal(seenTokens.length, 0);

  // 2. Clearing dedicated token with cf_dns_reuse_cf_token=true reuses saved cloudflare_token
  const reuseSavedRes = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/ddns/test', {
    body: { cf_dns_token: '', cf_dns_reuse_cf_token: true }
  });
  assert.equal(reuseSavedRes.status, 200);
  assert.equal(seenTokens.at(-1), `Bearer ${CF_MAIN_TOKEN}`);

  // 3. Preview override with explicit cloudflare_token + cf_dns_reuse_cf_token=true uses preview token
  const previewTok = 'demo_preview_cf_token_placeholder';
  const reusePreviewRes = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/ddns/test', {
    body: { cf_dns_token: '', cf_dns_reuse_cf_token: true, cloudflare_token: previewTok }
  });
  assert.equal(reusePreviewRes.status, 200);
  assert.equal(seenTokens.at(-1), `Bearer ${previewTok}`);
});

test('Sensitive command generation and backup export endpoints write audit logs without leaking secrets', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = buildEnv(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await saveSiteOptions(db, {
    cloudflare_token: CF_MAIN_TOKEN,
    tg_bot_token: TG_BOT_TOKEN
  });
  const fullToken = await createApiToken(db, { name: 'Audit Check', scope: 'full' });

  const created = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/servers', {
    body: { name: 'Audit Target Node' }
  });
  assert.equal(created.status, 201);
  const serverId = created.json.data.server.id;

  // 1. POST /api/v1/servers/:id/agent-command (install)
  const installCmd = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', `/api/v1/servers/${serverId}/agent-command`, {
    body: { mode: 'install', target_os: 'linux' }
  });
  assert.equal(installCmd.status, 200);
  assert.ok(installCmd.json.data.command.includes(PROBE_SECRET));
  assert.ok(installCmd.json.data.command.includes('/install-agent.sh'));

  // 2. POST /api/v1/agent-command/auto-discovery
  const autoCmd = await apiV1(env, `Bearer ${fullToken.token}`, 'POST', '/api/v1/agent-command/auto-discovery', {
    body: { target_os: 'linux' }
  });
  assert.equal(autoCmd.status, 200);
  assert.ok(autoCmd.json.data.command.includes(PROBE_SECRET));
  assert.ok(autoCmd.json.data.command.includes('/install-agent.sh'));

  // 3. GET /api/v1/backup/export
  const exported = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', '/api/v1/backup/export');
  assert.equal(exported.status, 200);
  assert.equal(exported.json.data.settings.site.cloudflare_token, CF_MAIN_TOKEN);

  // Verify audit logs contain all three actions and zero secret/command plaintext
  const auditRes = await apiV1(env, `Bearer ${fullToken.token}`, 'GET', '/api/v1/audit-logs?limit=20');
  assert.equal(auditRes.status, 200);
  const actions = auditRes.json.data.logs.map(l => l.action);
  assert.ok(actions.includes('agent_command.generate'));
  assert.ok(actions.includes('agent_command.auto_discovery'));
  assert.ok(actions.includes('backup.export'));

  const auditBlob = JSON.stringify(auditRes.json.data.logs);
  assert.equal(auditBlob.includes(PROBE_SECRET), false, 'audit logs must never contain API_SECRET');
  assert.equal(auditBlob.includes(CF_MAIN_TOKEN), false, 'audit logs must never contain cloudflare_token');
  assert.equal(auditBlob.includes(TG_BOT_TOKEN), false, 'audit logs must never contain tg_bot_token');
  assert.equal(auditBlob.includes('curl '), false, 'audit logs must never contain raw shell command plaintext');
});

test('OpenAPI 3.1 spec documents /api/v1/me, X-CFSM-Token-Scope header, and include_ddns on /api/v1/servers/{id}', async () => {
  const env = buildEnv(db);
  const res = await apiV1(env, '', 'GET', '/api/v1/openapi.json');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-CFSM-Token-Scope'), null, 'public openapi.json has no principal scope header');
  const spec = res.json;
  assert.ok(spec.components?.headers?.TokenScopeHeader);
  assert.ok(spec.paths?.['/api/v1/me']?.get);
  assert.ok(spec.paths?.['/api/v1/me']?.get?.responses?.['200']?.headers?.['X-CFSM-Token-Scope']);
  const serverDetailParams = spec.paths?.['/api/v1/servers/{id}']?.get?.parameters || [];
  assert.ok(serverDetailParams.some(p => p.name === 'include_ddns' && p.in === 'query'));
});
