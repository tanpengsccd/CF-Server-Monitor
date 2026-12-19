import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { buildWorkerBundle } from '../docker/build-worker.mjs';
import worker from '../src/index.js';
import { clearAllCaches, setMetricsHistoryCache } from '../src/utils/cache.js';
import { HISTORY_ALL_QUERY_COLUMNS } from '../src/utils/historyFields.js';
import { createApiToken } from '../src/services/harnessStorage.js';
import { IsolateShield, shieldConfig, isolateShield, syncShieldSettings } from '../src/services/surgeShield.js';
import { clearSiteSettingsCache, loadSiteSettings } from '../src/utils/settings.js';
import { SECURITY_DEFAULTS } from '../src/shared/securitySettings.js';
import { generateToken } from '../src/middleware/auth.js';

const origin = 'https://panel.example.com';

test('bounded guest window, throttled renewals, hysteresis and off', () => {
  const local = new IsolateShield();
  const cfg = { ...shieldConfig(), req10s: 20, cooldownSec: 30 };
  let notices = 0;
  const visit = now => local.visit(cfg, () => notices++, now);
  for (let i = 0; i < 20; i++) assert.equal(visit(0), null);
  for (let i = 0; i < 100; i++) assert.equal(visit(0).reason, 'request_burst');
  assert.equal(notices, 1);
  for (let i = 0; i < 21; i++) visit(29999);
  assert.equal(visit(30000).retryAfterSec, 30);
  assert.equal(notices, 2);
  for (let i = 0; i < 6; i++) visit(59999);
  assert.ok(visit(60000).active);
  assert.equal(visit(71000), null);
  cfg.mode = 'off';
  for (let i = 0; i < 100; i++) assert.equal(visit(80000), null);
});

test('frozen anonymous list, detail, WS and hot/cold history do not reach D1 or DO on warm requests', async t => {
  clearAllCaches();
  t.after(clearAllCaches);
  const app = crypto.randomUUID().slice(0, 24);
  const config = { jwt_secret: '1'.repeat(64), surge_shield_mode: 'always_static', app_password: app };
  let reads = 0, calls = 0;
  const env = {
    API_SECRET: crypto.randomUUID(), MCP_API_KEY: crypto.randomUUID(),
    DB: { prepare(sql) {
      reads++;
      return {
        first: async () => ({ value: JSON.stringify(config) }),
        all: async () => ({ results: /FROM servers/.test(sql)
          ? [{ id: 'visible', ip_v4: '192.0.2.1' }, { id: 'hidden', is_hidden: 1 }] : [] })
      };
    } },
    METRICS_BROADCASTER: { idFromName() {}, get() { calls++; return { fetch: async () => Response.json({ updates: [] }) }; } }
  };
  const call = (path, headers) => worker.fetch(new Request(origin + path, { headers }), env, {});
  const first = await (await call('/api/servers')).json();
  assert.equal(first.shield.mode, 'always_static');
  assert.equal(first.servers.length, 1);
  assert.equal(first.servers[0].ip_v4, '1');
  const warm = reads;
  for (const id of ['visible', 'hidden']) setMetricsHistoryCache(id, 1, HISTORY_ALL_QUERY_COLUMNS.join(', '), [{ cpu: 10 }]);
  for (let i = 0; i < 30; i++) {
    const ws = await call('/api/ws', { Upgrade: 'websocket', 'X-CFSM-Authenticated': '1' });
    assert.equal(ws.status, 503);
    assert.equal(ws.headers.get('Retry-After'), '45');
    assert.equal((await ws.json()).error, 'realtime_paused');
    assert.deepEqual(await (await call('/api/servers?r=' + i)).json(), first);
    assert.equal((await (await call('/api/server?id=visible')).json()).id, 'visible');
    assert.equal((await call('/api/server?id=hidden')).status, 404);
    assert.equal((await (await call('/api/history/all?id=visible&hours=1')).json()).data[0].cpu, 10);
    assert.equal((await (await call('/api/history/all?id=hidden&hours=1')).json()).shieldDegraded, true);
    assert.deepEqual((await (await call('/api/history/all?id=visible')).json()).data, []);
  }
  assert.equal(reads, warm);
  assert.equal(calls, 0);
  const n = isolateShield(env).requests.count(Date.now());
  const jwt = await generateToken(env, config);
  for (const headers of [{ 'X-API-Key': env.MCP_API_KEY }, { 'X-App-Password': app }, { Cookie: 'cfsm_auth=' + jwt }]) {
    const live = await (await call('/api/servers', headers)).json();
    assert.equal(live.servers.length, 2);
    assert.equal(live.shield, undefined);
  }
  assert.equal(isolateShield(env).requests.count(Date.now()), n);
  assert.ok(calls > 0);
});

