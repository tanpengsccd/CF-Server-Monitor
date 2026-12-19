import test from 'node:test';
import assert from 'node:assert/strict';
import { generateEdgeRules, assertStrictlyHostScoped } from '../src/services/cfEdgeRules.js';
import { runEdgeAction } from '../src/services/cfEdgeProtection.js';
import { normalizeSecuritySettings, SECURITY_RANGES } from '../src/shared/securitySettings.js';

const panel = 'panel.example.com';
const settings = { agent_report_host: 'ingest.example.com', agent_report_path: '/u/ExamplePath',
  cf_waf_zone_id: 'test', cf_waf_token: crypto.randomUUID(), ua: 'client (demo)' };
const other = { id: 'one', action: 'skip', expression: 'true', enabled: false, action_parameters: { phases: ['http_ratelimit'] } };
const old = { ref: 'cfsmx_old' };
const ok = result => Response.json({ success: true, result });
const denied = () => Response.json({ success: false }, { status: 403 });

async function run(action, { custom = [], rate = [], dns = [], routes = [], change, cfg = {} } = {}) {
  const writes = [];
  const response = await runEdgeAction({ ...settings, ...cfg }, panel, { action }, async (url, { method, body }) => {
    const path = new URL(url).pathname;
    if (body) writes.push({ path, ...JSON.parse(body) });
    const res = change?.(path, method, writes);
    if (res) return res;
    if (body) return ok({});
    if (path.endsWith('dns_records')) return ok(dns);
    if (path.endsWith('/routes')) return ok(routes);
    if (path.endsWith('entrypoint')) return ok({ rules: path.includes('ratelimit') ? rate : custom });
    if (path.endsWith('/zones')) return ok([{ name: 'example.com', id: 'test' }]);
    return ok({ name: 'example.com' });
  });
  assert.ok(!JSON.stringify(response).includes(settings.cf_waf_token));
  return { ...response, writes };
}

test('security fields validate strictly and only normalize supplied keys', () => {
  assert.deepEqual(normalizeSecuritySettings({ cf_waf_panel_hosts: ' A.Example.com, a.example.com.' }), { cf_waf_panel_hosts: 'a.example.com' });
  for (const [key, [min, max]] of Object.entries(SECURITY_RANGES)) {
    for (const raw of [min - 1, max + 1, 22.5, null, '1e2', true]) assert.throws(() => normalizeSecuritySettings({ [key]: raw }));
    assert.equal(normalizeSecuritySettings({ [key]: min })[key], String(min));
  }
  for (const host of ['*.example.com', 'example.com/path', 'example.com:443', 'example.com,']) {
    assert.throws(() => normalizeSecuritySettings({ cf_waf_panel_hosts: host }));
  }
});

test('edge rules follow ingest migration and reject any unscoped root alternative', () => {
  const { custom, rate } = generateEdgeRules(settings, panel, 'example.com');
  for (const rule of [...custom, ...rate]) {
    assertStrictlyHostScoped(rule, [panel, settings.agent_report_host]);
    for (const expression of [rule.expression + ' or (true)', 'true', '(http.host eq "panel.example.com") and (true) or (false)', rule.expression.replace(panel, 'other.example.com')]) {
      assert.throws(() => assertStrictlyHostScoped({ expression }, [panel, settings.agent_report_host]));
    }
  }
  assert.match(custom[0].expression, /upgrade/);
  assert.ok(custom[1].expression.includes('http.user_agent eq "client (demo)"'));
  assert.ok(custom[2].expression.includes('"/update" "/u/ExamplePath"'));
  assert.ok(rate[0].expression.includes('cf.worker.upstream_zone ne "example.com"'));
  assert.equal(rate[0].ratelimit.requests_per_period, 60);
  const sealed = generateEdgeRules({ ...settings, agent_report_host_only: true, agent_allow_legacy_update: false }, panel, 'example.com');
  assert.ok(!sealed.custom[2].expression.includes('/u/'));
  assert.ok(!sealed.custom[2].expression.includes('/update'));
  assert.ok(sealed.custom[1].expression.includes('and not (http.request.uri.path in {"/u/ExamplePath"}'));
});

