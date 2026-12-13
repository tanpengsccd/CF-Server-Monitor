import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import { createApiToken, clearHarnessCaches } from '../src/services/harnessStorage.js';
import {
  normalizeTrafficOverageAction,
  normalizeTrafficThrottleKbps,
  normalizeTrafficOveragePolicy
} from '../src/utils/traffic.js';
import { evaluateServerProbeHealth } from '../src/services/assetManager.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: {
    OVERAGE_DB: 'traffic-overage-health-test-db'
  }
});
const db = await miniflare.getD1Database('OVERAGE_DB');

after(async () => {
  await miniflare.dispose();
});

async function apiV1(env, token, method, path, body = undefined) {
  const res = await worker.fetch(new Request(`https://monitor.example.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }), env, { waitUntil(p) { return p; } });
  return { status: res.status, json: await res.json() };
}

test('normalizeTrafficOveragePolicy strips stale throttle speed outside throttle mode', () => {
  assert.equal(normalizeTrafficOverageAction('THROTTLE'), 'throttle');
  assert.equal(normalizeTrafficOverageAction('shutdown'), 'shutdown');
  assert.equal(normalizeTrafficOverageAction('invalid'), 'none');
  assert.equal(normalizeTrafficThrottleKbps('1024'), 1024);
  assert.equal(normalizeTrafficThrottleKbps('0'), null);
  assert.equal(normalizeTrafficThrottleKbps('-5'), null);

  assert.deepEqual(normalizeTrafficOveragePolicy('throttle', '512'), {
    traffic_overage_action: 'throttle',
    traffic_throttle_kbps: 512
  });
  assert.deepEqual(normalizeTrafficOveragePolicy('shutdown', '512'), {
    traffic_overage_action: 'shutdown',
    traffic_throttle_kbps: null
  });
  assert.deepEqual(normalizeTrafficOveragePolicy('none', '512'), {
    traffic_overage_action: 'none',
    traffic_throttle_kbps: null
  });
});

test('evaluateServerProbeHealth handles timeout, loss > 50%, disabled probes, and quota policies', () => {
  // Healthy + disabled slot + unconfigured optional node_1..4 D1 defaults (ping=0, loss=null)
  const healthy = evaluateServerProbeHealth(
    { custom_ct: '', custom_cu: '0', custom_cm: '', custom_bd: '' },
    {
      ping_ct: 32,
      loss_ct: 0,
      ping_cu: false,
      loss_cu: false,
      ping_cm: 48,
      loss_cm: 50, // exactly 50% is NOT > 50%
      ping_bd: 60,
      loss_bd: 2,
      ping_node_1: 0,
      loss_node_1: null
    },
    { custom_ct_name: '电信', custom_cm_name: '移动' },
    { isOnline: true, trafficExhausted: false, trafficOverageAction: 'none' }
  );
  assert.equal(healthy.degraded, false);
  assert.equal(healthy.has_timeout, false);
  assert.equal(healthy.has_high_loss, false);
  assert.equal(healthy.degraded_reasons.length, 0);

  // Timeout + high loss (> 50%) + quota throttle
  const degraded = evaluateServerProbeHealth(
    { custom_ct: '', custom_cu: '', custom_cm: '', custom_bd: '', node_1: 'probe.example.net:443' },
    {
      ping_ct: 0,
      loss_ct: 100,
      ping_cu: 42,
      loss_cu: 50.1,
      ping_cm: 55,
      loss_cm: 5,
      ping_bd: 40,
      loss_bd: 0,
      ping_node_1: 0,
      loss_node_1: 100
    },
    { custom_ct_name: '电信', custom_cu_name: '联通', node_1_name: '香港检测' },
    {
      isOnline: true,
      trafficExhausted: true,
      trafficOverageAction: 'throttle',
      trafficThrottleKbps: 512,
      resetDay: 15
    }
  );
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.has_timeout, true);
  assert.equal(degraded.has_high_loss, true);
  assert.ok(degraded.degraded_reasons.some(r => r.code === 'traffic_throttle' && r.detail.includes('512')));
  assert.ok(degraded.timed_out_probes.some(p => p.key === 'ct' && p.label === '电信'));
  assert.ok(degraded.timed_out_probes.some(p => p.key === 'node_1' && p.label === '香港检测'));
  assert.ok(degraded.high_loss_probes.some(p => p.key === 'cu' && p.loss === 50.1));

  // Exhausted + shutdown offline carries traffic_shutdown reason
  const shutdown = evaluateServerProbeHealth(
    {},
    null,
    null,
    {
      isOnline: false,
      trafficExhausted: true,
      trafficOverageAction: 'shutdown',
      resetDay: 1
    }
  );
  assert.equal(shutdown.degraded, true);
  assert.equal(shutdown.degraded_reasons[0].code, 'traffic_shutdown');
  assert.ok(shutdown.degraded_reasons[0].detail.includes('1'));
});

test('REST API v1 persists traffic_overage_action / throttle_kbps and exposes probe_health', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = { API_SECRET: 'secret_abc', DB: db };

  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await saveSiteOptions(db, { is_public: 'true', custom_cu_name: '联通线路' });

  const { token } = await createApiToken(db, { name: 'overage-test', scope: 'full' });

  const created = await apiV1(env, token, 'POST', '/api/v1/servers', {
    name: 'JP-Overage-Test',
    traffic_limit: '100',
    reset_day: 5,
    traffic_overage_action: 'throttle',
    traffic_throttle_kbps: 1024,
    include_install_command: false
  });
  assert.equal(created.status, 201);
  const serverId = created.json.data.server.id;
  assert.equal(created.json.data.server.traffic_overage_action, 'throttle');
  assert.equal(created.json.data.server.traffic_throttle_kbps, 1024);
  assert.equal(created.json.data.server.traffic_exhausted, false);

  // Switch to shutdown -> traffic_throttle_kbps must be auto-stripped to null in both API and D1
  const patched = await apiV1(env, token, 'PATCH', `/api/v1/servers/${serverId}`, {
    traffic_overage_action: 'shutdown'
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.traffic_overage_action, 'shutdown');
  assert.equal(patched.json.data.traffic_throttle_kbps, null);
  const rawAfterShutdown = await db.prepare(
    'SELECT traffic_overage_action, traffic_throttle_kbps FROM servers WHERE id = ?'
  ).bind(serverId).first();
  assert.deepEqual(rawAfterShutdown, { traffic_overage_action: 'shutdown', traffic_throttle_kbps: null });

  // Switch back to throttle without throttle speed -> must NOT resurrect stale 1024 from D1
  const backToThrottleNoSpeed = await apiV1(env, token, 'PATCH', `/api/v1/servers/${serverId}`, {
    traffic_overage_action: 'throttle'
  });
  assert.equal(backToThrottleNoSpeed.status, 200);
  assert.equal(backToThrottleNoSpeed.json.data.traffic_overage_action, 'throttle');
  assert.equal(backToThrottleNoSpeed.json.data.traffic_throttle_kbps, null);

  // Switch back to throttle with explicit speed and verify list endpoint returns probe_health object
  await apiV1(env, token, 'PATCH', `/api/v1/servers/${serverId}`, {
    traffic_overage_action: 'throttle',
    traffic_throttle_kbps: 256
  });
  const listed = await apiV1(env, token, 'GET', '/api/v1/servers?refresh=true');
  assert.equal(listed.status, 200);
  const item = listed.json.data.servers.find(s => s.id === serverId);
  assert.ok(item);
  assert.equal(item.traffic_overage_action, 'throttle');
  assert.equal(item.traffic_throttle_kbps, 256);
  assert.ok(item.probe_health && typeof item.probe_health === 'object');
  assert.equal(item.probe_health.degraded, false);
});