async function runtime(t) {
  const key = crypto.randomUUID();
  const secret = crypto.randomUUID();
  const mf = new Miniflare({
    modules: true, script: (await buildWorkerBundle()).code, compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'], bindings: { API_SECRET: secret, MCP_API_KEY: key },
    d1Databases: ['DB'], durableObjects: { METRICS_BROADCASTER: { className: 'MetricsBroadcaster', useSQLite: true } },
    outboundService: () => Response.json({ success: false }, { status: 403 })
  });
  t.after(() => mf.dispose());
  const get = (path, headers = {}) => mf.dispatchFetch(origin + path, { headers });
  const save = async settings => {
    const res = await mf.dispatchFetch(origin + '/api/v1/settings', {
      method: 'PATCH', headers: { 'X-API-Key': key }, body: JSON.stringify(settings)
    });
    assert.equal(res.status, 200, await res.clone().text());
  };
  const action = (action, args = {}, token = key) => mf.dispatchFetch(origin + '/admin/api', {
    method: 'POST', headers: token ? { 'X-API-Key': token } : {}, body: JSON.stringify({ action, ...args })
  });
  const status = async () => (await action('surge_shield_status')).json();
  const ws = async (headers = {}) => {
    const response = await get('/api/ws', { Upgrade: 'websocket', ...headers });
    if (!response.webSocket) return { status: response.status, body: await response.json() };
    const socket = response.webSocket;
    const frames = [];
    const closed = new Promise(resolve => socket.addEventListener('close', event => resolve(event.code)));
    socket.addEventListener('message', event => frames.push(JSON.parse(event.data)));
    socket.accept();
    return { socket, frames, closed, status: response.status };
  };
  await get('/api/config');
  const db = await mf.getD1Database('DB');
  await db.prepare('INSERT INTO servers (id, history_partition_id) VALUES (?, ?)').bind('public', 1).run();
  return { key, db, action, status, save, ws, get };
}

