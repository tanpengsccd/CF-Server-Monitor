import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import worker from '../src/index.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { generateToken } from '../src/middleware/auth.js';
import { buildReportUrl, generateReportPath, matchAgentReportRoute, normalizeReportSettings, REPORT_DEFAULTS } from '../src/shared/agentReport.js';
import { buildAutoDiscoveryInstallCommand, buildCustomInstallCommand } from '../src/frontend/utils/install-command.js';

const panel = 'https://panel.example.com';
const ingest = 'https://ingest.example.com';
const policy = { agent_report_host: 'ingest.example.com', agent_report_path: '/u/ExamplePath' };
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

test('isolation precedes all assets, CORS, D1 and DO, including streaming and WS guards', async () => {
  const env = {
    API_SECRET: crypto.randomUUID(),
    REPORT_POLICY: { get: async () => ({ ...policy, agent_report_host_only: 'true', agent_allow_legacy_update: 'false', agent_ws_require_handshake_auth: 'true' }) },
    get DB() { assert.fail('D1'); },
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
});

test('routing policy reads are shared and a KV error never falls through to panel assets', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reads = 0;
  const env = {
    API_SECRET: crypto.randomUUID(),
    REPORT_POLICY: {
      async get() {
        if (++reads === 2) throw new Error('unavailable');
        return policy;
      }
    },
    get ASSETS() { assert.fail('assets'); },
    get DB() { assert.fail('D1'); }
  };
  const get = () => worker.fetch(new Request(ingest + '/favicon.ico'), env, {});
  const burst = await Promise.all(Array.from({ length: 20 }, get));
  assert.ok(burst.every(response => response.status === 404));
  assert.equal(reads, 1);
  t.mock.timers.tick(30_001);
  const failed = await get();
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), '');
  assert.equal((await get()).status, 404);
  assert.equal(reads, 3);
});

test('REST and MCP share the routing policy while public endpoints and masked reads omit secrets', async t => {
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'], kvNamespaces: ['REPORT_POLICY'] });
  t.after(() => mf.dispose());
  const env = { ...await mf.getBindings(), API_SECRET: crypto.randomUUID(), MCP_API_KEY: crypto.randomUUID() };
  const call = (path, method = 'GET', body) => worker.fetch(new Request(panel + path, {
    method, headers: { 'X-API-Key': env.MCP_API_KEY }, body: JSON.stringify(body)
  }), env, { waitUntil() {} });
  const settings = '/api/v1/settings';
  assert.equal((await call(settings, 'PATCH', { agent_report_host: panel })).status, 400);
  const saved = await call(settings, 'PATCH', policy);
  assert.equal(saved.status, 200, await saved.clone().text());
  const assertPrivate = async response => {
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const secret of Object.values(policy)) assert.equal(text.includes(secret), false);
  };
  await assertPrivate(saved);
  env.ASSETS = { fetch: async () => new Response('<html><head></head><body></body></html>') };
  await assertPrivate(await call('/'));
  const getTheme = t.mock.method(globalThis, 'fetch', async () => Response.json({ themes: [] }));
  await assertPrivate(await call('/theme'));
  getTheme.mock.restore();
  for (const path of [settings, settings + '?include_secrets=false', '/api/config', '/api/v1/openapi.json']) await assertPrivate(await call(path));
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
  assert.equal((await worker.fetch(new Request(ingest + '/'), env, {})).status, 404);
  const upgrades = [];
  env.METRICS_BROADCASTER = { idFromName() {}, get: () => ({ fetch: async r => { upgrades.push(r.url); return { status: 101 }; } }) };
  for (const headers of [{}, { 'X-CFSM-Secret': env.API_SECRET }, { Authorization: 'Bearer ' + env.API_SECRET }]) {
    const result = await worker.fetch(new Request(endpoint, { headers: { Upgrade: 'websocket', ...headers } }), env, {});
    assert.equal(result.status, 101);
  }
  assert.deepEqual(upgrades, Array(3).fill('http://internal/update'));
});
