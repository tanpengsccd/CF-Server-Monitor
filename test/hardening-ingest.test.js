import { normalizeSecuritySettings } from '../src/shared/securitySettings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import worker from '../src/index.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { generateToken } from '../src/middleware/auth.js';
import { buildReportUrl, generateReportPath, matchAgentReportRoute, normalizeReportSettings, REPORT_DEFAULTS } from '../src/shared/agentReport.js';
import { buildAutoDiscoveryInstallCommand, buildCustomInstallCommand } from '../src/frontend/utils/install-command.js';
import { clearSiteSettingsCache, loadSiteSettings } from '../src/utils/settings.js';

const panel = 'https://panel.example.com';
const ingest = 'https://ingest.example.com';
const policy = { agent_report_host: 'ingest.example.com', agent_report_path: '/u/ExamplePath' };
const security = {
  cf_waf_token: crypto.randomUUID(), cf_waf_reuse_cf_token: 'false', cf_waf_zone_id: 'test',
  cf_waf_panel_hosts: 'panel.example.com', cf_waf_rate_limit_enabled: 'false', cf_waf_rate_limit_10s: '75',
  surge_shield_mode: 'always_static', surge_shield_req_10s: '90', surge_shield_ws_concurrent: '40',
  surge_shield_ws_connect_10s: '20', surge_shield_cooldown_sec: '120', surge_shield_snapshot_ttl_sec: '30'
};
const endpoint = ingest + policy.agent_report_path;

test('route normalization, reserved paths, self-lock protection and random path format', () => {
  assert.deepEqual(normalizeReportSettings({ agent_report_host: 'HTTPS://Ingest.Example.COM:443/', agent_report_path: '///u/ExamplePath' }), policy);
  assert.throws(() => normalizeReportSettings(policy, 'INGEST.EXAMPLE.COM.'));
  for (const value of ['invalid host', 'x.example.com/path', '-x.example.com', 'x.example.com:65536', 'a..example.com', 'ftp://example.com', 1]) {
    assert.throws(() => normalizeReportSettings({ agent_report_host: value }));
  }
  for (const path of ['/', 'short', 'x'.repeat(128), 'a../bbbbbb', 'admin/x1', 'api/abcdef', 'Assets/theme', 'static/a', 'flags/ab', 'os-icons/a', 'oauth/abc', 'mcp/abc1', '.well-known/a', 'cdn-cgi/x', '__do/health', 'install-binary', 'clearHistory', 'updateDatabase', 'favicon.ico', 'theme', 'a bbbbbbb', 'test?path']) {
    assert.throws(() => normalizeReportSettings({ agent_report_path: path }));
  }
  assert.match(generateReportPath(), /^\/u\/[A-Za-z0-9_-]{24}$/);
  assert.notEqual(generateReportPath(), generateReportPath());
  assert.equal(matchAgentReportRoute(new URL(panel + '/update'), { agent_allow_legacy_update: 'false' }), true);
  assert.equal(matchAgentReportRoute(new URL(panel + '/update'), policy), true);
  assert.equal(matchAgentReportRoute(new URL(ingest + '/admin'), { ...policy, agent_report_host_block_web: 'false' }), null);
});

test('admin rejects the active panel host before any settings writes', async () => {
  const env = { API_SECRET: crypto.randomUUID() };
  const sys = { jwt_secret: crypto.randomUUID(), password: crypto.randomUUID() };
  const request = new Request(panel + '/admin/api', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await generateToken(env, sys) },
    body: JSON.stringify({ action: 'save_settings', settings: { agent_report_host: 'HTTPS://Panel.Example.COM:443/' } })
  });
  const result = await handleAdminAPI(request, env, sys);
  assert.equal(result.status, 400);
  assert.match(await result.text(), /面板域名/);
});

test('installer stays on the panel and each transport uses the full endpoint', () => {
  assert.equal(buildReportUrl(panel, REPORT_DEFAULTS), panel + '/update');
  assert.equal(buildReportUrl(panel, { agent_report_host: policy.agent_report_host }), ingest + '/update');
  assert.equal(buildReportUrl(panel, { agent_report_path: policy.agent_report_path }), panel + policy.agent_report_path);
  for (const targetOs of ['linux', 'mac', 'windows', 'docker']) {
    for (const build of [buildCustomInstallCommand, buildAutoDiscoveryInstallCommand]) {
      const command = build({ host: panel, targetOs, reportUrl: buildReportUrl(panel, policy) });
      assert.ok(command.includes(endpoint));
      if (targetOs !== 'docker') assert.ok(command.includes(panel + '/install-agent.'));
    }
  }
});