test('workerd protects management actions, API readers stay live, DO closes guests on both WS thresholds', { timeout: 45000 }, async t => {
  const { db, action, status, save, ws, get } = await runtime(t);
  const { token } = await createApiToken(db, { name: 'viewer', scope: 'read' });
  for (const name of ['cf_waf_preview', 'cf_waf_apply', 'cf_waf_remove', 'cf_ingest_route_provision', 'surge_shield_status', 'surge_shield_override']) {
    assert.equal((await action(name, {}, null)).status, 401);
    assert.equal((await action(name, {}, token)).status, 403);
  }
  await save({ cf_waf_token: crypto.randomUUID(), surge_shield_ws_concurrent: 5 });
  const preview = await (await action('cf_waf_preview')).json();
  assert.equal(preview.rules.custom.length, 3);
  assert.equal(preview.error, 'permission_denied');
  await db.prepare('INSERT INTO servers (id, history_partition_id, is_hidden) VALUES (?, ?, 1)').bind('private', 2).run();
  const admin = await ws({ 'X-API-Key': token });
  assert.equal(admin.status, 101);
  const subscribed = new Promise(resolve => admin.socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.type === 'subscribed') resolve(message);
  }));
  admin.socket.send(JSON.stringify({ type: 'subscribe', scope: 'all', ids: ['public', 'private'] }));
  assert.equal((await subscribed).count, 2);
  const guests = [];
  for (let i = 0; i < 5; i++) {
    const guest = await ws({ 'X-CFSM-Authenticated': '1', 'X-CFSM-View': 'admin', 'CF-Connecting-IP': '192.0.2.' + (i + 1) });
    assert.equal(guest.status, 101);
    guests.push(guest);
  }
  const extra = await ws({ 'CF-Connecting-IP': '192.0.2.9' });
  assert.equal(extra.status, 503);
  assert.equal(extra.body.shield.reason, 'ws_concurrent');
  for (const guest of guests) {
    assert.equal(await guest.closed, 4008);
    assert.equal(guest.frames.at(-1).type, 'shield_mode');
  }
  assert.equal((await status()).adminWs, 1);
  assert.equal((await status()).guestWs, 0);
  assert.equal((await (await get('/api/servers')).json()).shield.reason, 'ws_concurrent');
  assert.equal((await (await get('/api/servers', { 'X-API-Key': token })).json()).shield, undefined);
  const override = async args => (await action('surge_shield_override', args)).json();
  assert.equal((await override({ command: 'release' })).active, false);
  await save({ surge_shield_ws_concurrent: 30, surge_shield_ws_connect_10s: 5 });
  for (let i = 0; i < 5; i++) (await ws()).socket.close();
  assert.equal((await ws()).body.shield.reason, 'ws_connect_burst');
  assert.equal((await override({ command: 'force', minutes: 15 })).manual, true);
  assert.equal((await ws()).body.shield.reason, 'manual');
  assert.equal((await override({ command: 'release' })).active, false);
  assert.equal((await status()).adminWs, 1);
  admin.socket.close();
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM api_audit_logs WHERE action = 'surge_shield_override'").first()).n, 3);
});

test('workerd isolate burst alerts global DO and always_static immediately closes existing guests', { timeout: 45000 }, async t => {
  const { get, status, save, ws, action } = await runtime(t);
  await save({ surge_shield_req_10s: 20, surge_shield_cooldown_sec: 30 });
  const guest = await ws();
  for (let i = 0; i < 21; i++) await get('/api/config');
  assert.equal((await status()).reason, 'request_burst');
  assert.equal((await (await get('/api/server?id=public')).json()).shield.reason, 'request_burst');
  await action('surge_shield_override', { command: 'release' });
  const next = await ws();
  await save({ surge_shield_mode: 'always_static' });
  assert.deepEqual(await Promise.all([guest.closed, next.closed]), [4008, 4008]);
  assert.equal((await ws()).body.shield.reason, 'always_static');
  await save({ surge_shield_mode: 'off' });
  const live = await ws();
  assert.equal(live.status, 101);
  live.socket.close();
});