test('read-only diff, missing permissions, 404, quota, merge, skip and remove', async () => {
  const preview = await run('cf_waf_preview', { custom: [other, old], cfg: { cf_waf_zone_id: '' } });
  assert.equal(preview.writes.length, 0);
  assert.equal(preview.custom.count, 1);
  assert.deepEqual(preview.custom.diff.before, [old]);
  const failed = await run('cf_waf_apply', { change: denied });
  assert.equal(failed.error, 'permission_denied');
  assert.equal(failed.rules.custom.length, 3);
  assert.equal(failed.writes.length, 0);
  const empty = await run('cf_waf_preview', { change: path => path.endsWith('entrypoint') && new Response(null, { status: 404 }) });
  assert.equal(empty.custom.count, 0);
  const full = await run('cf_waf_apply', { custom: [other, other, other] });
  assert.equal(full.conflict.remaining, 2);
  assert.equal(full.writes.length, 0);
  const applied = await run('cf_waf_apply', { custom: [other, old], rate: [other] });
  assert.equal(applied.rateLimitSkipped, 'occupied_by_other_rule');
  assert.equal(applied.writes.length, 1);
  assert.deepEqual(applied.writes[0].rules, [other, ...applied.rules.custom]);
  const removed = await run('cf_waf_remove', { custom: [other, old], rate: [old, other] });
  assert.deepEqual(removed.writes.map(w => w.rules), [[other], [other]]);
});

test('fail closed on concurrent changes and retry only mitigation timeout errors', async () => {
  let reads = 0;
  const changed = await run('cf_waf_apply', { change: path => path.includes('firewall') && ++reads === 2 && ok({ rules: [other] }) });
  assert.equal(changed.error, 'changed');
  assert.equal(changed.writes.length, 0);
  const result = await run('cf_waf_apply', {
    change: (path, method, writes) => method === 'PUT' && writes.length === 2 &&
      Response.json({ errors: [{ message: 'invalid mitigation_timeout' }] }, { status: 400 })
  });
  assert.equal(result.mitigationTimeout, 60);
  assert.deepEqual(result.writes.slice(1).map(w => w.rules[0].ratelimit.mitigation_timeout), [10, 60]);
});

test('route provision respects DNS, script ownership, zone boundaries and shows two manual steps', async () => {
  const provision = options => run('cf_ingest_route_provision', options);
  assert.equal((await provision({ dns: [{ type: 'AAAA', content: '2001:db8::1' }] })).writes.length, 0);
  assert.equal((await provision({ cfg: { agent_report_host: 'badexample.com' } })).error, 'zone_mismatch');
  const refused = await provision({ change: path => path.endsWith('/routes') && denied() });
  assert.equal(refused.manual.length, 2);
  assert.equal(refused.permission, 'Workers Routes Edit');
  assert.equal(refused.writes.length, 0);
  const created = await provision();
  assert.equal(created.writes.length, 2);
  assert.equal(created.writes[0].content, '100::');
  assert.equal(created.writes[0].proxied, true);
  assert.equal(created.writes[1].pattern, 'ingest.example.com/*');
  assert.equal((await provision({ dns: [created.writes[0]], routes: [created.writes[1]] })).writes.length, 0);
  assert.equal((await provision({ routes: [{ ...created.writes[1], script: 'other' }] })).error, 'route_conflict');
  assert.equal((await provision({ routes: [{ pattern: 'ingest.example.com', script: 'cf-server-monitor' }] })).error, 'route_conflict');
  assert.equal((await provision({ routes: [{ pattern: 'ingest.example.com*', script: 'cf-server-monitor' }] })).error, 'route_conflict');
});

test('PUT strips Cloudflare read-only rule metadata while preserving all writable fields, order, and empty entrypoints', async () => {
  const richOther = {
    id: 'rule-keep-1',
    ref: 'custom_keep',
    version: '7',
    last_updated: '2026-01-01T00:00:00Z',
    categories: ['legacy'],
    action: 'skip',
    description: 'Keep other domain intact',
    expression: '(http.host eq "other.example.com")',
    enabled: false,
    logging: { enabled: true },
    action_parameters: { phases: ['http_ratelimit'], products: ['waf'] }
  };
  const secondOther = {
    id: 'rule-keep-2',
    ref: 'custom_keep_2',
    version: '2',
    last_updated: '2026-01-02T00:00:00Z',
    action: 'managed_challenge',
    description: 'Second preserved rule',
    expression: '(http.host eq "other2.example.com")',
    enabled: true
  };
  const applied = await run('cf_waf_apply', {
    custom: [richOther, old, secondOther],
    change: path => path.includes('ratelimit') && ok({ id: 'rs_rl', phase: 'http_ratelimit', kind: 'zone', version: '2' })
  });
  assert.equal(applied.success, true);
  assert.equal(applied.writes.length, 2);
  const putCustom = applied.writes[0].rules;
  assert.equal(putCustom.length, 5);
  assert.deepEqual(putCustom[0], {
    id: 'rule-keep-1',
    ref: 'custom_keep',
    action: 'skip',
    description: 'Keep other domain intact',
    expression: '(http.host eq "other.example.com")',
    enabled: false,
    logging: { enabled: true },
    action_parameters: { phases: ['http_ratelimit'], products: ['waf'] }
  });
  assert.deepEqual(putCustom[1], {
    id: 'rule-keep-2',
    ref: 'custom_keep_2',
    action: 'managed_challenge',
    description: 'Second preserved rule',
    expression: '(http.host eq "other2.example.com")',
    enabled: true
  });
  assert.equal('version' in putCustom[0], false);
  assert.equal('last_updated' in putCustom[0], false);
  assert.equal('categories' in putCustom[0], false);
  const wrongPhase = await run('cf_waf_apply', {
    change: path => path.includes('ratelimit') && ok({ id: 'rs_wrong', phase: 'http_request_firewall_custom' })
  });
  assert.equal(wrongPhase.error, 'invalid_response');
  assert.equal(wrongPhase.writes.length, 0);
});