test('isolation precedes assets, CORS, and DO with warm D1 settings cache, including streaming and WS guards', async () => {
  clearSiteSettingsCache();
  let settingsReads = 0;
  const jwtSecret = '0'.repeat(64);
  const storedSiteOptions = JSON.stringify({
    jwt_secret: jwtSecret,
    ...policy,
    agent_report_host_only: 'true',
    agent_allow_legacy_update: 'false',
    agent_ws_require_handshake_auth: 'true'
  });
  const env = {
    API_SECRET: crypto.randomUUID(),
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async first() {
            assert.match(sql, /settings/);
            settingsReads++;
            return { value: storedSiteOptions };
          },
          async all() {
            assert.match(sql, /settings/);
            return { results: [] };
          }
        };
      }
    },
    get METRICS_BROADCASTER() { assert.fail('DO'); },
    get ASSETS() { assert.fail('assets'); }
  };
  const call = (url, init) => worker.fetch(new Request(url, init), env, {});
  for (const url of ['/', '/update', '/admin', '/api/config', '/api/ws', '/.well-known/test', '/mcp', '/oauth/authorize', '/install-agent.sh', '/static/main.js', '/favicon.ico'].map(p => ingest + p).concat(panel + policy.agent_report_path, panel + '/update')) {
    for (const method of ['GET', 'OPTIONS', 'POST']) {
      const result = await call(url, { method });
      assert.equal(result.status, 404);
      assert.equal(await result.text(), '');
    }
  }
  assert.equal((await call(endpoint)).status, 426);
  for (const headers of [{}, { 'X-CFSM-Secret': 'wrong' }, { Authorization: 'Bearer wrong' }, { 'X-CFSM-Secret': env.API_SECRET, Authorization: 'Bearer wrong' }]) {
    assert.equal((await call(endpoint, { headers: { Upgrade: 'websocket', ...headers } })).status, 401);
  }
  const body = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(65536)); } });
  assert.equal((await call(endpoint, { method: 'POST', body, duplex: 'half' })).status, 413);
  assert.equal((await call(endpoint, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await call(panel + '/__do/health')).status, 401);
  // Warm isolate cache serves all routing checks with only one initial D1 read.
  assert.equal(settingsReads, 1);
  clearSiteSettingsCache();
});

test('routing policy D1 reads use singleflight, fail closed on cold D1 error, and keep cached isolation on warm D1 error', async t => {
  clearSiteSettingsCache();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(console, 'error', () => {});
  let reads = 0;
  let failNext = false;
  const storedSiteOptions = JSON.stringify({ jwt_secret: '1'.repeat(64), ...policy });
  const env = {
    API_SECRET: crypto.randomUUID(),
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async first() {
            assert.match(sql, /settings/);
            reads++;
            if (failNext) throw new Error('d1 unavailable');
            return { value: storedSiteOptions };
          },
          async all() { return { results: [] }; }
        };
      }
    },
    get ASSETS() { assert.fail('assets'); },
    get METRICS_BROADCASTER() { assert.fail('DO'); }
  };
  const get = () => worker.fetch(new Request(ingest + '/admin'), env, {});
  const burst = await Promise.all(Array.from({ length: 20 }, get));
  assert.ok(burst.every(response => response.status === 404));
  assert.equal(reads, 1);

  // Warm isolate retains last known isolation policy when D1 transiently fails after TTL.
  t.mock.timers.tick(120_001);
  failNext = true;
  assert.equal((await get()).status, 404);
  assert.equal(reads, 2);

  // Cold isolate with D1 outage fails closed (empty 503) instead of exposing panel routes.
  clearSiteSettingsCache();
  const failed = await get();
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), '');
  assert.equal(reads, 3);

  failNext = false;
  assert.equal((await get()).status, 404);
  assert.equal(reads, 4);
  clearSiteSettingsCache();
});

