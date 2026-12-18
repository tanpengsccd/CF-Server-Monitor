import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import zlib from 'node:zlib';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { saveMetricsHistory } from '../src/database/schema.js';
import { clearAllCaches, getLatestMetricsCache } from '../src/utils/cache.js';
import { cacheLatestReportUpdate } from '../src/utils/latestReportCache.js';
import { hasRecentFrontendRealtimeActivity } from '../src/utils/realtimeBroadcastGate.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import {
  clearHarnessCaches,
  createApiToken,
  upsertServerDdnsConfig,
  updateServerDdnsSyncState
} from '../src/services/harnessStorage.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: {
    CARD_ETAG_DB: 'api-v1-card-etag-test-db'
  }
});

const db = await miniflare.getD1Database('CARD_ETAG_DB');

after(async () => {
  await miniflare.dispose();
});

function createEnv(database = db, { doHook = null, corsAllowedOrigins = '' } = {}) {
  return {
    API_SECRET: 'demo_token_placeholder_agent_secret',
    DB: database,
    ...(corsAllowedOrigins ? { CORS_ALLOWED_ORIGINS: corsAllowedOrigins } : {}),
    ...(doHook ? {
      METRICS_BROADCASTER: {
        idFromName: () => 'global',
        get: () => ({ fetch: doHook })
      }
    } : {})
  };
}