test('piggybacked global cooldown freezes one public metrics batch per TTL and resumes after quiet window', async t => {
  clearAllCaches();
  t.after(clearAllCaches);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let calls = 0, batches = 0, reads = 0;
  const until = Date.now() + 30000;
  const env = {
    API_SECRET: crypto.randomUUID(),
    DB: {
      prepare(sql) {
        reads++;
        return {
          bind() { return this; },
          first: async () => ({ value: JSON.stringify({ jwt_secret: '2'.repeat(64), show_three_net_details: 'false',
            surge_shield_snapshot_ttl_sec: '10' }) }),
          all: async () => ({ results: /FROM servers/.test(sql)
            ? [{ id: 'one', history_partition_id: 1 }, { id: 'two', history_partition_id: 2, is_hidden: 1 }] : [] })
        };
      },
      async batch(statements) {
        batches++;
        return statements.map(() => ({ results: [{ timestamp: Date.now(), cpu: batches }] }));
      }
    },
    METRICS_BROADCASTER: {
      idFromName() {},
      get: () => ({ fetch: async () => {
        calls++;
        return Response.json({ updates: [], shieldActiveUntil: until, triggerReason: 'ws_concurrent' });
      } })
    }
  };
  const call = path => worker.fetch(new Request(origin + path), env, {});
  const data = await (await call('/api/servers')).json();
  assert.equal(data.shield.reason, 'ws_concurrent');
  const warm = [reads, batches];
  for (const path of ['/api/servers?fresh=1', '/api/server?id=one', '/api/history/all?id=one', '/api/ws']) {
    assert.equal((await (await call(path)).json()).shield.reason, 'ws_concurrent');
  }
  assert.deepEqual([reads, batches], warm);
  assert.equal(calls, 1);
  t.mock.timers.tick(10001);
  const concurrent = await Promise.all(Array.from({ length: 20 }, async () => (await call('/api/server?id=one')).json()));
  assert.ok(concurrent.every(row => row.cpu === data.servers[0].cpu + 1 && row.shield.active));
  assert.equal(batches, warm[1] + 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(20000);
  assert.equal((await (await call('/api/servers')).json()).shield, undefined);
  assert.equal(calls, 2);
});

test('cross-isolate release clears DO-originated shield, unchanged saves keep burst state, corrupt D1 falls back', async t => {
  clearSiteSettingsCache();
  t.after(clearSiteSettingsCache);
  const local = new IsolateShield();
  const future = Date.now() + 60_000;
  local.observe({ shieldActiveUntil: future, triggerReason: 'ws_concurrent', triggeredAt: Date.now(), manual: false });
  assert.equal(local.state.triggerReason, 'ws_concurrent');
  local.observe({ shieldActiveUntil: 0, triggerReason: '', triggeredAt: 0, manual: false });
  assert.equal(local.state.shieldActiveUntil, undefined);

  local.visit({ ...shieldConfig(), req10s: 1, cooldownSec: 60 }, () => {}, Date.now());
  local.visit({ ...shieldConfig(), req10s: 1, cooldownSec: 60 }, () => {}, Date.now());
  assert.equal(local.state.triggerReason, 'request_burst');
  // An unrelated racing 0 from DO must not wipe a freshly triggered isolate request_burst.
  local.observe({ shieldActiveUntil: 0, triggerReason: '', triggeredAt: 0, manual: false });
  assert.equal(local.state.triggerReason, 'request_burst');

  let configureCalls = 0;
  const env = {
    DB: {},
    METRICS_BROADCASTER: {
      idFromName() {},
      get: () => ({ fetch: async () => { configureCalls++; return Response.json({ active: false, shieldActiveUntil: 0 }); } })
    }
  };
  const iso = isolateShield(env);
  iso.visit({ ...shieldConfig(), req10s: 1, cooldownSec: 60 }, () => {}, Date.now());
  iso.visit({ ...shieldConfig(), req10s: 1, cooldownSec: 60 }, () => {}, Date.now());
  assert.equal(iso.state.triggerReason, 'request_burst');
  await syncShieldSettings(env, { ...SECURITY_DEFAULTS }, { surge_shield_mode: 'auto', site_title: 'Renamed' }, { ...SECURITY_DEFAULTS });
  assert.equal(configureCalls, 0);
  assert.equal(iso.state.triggerReason, 'request_burst');
  await syncShieldSettings(env, { ...SECURITY_DEFAULTS, surge_shield_mode: 'off' }, { surge_shield_mode: 'off' }, { ...SECURITY_DEFAULTS });
  assert.equal(configureCalls, 1);
  assert.equal(iso.state.shieldActiveUntil, undefined);

  const corruptDb = {
    prepare: () => ({
      first: async () => ({ value: JSON.stringify({ jwt_secret: '3'.repeat(64), surge_shield_req_10s: 'not-a-number', surge_shield_mode: 'bogus' }) }),
      all: async () => ({ results: [] })
    })
  };
  const loaded = await loadSiteSettings(corruptDb, { forceRefresh: true });
  assert.equal(loaded.surge_shield_req_10s, SECURITY_DEFAULTS.surge_shield_req_10s);
  assert.equal(loaded.surge_shield_mode, SECURITY_DEFAULTS.surge_shield_mode);
});