test('REST and MCP share D1 routing policy without any KV binding while public endpoints and masked reads omit secrets', async t => {
  clearSiteSettingsCache();
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  t.after(async () => {
    clearSiteSettingsCache();
    await mf.dispose();
  });
  const env = { ...await mf.getBindings(), API_SECRET: crypto.randomUUID(), MCP_API_KEY: crypto.randomUUID() };
  const call = (path, method = 'GET', body) => worker.fetch(new Request(panel + path, {
    method, headers: { 'X-API-Key': env.MCP_API_KEY }, body: JSON.stringify(body)
  }), env, { waitUntil() {} });
  const settings = '/api/v1/settings';
  assert.equal((await call(settings, 'PATCH', { agent_report_host: panel })).status, 400);
  assert.equal((await call(settings, 'PATCH', { surge_shield_req_10s: 19 })).status, 400);
  const saved = await call(settings, 'PATCH', { ...policy, ...security });
  assert.equal(saved.status, 200, await saved.clone().text());
  const assertPrivate = async response => {
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const secret of [...Object.values(policy), security.cf_waf_token]) assert.equal(text.includes(secret), false);
  };
  await assertPrivate(saved);
  env.ASSETS = { fetch: async () => new Response('<html><head></head><body></body></html>') };
  await assertPrivate(await call('/'));
  const getTheme = t.mock.method(globalThis, 'fetch', async () => Response.json({ themes: [] }));
  await assertPrivate(await call('/theme'));
  getTheme.mock.restore();
  for (const path of [settings, settings + '?include_secrets=false', '/api/config', '/api/v1/openapi.json', '/api/v1/backup/export']) await assertPrivate(await call(path));
  await assertPrivate(await call('/mcp', 'POST', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cfsm_get_settings', arguments: {} }
  }));
  const mcpCommand = include_secrets => call('/mcp', 'POST', {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'cfsm_generate_probe_command', arguments: { mode: 'auto_discovery', include_secrets } }
  });
  await assertPrivate(await mcpCommand(false));
  assert.ok((await (await mcpCommand(true)).text()).includes(endpoint));
  const full = (await (await call(settings + '?include_secrets=true')).json()).data.settings;
  assert.deepEqual(normalizeReportSettings(full), { ...REPORT_DEFAULTS, ...policy });
  // Unrelated PATCH via REST API must also preserve saved report policy fields.
  assert.equal((await call(settings, 'PATCH', { site_title: 'API Patch', is_public: 'false' })).status, 200);
  const afterApiPatch = (await (await call(settings + '?include_secrets=true')).json()).data.settings;
  assert.deepEqual(normalizeSecuritySettings(afterApiPatch), security);
  assert.deepEqual(normalizeReportSettings(afterApiPatch), { ...REPORT_DEFAULTS, ...policy });
  assert.equal((await worker.fetch(new Request(ingest + '/'), env, {})).status, 404);
  const upgrades = [];
  env.METRICS_BROADCASTER = { idFromName() {}, get: () => ({ fetch: async r => { upgrades.push(r.url); return { status: 101 }; } }) };
  for (const headers of [{}, { 'X-CFSM-Secret': env.API_SECRET }, { Authorization: 'Bearer ' + env.API_SECRET }]) {
    const result = await worker.fetch(new Request(endpoint, { headers: { Upgrade: 'websocket', ...headers } }), env, {});
    assert.equal(result.status, 101);
  }
  assert.deepEqual(upgrades, Array(3).fill('http://internal/update'));
});

test('external theme partial save_settings without report fields preserves saved ingest policy in D1', async t => {
  clearSiteSettingsCache();
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  t.after(async () => {
    clearSiteSettingsCache();
    await mf.dispose();
  });
  const env = { ...await mf.getBindings(), API_SECRET: crypto.randomUUID() };
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  const initialSys = await loadSiteSettings(env.DB);
  const sys = { ...initialSys, password: 'configured-hash-placeholder' };
  const token = await generateToken(env, sys);
  const adminCall = payload => handleAdminAPI(new Request(panel + '/admin/api', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }), env, sys, null, { waitUntil() {} });

  const fullPolicy = {
    agent_report_host: 'ingest.example.com',
    agent_report_path: '/u/ExternalThemeKeepPath',
    agent_report_host_only: 'true',
    agent_report_host_block_web: 'true',
    agent_allow_legacy_update: 'false',
    agent_ws_require_handshake_auth: 'true'
  };
  const savePolicyRes = await adminCall({
    action: 'save_settings',
    settings: { ...fullPolicy, ...security, site_title: 'Before External Save' }
  });
  assert.equal(savePolicyRes.status, 200, await savePolicyRes.clone().text());

  // Simulate an external theme (e.g. emerald-light) saving unrelated site settings without the 6 report fields.
  const externalThemeSaveRes = await adminCall({
    action: 'save_settings',
    settings: {
      site_title: 'Updated By External Theme',
      is_public: 'false',
      custom_ct: 'ct.example.com'
    }
  });
  assert.equal(externalThemeSaveRes.status, 200, await externalThemeSaveRes.clone().text());

  clearSiteSettingsCache();
  const persisted = await loadSiteSettings(env.DB);
  assert.equal(persisted.is_public, 'false');
  assert.equal(persisted.custom_ct, 'ct.example.com');
  assert.deepEqual(normalizeSecuritySettings(persisted), security);
  assert.deepEqual(normalizeReportSettings(persisted), fullPolicy);

  // Explicit empty value still clears a report field when intentionally sent.
  const explicitClearRes = await adminCall({
    action: 'save_settings',
    settings: { agent_report_path: '', agent_allow_legacy_update: 'true' }
  });
  assert.equal(explicitClearRes.status, 200);
  clearSiteSettingsCache();
  const afterClear = await loadSiteSettings(env.DB);
  assert.equal(afterClear.agent_report_host, fullPolicy.agent_report_host);
  assert.equal(afterClear.agent_report_path, '');
  assert.equal(afterClear.agent_allow_legacy_update, 'true');
  assert.equal(afterClear.agent_report_host_only, 'true');
});