async function apiV1Raw(env, token, method, path, { body = undefined, headers = {} } = {}) {
  const res = await worker.fetch(new Request(`https://panel.example.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }), env, { waitUntil(p) { return p; } });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null
  };
}

async function insertMetric(database, server, metrics, timestamp) {
  const write = await saveMetricsHistory(
    database,
    server.id,
    server.history_partition_id,
    metrics,
    server.region || '',
    timestamp,
    metrics.agent_version || ''
  );
  assert.equal(write.ok, true, `saveMetricsHistory failed: ${JSON.stringify(write)}`);
}

test('view=card projection, include_ddns merge/search, and backward compatibility', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = createEnv(db);

  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await saveSiteOptions(db, { is_public: 'true' });

  const { token: fullToken } = await createApiToken(db, { name: 'Card Full', scope: 'full' });
  const { token: readToken } = await createApiToken(db, { name: 'Card Read', scope: 'read' });

  const now = Date.now();
  const bootEpochSec = Math.floor((now - 86_400_000) / 1000);
  const largeExtra = { custom_blob: 'x'.repeat(4096), asn: 64512 };

  const created1 = await apiV1Raw(env, fullToken, 'POST', '/api/v1/servers', {
    body: {
      name: 'Tokyo Edge Card 01',
      server_group: 'Asia',
      region: 'jp',
      tags: ['prod', 'cn2'],
      note: 'Primary edge node',
      price: '29.99',
      currency: '$',
      billing_cycle: 'year',
      expire_date: '2028-01-15',
      auto_renewal: true,
      traffic_limit: '1000',
      traffic_calc_type: 'total',
      traffic_overage_action: 'throttle',
      traffic_throttle_kbps: 512,
      reset_day: 5,
      report_interval: 120,
      custom_ct: 'ct.example.com',
      custom_bd: '0',
      node_1: 'n1.example.com',
      rx_correction: 12,
      asset_meta: {
        provider: 'ExampleCloud',
        instance_id: 'ins-tyo-01',
        ssh_alias: 'tyo-01',
        ssh_host: '192.0.2.10',
        ssh_port: 2222,
        ssh_user: 'ops',
        panel_url: 'https://console.example.com/tyo-01',
        renewal_url: 'https://billing.example.com/tyo-01',
        purpose: 'Edge ingress',
        extra: largeExtra
      }
    }
  });
  assert.equal(created1.status, 201);
  const srv1 = created1.json.data.server;

  const created2 = await apiV1Raw(env, fullToken, 'POST', '/api/v1/servers', {
    body: {
      name: 'Frankfurt Backup 02',
      server_group: 'Europe',
      region: 'de',
      price: '8.00',
      currency: '$',
      billing_cycle: 'month'
    }
  });
  assert.equal(created2.status, 201);
  const srv2 = created2.json.data.server;

  const sampleTs = Math.max(Date.now(), Number(srv1.timestamp || 0) + 1000);
  await insertMetric(db, srv1, {
    cpu: 37.5,
    load_avg: '0.82 0.71 0.65',
    ram_used: 2048,
    ram_total: 4096,
    swap_used: 128,
    swap_total: 1024,
    disk_used: 15360,
    disk_total: 40960,
    net_in_speed: 1_500_000,
    net_out_speed: 2_500_000,
    net_rx: 900_000_000,
    net_tx: 800_000_000,
    net_rx_monthly: 200 * 1024 ** 3,
    net_tx_monthly: 300 * 1024 ** 3,
    processes: 142,
    tcp_conn: 88,
    udp_conn: 14,
    ping_ct: 31.4,
    ping_cu: 36.2,
    ping_cm: 42.8,
    ping_bd: 0,
    loss_ct: 0,
    loss_cu: 1.5,
    loss_cm: 0,
    loss_bd: 0,
    ip_v4: '192.0.2.10',
    ip_v6: '2001:db8::10',
    os: 'Debian 12',
    arch: 'x86_64',
    kernel_version: '6.1.0-28-amd64',
    agent_version: '2.8.8',
    cpu_cores: 4,
    cpu_info: 'Example vCPU',
    boot_time: String(bootEpochSec)
  }, sampleTs);

  await upsertServerDdnsConfig(db, srv1.id, {
    enabled: true,
    domains: ['edge01.example.com', 'edge01-alt.example.net'],
    record_types: 'both',
    proxied: true
  }, now);
  await updateServerDdnsSyncState(db, srv1.id, {
    last_synced_ipv4: '192.0.2.99',
    last_synced_ipv6: '2001:db8::10',
    last_status: 'ok'
  }, now);

  clearAllCaches(db);

  // 1. view=card without include_ddns
  const cardOnly = await apiV1Raw(env, readToken, 'GET', '/api/v1/servers?view=card');
  assert.equal(cardOnly.status, 200);
  assert.equal(cardOnly.json.data.view, 'card');
  assert.equal(cardOnly.json.data.compact, false);

  const c1 = cardOnly.json.data.servers.find(s => s.id === srv1.id);
  assert.ok(c1);
  assert.equal(c1.name, 'Tokyo Edge Card 01');
  assert.equal(c1.server_group, 'Asia');
  assert.equal(c1.region, 'JP');
  assert.equal(c1.tags, 'prod,cn2');
  assert.equal(c1.note, 'Primary edge node');
  assert.equal(c1.is_hidden, false);
  assert.equal(c1.auto_renewal, true);
  assert.equal(c1.traffic_limit, '1000');
  assert.equal(c1.traffic_calc_type, 'total');
  assert.equal(c1.traffic_overage_action, 'throttle');
  assert.equal(c1.traffic_throttle_kbps, 512);
  assert.equal(c1.reset_day, 5);
  assert.equal(c1.traffic_used_percent, 50);
  assert.equal(c1.status, 'online');
  assert.equal(c1.is_online, true);
  assert.equal(c1.last_updated, sampleTs);
  assert.equal(c1.uptime_seconds, Math.floor((sampleTs - bootEpochSec * 1000) / 1000));
  assert.equal(c1.cpu, 37.5);
  assert.equal(c1.load_avg, '0.82 0.71 0.65');
  assert.equal(c1.ram_used, 2048);
  assert.equal(c1.ram_total, 4096);
  assert.equal(c1.ram_percent, 50);
  assert.equal(c1.swap_used, 128);
  assert.equal(c1.swap_total, 1024);
  assert.equal(c1.disk_used, 15360);
  assert.equal(c1.disk_total, 40960);
  assert.equal(c1.disk_percent, 37.5);
  assert.equal(c1.net_in_speed, 1_500_000);
  assert.equal(c1.net_out_speed, 2_500_000);
  assert.equal(c1.net_rx, 900_000_000);
  assert.equal(c1.net_tx, 800_000_000);
  assert.equal(c1.net_rx_monthly, 200 * 1024 ** 3);
  assert.equal(c1.net_tx_monthly, 300 * 1024 ** 3);
  assert.equal(c1.tcp_conn, 88);
  assert.equal(c1.udp_conn, 14);
  assert.equal(c1.ping_ct, 31.4);
  assert.equal(c1.ping_cu, 36.2);
  assert.equal(c1.ping_cm, 42.8);
  assert.equal(c1.ping_bd, false, 'custom_bd=0 must project disabled ping_bd=false');
  assert.equal(c1.loss_bd, false, 'custom_bd=0 must project disabled loss_bd=false');
  assert.equal(c1.ip_v4_address, '192.0.2.10');
  assert.equal(c1.ip_v6_address, '2001:db8::10');
  assert.equal(c1.os, 'Debian 12');
  assert.equal(c1.arch, 'x86_64');
  assert.equal(c1.cpu_cores, 4);
  assert.equal(c1.boot_time, String(bootEpochSec));
  assert.deepEqual(c1.asset_meta, {
    provider: 'ExampleCloud',
    instance_id: 'ins-tyo-01',
    ssh_alias: 'tyo-01',
    ssh_host: '192.0.2.10',
    ssh_port: 2222,
    ssh_user: 'ops',
    panel_url: 'https://console.example.com/tyo-01',
    renewal_url: 'https://billing.example.com/tyo-01',
    purpose: 'Edge ingress'
  });

  // Strictly stripped bloat & internal probe tuning fields
  assert.equal(c1.asset_meta.extra, undefined);
  assert.equal(c1.probe_health, undefined);
  assert.equal(c1.custom_ct, undefined);
  assert.equal(c1.node_1, undefined);
  assert.equal(c1.collect_interval, undefined);
  assert.equal(c1.report_interval, undefined);
  assert.equal(c1.wss_report_interval, undefined);
  assert.equal(c1.history_partition_id, undefined);
  assert.equal(c1.rx_correction, undefined);
  assert.equal(c1.ddns, undefined);

  // 2. view=card&include_ddns=true merges DDNS summary & supports DDNS domain search
  const withDdns = await apiV1Raw(env, readToken, 'GET', '/api/v1/servers?view=card&include_ddns=true');
  assert.equal(withDdns.status, 200);
  const d1 = withDdns.json.data.servers.find(s => s.id === srv1.id);
  const d2 = withDdns.json.data.servers.find(s => s.id === srv2.id);
  assert.deepEqual(d1.ddns, {
    enabled: true,
    domains: ['edge01.example.com', 'edge01-alt.example.net'],
    record_types: 'both',
    proxied: true,
    last_synced_ipv4: '192.0.2.99',
    last_synced_ipv6: '2001:db8::10',
    last_status: 'ok',
    ip_drifted: true
  });
  assert.deepEqual(d2.ddns, {
    enabled: false,
    domains: [],
    record_types: 'both',
    proxied: false,
    last_synced_ipv4: '',
    last_synced_ipv6: '',
    last_status: '',
    ip_drifted: false
  });

  const searchByDdns = await apiV1Raw(env, readToken, 'GET', '/api/v1/servers?view=card&include_ddns=1&search=edge01-alt.example.net');
  assert.equal(searchByDdns.status, 200);
  assert.equal(searchByDdns.json.data.total, 1);
  assert.equal(searchByDdns.json.data.servers[0].id, srv1.id);

  // 3. Unknown view falls back to full default response; compact=true remains backward compatible
  const unknownView = await apiV1Raw(env, readToken, 'GET', '/api/v1/servers?view=unknown');
  assert.equal(unknownView.status, 200);
  assert.equal(unknownView.json.data.view, undefined);
  const full1 = unknownView.json.data.servers.find(s => s.id === srv1.id);
  assert.deepEqual(full1.asset_meta.extra, largeExtra);
  assert.ok(full1.probe_health && typeof full1.probe_health === 'object');
  assert.equal(full1.ddns, undefined);

  const compactRes = await apiV1Raw(env, readToken, 'GET', '/api/v1/servers?compact=true');
  assert.equal(compactRes.status, 200);
  assert.equal(compactRes.json.data.compact, true);
  assert.equal(compactRes.json.data.view, undefined);
  const cmp1 = compactRes.json.data.servers.find(s => s.id === srv1.id);
  assert.equal(cmp1.ram_total, undefined);
  assert.equal(cmp1.ram_percent, 50);
  assert.equal(cmp1.asset_meta.extra, undefined);
  assert.equal(cmp1.ddns, undefined);
});

test('refresh=true clears 30s latestAllCache and 120s DDNS cache', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = createEnv(db);

  const { token } = await createApiToken(db, { name: 'Refresh Test', scope: 'full' });
  const created = await apiV1Raw(env, token, 'POST', '/api/v1/servers', {
    body: { name: 'Cache Penetrate Node', region: 'SG' }
  });
  const srv = created.json.data.server;
  const now = Date.now();

  const baseTs = Math.max(Date.now(), Number(srv.timestamp || 0) + 1000);
  await insertMetric(db, srv, { cpu: 12.5, ip_v4: '192.0.2.21' }, baseTs);
  await upsertServerDdnsConfig(db, srv.id, {
    enabled: true,
    domains: ['before.example.com'],
    record_types: 'A'
  }, baseTs);

  // Prime caches
  const first = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true');
  const firstSrv = first.json.data.servers.find(s => s.id === srv.id);
  assert.equal(firstSrv.cpu, 12.5);
  assert.deepEqual(firstSrv.ddns.domains, ['before.example.com']);
  assert.ok(getLatestMetricsCache().cache, 'latestAllCache should be populated');

  // Write newer metric row and DDNS row directly in D1 without invalidating Worker caches
  await insertMetric(db, srv, { cpu: 88.2, ip_v4: '192.0.2.21' }, baseTs + 2_000);
  await db.prepare('UPDATE server_ddns_configs SET domain = ? WHERE server_id = ?')
    .bind('after.example.com', srv.id).run();

  // Normal request hits 30s metrics cache + 120s DDNS cache
  const cached = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true');
  const cachedSrv = cached.json.data.servers.find(s => s.id === srv.id);
  assert.equal(cachedSrv.cpu, 12.5);
  assert.deepEqual(cachedSrv.ddns.domains, ['before.example.com']);

  // refresh=true penetrates both caches
  const refreshed = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true&refresh=true');
  const refreshedSrv = refreshed.json.data.servers.find(s => s.id === srv.id);
  assert.equal(refreshedSrv.cpu, 88.2);
  assert.deepEqual(refreshedSrv.ddns.domains, ['after.example.com']);
});

test('live=true overlays Worker/DO latest replay without waking agents or overwriting static/IP/monthly fields', async () => {
  await db.prepare('DELETE FROM metrics_history').run();
  await db.prepare('DELETE FROM servers').run();
  await db.prepare('DELETE FROM server_asset_meta').run();
  await db.prepare('DELETE FROM server_ddns_configs').run();
  clearAllCaches(db);
  clearHarnessCaches(db);

  let doCalls = 0;
  let doMode = 'ok';
  let targetServerId = '';
  let liveTs = 0;

  const env = createEnv(db, {
    doHook: async (url, init) => {
      doCalls++;
      if (doMode === 'error') {
        throw new Error('simulated DO outage');
      }
      const reqUrl = new URL(String(url));
      assert.equal(reqUrl.pathname, '/latest-report-updates');
      const body = JSON.parse(init.body);
      assert.ok(body.serverIds.includes(targetServerId));
      return new Response(JSON.stringify({
        updates: [{
          serverId: targetServerId,
          reportTs: liveTs,
          samples: [
            {
              ts: liveTs - 2000,
              data: { cpu: 41.0, ping_ct: 29 }
            },
            {
              ts: liveTs,
              data: {
                cpu: 73.4,
                load_avg: '1.90 1.40 1.10',
                ram_used: 3072,
                net_in_speed: 9_800_000,
                net_out_speed: 6_400_000,
                ping_ct: 24.5,
                loss_ct: 0,
                // Attempted masked/zero values MUST NOT overwrite D1 IP or monthly traffic
                ip_v4: '1',
                ip_v6: '0',
                net_rx_monthly: 0,
                net_tx_monthly: 0
              }
            }
          ]
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });

  const { token } = await createApiToken(db, { name: 'Live Overlay', scope: 'full' });
  const created = await apiV1Raw(env, token, 'POST', '/api/v1/servers', {
    body: { name: 'Live Replay Node', region: 'HK', traffic_limit: '500' }
  });
  const srv = created.json.data.server;
  targetServerId = srv.id;

  const d1Ts = Math.max(Date.now(), Number(srv.timestamp || 0) + 1000);
  liveTs = d1Ts + 3_000;

  await insertMetric(db, srv, {
    cpu: 15.0,
    load_avg: '0.20 0.20 0.20',
    ram_used: 1024,
    ram_total: 4096,
    disk_used: 10000,
    disk_total: 40000,
    net_in_speed: 100_000,
    net_out_speed: 200_000,
    net_rx_monthly: 100 * 1024 ** 3,
    net_tx_monthly: 50 * 1024 ** 3,
    ping_ct: 50,
    loss_ct: 2,
    ip_v4: '198.51.100.42',
    ip_v6: '2001:db8::42'
  }, d1Ts);

  clearAllCaches(db);

  // 1. DO fallback path when Worker isolate cache has no entry
  const liveDoRes = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&live=true');
  assert.equal(liveDoRes.status, 200);
  assert.equal(doCalls, 1, 'Should make a single DO /latest-report-updates request');
  assert.equal(hasRecentFrontendRealtimeActivity(), false, 'live=true must never call markFrontendRealtimeActive()');

  const liveSrv = liveDoRes.json.data.servers.find(s => s.id === srv.id);
  assert.equal(liveSrv.cpu, 73.4, 'Should overlay the last (newest) sample');
  assert.equal(liveSrv.load_avg, '1.90 1.40 1.10');
  assert.equal(liveSrv.ram_used, 3072);
  assert.equal(liveSrv.ram_total, 4096, 'Omitted ram_total in replay must preserve D1 value');
  assert.equal(liveSrv.net_in_speed, 9_800_000);
  assert.equal(liveSrv.net_out_speed, 6_400_000);
  assert.equal(liveSrv.ping_ct, 24.5);
  assert.equal(liveSrv.loss_ct, 0);
  assert.equal(liveSrv.last_updated, liveTs);
  assert.equal(liveSrv.ip_v4_address, '198.51.100.42', 'Must never overwrite real IPv4 from D1');
  assert.equal(liveSrv.ip_v6_address, '2001:db8::42', 'Must never overwrite real IPv6 from D1');
  assert.equal(liveSrv.net_rx_monthly, 100 * 1024 ** 3, 'Must never overwrite monthly rx from D1');
  assert.equal(liveSrv.net_tx_monthly, 50 * 1024 ** 3, 'Must never overwrite monthly tx from D1');

  // 2. DO failure silently degrades to D1 metrics without breaking response
  doMode = 'error';
  const degradedRes = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&live=true');
  assert.equal(degradedRes.status, 200);
  const d1Srv = degradedRes.json.data.servers.find(s => s.id === srv.id);
  assert.equal(d1Srv.cpu, 15.0);
  assert.equal(d1Srv.last_updated, d1Ts);

  // 3. Stale DO replay (older than D1 timestamp) must NOT regress D1 metrics
  doMode = 'ok';
  const prevLiveTs = liveTs;
  liveTs = d1Ts - 5_000;
  const staleRes = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&live=true');
  assert.equal(staleRes.status, 200);
  const staleSrv = staleRes.json.data.servers.find(s => s.id === srv.id);
  assert.equal(staleSrv.cpu, 15.0, 'Older replay sample must not overwrite newer D1 metrics');
  assert.equal(staleSrv.last_updated, d1Ts);
  liveTs = prevLiveTs;

  // 4. Fresh Worker isolate cache avoids DO call completely (0 DO fetches)
  const workerTs = liveTs + 2_000;
  cacheLatestReportUpdate(srv.id, [
    { ts: workerTs, data: { cpu: 55.5, ping_ct: 19.2, ip_v4: '0', net_rx_monthly: 0 } }
  ], Date.now());

  const doCallsBeforeWorkerHit = doCalls;
  const workerLiveRes = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&live=1');
  assert.equal(workerLiveRes.status, 200);
  assert.equal(doCalls, doCallsBeforeWorkerHit, 'Fresh Worker isolate cache must avoid calling DO');
  const workerSrv = workerLiveRes.json.data.servers.find(s => s.id === srv.id);
  assert.equal(workerSrv.cpu, 55.5);
  assert.equal(workerSrv.ping_ct, 19.2);
  assert.equal(workerSrv.last_updated, workerTs);
  assert.equal(workerSrv.ip_v4_address, '198.51.100.42');
  assert.equal(workerSrv.net_rx_monthly, 100 * 1024 ** 3);
  assert.equal(hasRecentFrontendRealtimeActivity(), false);
});

test('weak ETag / If-None-Match 304 and Cache-Control: private, no-cache on /api/v1/servers and /api/v1/overview', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = createEnv(db, { corsAllowedOrigins: 'https://app.example.com' });
  const { token } = await createApiToken(db, { name: 'ETag Reader', scope: 'read' });

  // 1. GET /api/v1/servers?view=card&include_ddns=true -> 200 with weak ETag + safe cache headers
  const res1 = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true', {
    headers: { Origin: 'https://app.example.com' }
  });
  assert.equal(res1.status, 200);
  const etag = res1.headers.get('ETag');
  assert.match(etag || '', /^W\/"[0-9a-f]{16}"$/);
  assert.equal(res1.headers.get('Cache-Control'), 'private, no-cache');
  const vary = res1.headers.get('Vary') || '';
  assert.match(vary, /Authorization/i);
  assert.match(vary, /X-API-Key/i);
  assert.match(vary, /Origin/i);
  assert.equal(res1.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com');

  // 2. Matching weak ETag -> 304 Not Modified with empty body + preserved headers
  const res304Exact = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true', {
    headers: {
      'If-None-Match': etag,
      Origin: 'https://app.example.com'
    }
  });
  assert.equal(res304Exact.status, 304);
  assert.equal(res304Exact.text, '');
  assert.equal(res304Exact.headers.get('ETag'), etag);
  assert.equal(res304Exact.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(res304Exact.headers.get('Vary') || '', /Authorization/i);
  assert.match(res304Exact.headers.get('Vary') || '', /X-API-Key/i);
  assert.equal(res304Exact.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com');

  // 3. Matching without W/ prefix & comma-separated multi-value list -> 304
  const strongForm = etag.slice(2);
  const res304Multi = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true', {
    headers: { 'If-None-Match': `"deadbeef00000000", ${strongForm}, W/"1111222233334444"` }
  });
  assert.equal(res304Multi.status, 304);
  assert.equal(res304Multi.text, '');

  // 4. Non-matching If-None-Match -> 200 OK
  const resMismatch = await apiV1Raw(env, token, 'GET', '/api/v1/servers?view=card&include_ddns=true', {
    headers: { 'If-None-Match': 'W/"0000000000000000"' }
  });
  assert.equal(resMismatch.status, 200);
  assert.equal(resMismatch.headers.get('ETag'), etag);
  assert.equal(resMismatch.json.ok, true);

  // 5. GET /api/v1/overview -> 200 + 304 across ticks (ignores volatile overview.timestamp)
  const ov1 = await apiV1Raw(env, token, 'GET', '/api/v1/overview');
  assert.equal(ov1.status, 200);
  assert.equal(typeof ov1.json.data.timestamp, 'number');
  const ovEtag = ov1.headers.get('ETag');
  assert.match(ovEtag || '', /^W\/"[0-9a-f]{16}"$/);
  assert.equal(ov1.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(ov1.headers.get('Vary') || '', /Authorization/i);
  assert.match(ov1.headers.get('Vary') || '', /X-API-Key/i);

  await new Promise(resolve => setTimeout(resolve, 15));
  const ov304 = await apiV1Raw(env, token, 'GET', '/api/v1/overview', {
    headers: { 'If-None-Match': ovEtag }
  });
  assert.equal(ov304.status, 304);
  assert.equal(ov304.text, '');
  assert.equal(ov304.headers.get('ETag'), ovEtag);
  assert.equal(ov304.headers.get('Cache-Control'), 'private, no-cache');

  // 6. OpenAPI spec advertises view, include_ddns, live, and 304 responses
  const openApi = await apiV1Raw(env, token, 'GET', '/api/v1/openapi.json');
  assert.equal(openApi.status, 200);
  const serverParams = openApi.json.paths['/api/v1/servers'].get.parameters.map(p => p.name);
  assert.ok(serverParams.includes('view'));
  assert.ok(serverParams.includes('include_ddns'));
  assert.ok(serverParams.includes('live'));
  assert.ok(openApi.json.paths['/api/v1/servers'].get.responses['304']);
  assert.ok(openApi.json.paths['/api/v1/overview'].get.responses['304']);
});

test('GET /api/v1/servers/:id uses single-row seek on cold latestAllCache and reuses warm cache', async () => {
  clearAllCaches(db);
  clearHarnessCaches(db);
  const env = createEnv(db);
  const { token } = await createApiToken(db, { name: 'Single Seek Test', scope: 'full' });

  const now = Date.now();
  const createdServers = [];
  for (let i = 1; i <= 4; i++) {
    const res = await apiV1Raw(env, token, 'POST', '/api/v1/servers', {
      body: { name: `Seek Node ${i}`, region: 'US' }
    });
    const srv = res.json.data.server;
    await insertMetric(db, srv, { cpu: i * 11, ip_v4: `203.0.113.${i}` }, Math.max(Date.now(), Number(srv.timestamp || 0) + 1000));
    createdServers.push(srv);
  }

  const target = createdServers[0];
  clearAllCaches(db);

  // Instrument DB to track metrics_history queries & batch calls
  let batchCalls = 0;
  const metricsSqls = [];
  const trackedDb = new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop === 'batch') {
        return async (...args) => {
          batchCalls++;
          return await obj.batch(...args);
        };
      }
      if (prop === 'prepare') {
        return (sql) => {
          if (typeof sql === 'string' && sql.includes('metrics_history')) {
            metricsSqls.push(sql.replace(/\s+/g, ' ').trim());
          }
          return obj.prepare(sql);
        };
      }
      const val = Reflect.get(obj, prop, receiver);
      return typeof val === 'function' ? val.bind(obj) : val;
    }
  });

  const trackedEnv = createEnv(trackedDb);

  // 1. Cold latestAllCache -> single-row getLatestMetrics seek, zero db.batch calls
  const coldRes = await apiV1Raw(trackedEnv, token, 'GET', `/api/v1/servers/${target.id}`);
  assert.equal(coldRes.status, 200);
  assert.equal(coldRes.json.data.id, target.id);
  assert.equal(coldRes.json.data.cpu, 11);
  assert.equal(coldRes.json.data.ip_v4_address, '203.0.113.1');
  assert.equal(batchCalls, 0, 'Cold single-server GET must not call db.batch() for full fleet');
  assert.equal(metricsSqls.length, 1, 'Cold single-server GET should perform exactly 1 metrics_history seek');
  assert.match(metricsSqls[0], /LIMIT 1/i);
  assert.equal(getLatestMetricsCache().cache, null, 'Single-server seek should not populate partial latestAllCache');

  // 2. Warm latestAllCache via list endpoint -> subsequent single-server GET does 0 metrics_history reads
  await apiV1Raw(trackedEnv, token, 'GET', '/api/v1/servers?view=card');
  batchCalls = 0;
  metricsSqls.length = 0;

  const warmRes = await apiV1Raw(trackedEnv, token, 'GET', `/api/v1/servers/${target.id}`);
  assert.equal(warmRes.status, 200);
  assert.equal(warmRes.json.data.cpu, 11);
  assert.equal(batchCalls, 0);
  assert.equal(metricsSqls.length, 0, 'Warm latestAllCache should be reused with 0 metrics_history queries');
});

test('50-server view=card&include_ddns=true payload stays compact (~8KB gzip) without asset_meta.extra bloat', async () => {
  await db.prepare('DELETE FROM metrics_history').run();
  await db.prepare('DELETE FROM servers').run();
  await db.prepare('DELETE FROM server_asset_meta').run();
  await db.prepare('DELETE FROM server_ddns_configs').run();
  clearAllCaches(db);
  clearHarnessCaches(db);
  const scaleEnv = createEnv(db);
  const { token } = await createApiToken(db, { name: 'Scale Bench', scope: 'full' });

  const now = Date.now();
  const bootSec = Math.floor((now - 10 * 86_400_000) / 1000);
  for (let i = 1; i <= 50; i++) {
    const created = await apiV1Raw(scaleEnv, token, 'POST', '/api/v1/servers', {
      body: {
        name: `Edge-Node-${String(i).padStart(2, '0')}`,
        server_group: i % 2 === 0 ? 'Asia' : 'Europe',
        region: i % 2 === 0 ? 'JP' : 'DE',
        tags: ['prod', `tier-${i % 3}`],
        note: `Managed fleet node #${i}`,
        price: `${10 + i}.00`,
        currency: '$',
        billing_cycle: 'year',
        expire_date: '2028-06-01',
        traffic_limit: '2000',
        asset_meta: {
          provider: i % 2 === 0 ? 'ExampleCloud' : 'SampleHost',
          instance_id: `ins-${i}`,
          ssh_alias: `node-${i}`,
          ssh_host: `192.0.2.${i}`,
          ssh_port: 2222,
          ssh_user: 'root',
          panel_url: `https://console.example.com/vm/${i}`,
          renewal_url: `https://billing.example.com/vm/${i}`,
          purpose: 'Edge relay',
          extra: { large_notes: 'z'.repeat(1024), seq: i }
        }
      }
    });
    assert.equal(created.status, 201);
    const srv = created.json.data.server;
    await insertMetric(db, srv, {
      cpu: Number(((i * 1.7) % 95).toFixed(1)),
      load_avg: '0.45 0.38 0.30',
      ram_used: 1024 + i * 24,
      ram_total: 4096,
      swap_used: 64,
      swap_total: 1024,
      disk_used: 12000 + i * 100,
      disk_total: 40960,
      net_in_speed: 500_000 + i * 12345,
      net_out_speed: 700_000 + i * 23456,
      net_rx_monthly: i * 10 * 1024 ** 3,
      net_tx_monthly: i * 12 * 1024 ** 3,
      processes: 90 + i,
      tcp_conn: 50 + i,
      udp_conn: 10 + i,
      ping_ct: 30 + (i % 40),
      ping_cu: 35 + (i % 40),
      ping_cm: 40 + (i % 40),
      ping_bd: 28 + (i % 30),
      loss_ct: 0,
      loss_cu: 0,
      loss_cm: 0,
      loss_bd: 0,
      ip_v4: `192.0.2.${i}`,
      os: 'Debian 12',
      arch: 'x86_64',
      cpu_cores: 4,
      boot_time: String(bootSec)
    }, Math.max(Date.now(), Number(srv.timestamp || 0) + 1000));
    if (i % 2 === 0) {
      await upsertServerDdnsConfig(db, srv.id, {
        enabled: true,
        domains: [`node${i}.example.com`],
        record_types: 'A'
      }, now);
    }
  }

  clearAllCaches(db);
  const fullRes = await apiV1Raw(scaleEnv, token, 'GET', '/api/v1/servers');
  const cardRes = await apiV1Raw(scaleEnv, token, 'GET', '/api/v1/servers?view=card&include_ddns=true');
  assert.equal(fullRes.status, 200);
  assert.equal(cardRes.status, 200);
  assert.equal(cardRes.json.data.servers.length, 50);

  const fullBytes = Buffer.byteLength(fullRes.text, 'utf8');
  const cardBytes = Buffer.byteLength(cardRes.text, 'utf8');
  const cardGzipBytes = zlib.gzipSync(Buffer.from(cardRes.text, 'utf8')).length;

  assert.ok(cardBytes < fullBytes, `card payload (${cardBytes}B) must be smaller than full (${fullBytes}B)`);
  assert.ok(cardGzipBytes < 12 * 1024, `50-server card gzip (${cardGzipBytes}B) should stay compact (< 12KB)`);
});