test('Cloudflare quota errors carry slot counts and malformed entrypoints never allow PUT', async () => {
  const result = await run('cf_waf_apply', { custom: [other], change: (_, method) => method === 'PUT' &&
    Response.json({ errors: [{ message: 'maximum number of rules exceeded' }] }, { status: 400 }) });
  assert.deepEqual(result.conflict, { phase: 'custom', used: 1, remaining: 4, required: 3 });
  assert.deepEqual(result.written, []);
  const malformed = await run('cf_waf_apply', { change: path => path.includes('ratelimit') && ok({}) });
  assert.equal(malformed.error, 'invalid_response');
  assert.equal(malformed.writes.length, 0);
  const disabled = await run('cf_waf_apply', { rate: [old], cfg: { cf_waf_rate_limit_enabled: 'false' } });
  assert.deepEqual(disabled.writes[1].rules, []);
  const missing = await run('cf_waf_preview', { cfg: { cf_waf_token: '', cf_waf_reuse_cf_token: 'false' } });
  assert.equal(missing.error, 'missing_token');
  assert.equal(missing.rules.rate.length, 1);
});

test('workerd admin writes only to simulated Cloudflare, merges, removes and records secret-free audit', { timeout: 20000 }, async t => {
  const { Miniflare } = await import('miniflare');
  const { buildWorkerBundle } = await import('../docker/build-worker.mjs');
  const key = crypto.randomUUID();
  const stored = { custom: [other, old], rate: [other] };
  const writes = [];
  const mf = new Miniflare({
    modules: true, script: (await buildWorkerBundle()).code, compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'], bindings: { API_SECRET: crypto.randomUUID(), MCP_API_KEY: key },
    d1Databases: ['DB'],
    durableObjects: { METRICS_BROADCASTER: { className: 'MetricsBroadcaster', useSQLite: true } },
    outboundService: async req => {
      const url = new URL(req.url);
      if (url.hostname !== 'api.cloudflare.com' || req.headers.get('Authorization') !== 'Bearer ' + settings.cf_waf_token) return denied();
      const path = url.pathname;
      const phase = path.includes('ratelimit') ? 'rate' : 'custom';
      if (req.method === 'GET') {
        if (path.endsWith('/entrypoint')) return ok({ rules: stored[phase] });
        if (path.endsWith('/test')) return ok({ name: 'example.com' });
        if (path.endsWith('/dns_records') || path.endsWith('/routes')) return ok([]);
        return denied();
      }
      const data = await req.json();
      writes.push([req.method, path]);
      if (req.method === 'PUT') stored[phase] = data.rules;
      return ok({});
    }
  });
  t.after(() => mf.dispose());
  const send = (path, method, data) => mf.dispatchFetch('https://' + panel + path, {
    method, headers: { 'X-API-Key': key }, body: JSON.stringify(data)
  });
  assert.equal((await send('/api/v1/settings', 'PATCH', settings)).status, 200);
  const invoke = async action => (await send('/admin/api', 'POST', { action })).json();
  assert.equal((await invoke('cf_waf_preview')).success, true);
  assert.equal(writes.length, 0);
  assert.equal((await invoke('cf_waf_apply')).rateLimitSkipped, 'occupied_by_other_rule');
  assert.deepEqual(stored.custom[0], other);
  assert.equal(stored.custom.length, 4);
  assert.deepEqual((await invoke('cf_waf_remove')).written, ['custom']);
  assert.deepEqual(stored, { custom: [other], rate: [other] });
  assert.equal((await invoke('cf_ingest_route_provision')).route, 'created');
  const zone = '/client/v4/zones/test';
  const custom = zone + '/rulesets/phases/http_request_firewall_custom/entrypoint';
  assert.deepEqual(writes, [['PUT', custom], ['PUT', custom], ['POST', zone + '/dns_records'], ['POST', zone + '/workers/routes']]);
  const db = await mf.getD1Database('DB');
  const logs = await db.prepare("SELECT * FROM api_audit_logs WHERE action LIKE 'cf_%'").all();
  assert.equal(logs.results.length, 4);
  for (const value of [settings.cf_waf_token, settings.agent_report_host, settings.agent_report_path]) {
    assert.ok(!JSON.stringify(logs.results).includes(value));
  }
});
