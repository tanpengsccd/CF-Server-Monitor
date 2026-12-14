import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { coerceNumericMetricFields } from '../src/utils/metrics.js';
import { getHistoryMetrics } from '../src/utils/metricsIngestion.js';
import { generateToken } from '../src/middleware/auth.js';
import { loadSiteSettings, saveAppearanceOptions, saveSiteOptions } from '../src/utils/settings.js';
import { clearDashboardLatencyHistoryCache, getDashboardLatencyHistory, initDatabase, saveMetricsHistory } from '../src/database/schema.js';
import { buildHistoryId } from '../src/database/indexOptimization.js';
import {
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS,
  DASHBOARD_LATENCY_WINDOW_BATCH_SIZE
} from '../src/utils/config.js';

function createMiniflare() {
  return new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("OK"); } }',
    d1Databases: { DB: 'dashboard-latency-window-test' }
  });
}

async function createHistoryTable(db) {
  await db.prepare(`
    CREATE TABLE metrics_history (
      id INTEGER PRIMARY KEY,
      timestamp INTEGER,
      ping_ct INTEGER,
      ping_cu INTEGER,
      ping_cm INTEGER,
      ping_bd INTEGER,
      loss_ct INTEGER,
      loss_cu INTEGER,
      loss_cm INTEGER,
      loss_bd INTEGER,
      ping_node_1 INTEGER DEFAULT 0,
      ping_node_2 INTEGER DEFAULT 0,
      ping_node_3 INTEGER DEFAULT 0,
      ping_node_4 INTEGER DEFAULT 0,
      loss_node_1 INTEGER DEFAULT NULL,
      loss_node_2 INTEGER DEFAULT NULL,
      loss_node_3 INTEGER DEFAULT NULL,
      loss_node_4 INTEGER DEFAULT NULL
    )
  `).run();
}

function latencyRow(partitionId, timestamp, value) {
  return `(${buildHistoryId(partitionId, timestamp)}, ${timestamp}, ${value}, ${value + 1}, ${value + 2}, ${value + 3}, ${value % 10}, ${(value + 1) % 10}, ${(value + 2) % 10}, ${(value + 3) % 10})`;
}

test('dashboard latency history samples two hours from D1 into 20 time buckets', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const partitionId = 1;
    const start = Date.UTC(2026, 6, 29, 0, 0, 0);
    const rows = [];
    for (let index = 0; index < 120; index++) {
      rows.push(latencyRow(partitionId, start + index * 60_000, 20 + index));
    }

    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${rows.join(',')}
    `).run();

    const history = await getDashboardLatencyHistory(db, [{
      id: 'server-1',
      history_partition_id: partitionId,
      timestamp: start
    }], {
      now: start + 120 * 60_000,
      cache: false
    });

    const window = history.get('server-1');
    assert.equal(window.ping.length, 20);
    assert.equal(window.loss.length, 20);
    assert.equal(new Set(window.ping.map(point => point.ts)).size, 20);
    assert.equal(window.ping.every(point => point.ct >= 20), true);
    assert.equal(window.loss.every(point => point.ct >= 0 && point.ct <= 100), true);
  } finally {
    await miniflare.dispose();
  }
});

test('dashboard latency window config exposes the public contract', () => {
  assert.equal(DASHBOARD_LATENCY_WINDOW_POINTS, 20);
  assert.equal(DASHBOARD_LATENCY_WINDOW_HOURS, 2);
});

test('dashboard latency history preserves empty buckets inside the window', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const partitionId = 3;
    const now = Date.UTC(2026, 6, 29, 4, 0, 0);
    const queryStart = now - DASHBOARD_LATENCY_WINDOW_HOURS * 60 * 60 * 1000;
    const queryEnd = Math.floor(now / 1000) * 1000 + 1000;
    const intervalMs = Math.max(10_000, Math.ceil((queryEnd - queryStart) / DASHBOARD_LATENCY_WINDOW_POINTS));
    const slotTimestamp = index => queryStart + index * intervalMs + 1000;

    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES
        ${latencyRow(partitionId, slotTimestamp(0), 20)},
        ${latencyRow(partitionId, slotTimestamp(5), 50)},
        ${latencyRow(partitionId, slotTimestamp(19), 90)}
    `).run();

    const history = await getDashboardLatencyHistory(db, [{
      id: 'server-gap',
      history_partition_id: partitionId,
      timestamp: queryStart
    }], {
      now,
      cache: false
    });

    const window = history.get('server-gap');
    assert.equal(window.ping.length, DASHBOARD_LATENCY_WINDOW_POINTS);
    assert.equal(window.loss.length, DASHBOARD_LATENCY_WINDOW_POINTS);
    assert.equal(window.ping[0].ct, 20);
    assert.deepEqual(window.ping[1], { ts: queryStart + intervalMs });
    assert.deepEqual(window.loss[1], window.ping[1]);
    assert.equal(window.ping[5].ct, 50);
    assert.deepEqual(window.ping[6], { ts: queryStart + 6 * intervalMs });
    assert.deepEqual(window.loss[6], window.ping[6]);
    assert.equal(window.ping[19].ct, 90);
    assert.equal(window.ping[5].ts, queryStart + 5 * intervalMs);
  } finally {
    await miniflare.dispose();
  }
});

test('live probe samples distinguish absence, disabled, timeout, unknown loss and zero', () => {
  assert.deepEqual(coerceNumericMetricFields({
    ping_ct: '0.6', loss_ct: '0', ping_cu: null, loss_cu: '100',
    ping_cm: 'false', loss_cm: false, ping_bd: null, loss_bd: null,
    ping_node_1: '0', loss_node_1: '0.25', ping_node_2: null,
    ping_node_3: '', loss_node_3: ' '
  }), {
    ping_ct: 0.6, loss_ct: 0, ping_cu: null, loss_cu: 100,
    ping_cm: false, loss_cm: false, ping_bd: null, loss_bd: null,
    ping_node_1: 0, loss_node_1: 0.25, ping_node_2: null
  });

  // 批量聚合必须忽略空白串和布尔值，不能经 Number(' ') 污染为 0，同时保留真实 0 与小数。
  const latestSample = {
    ts: 2000,
    metrics: { ping_ct: ' ', loss_ct: true, ping_cu: null, loss_cu: null, ping_cm: 'false', loss_cm: 'false' }
  };
  const aggregated = getHistoryMetrics(
    {},
    [
      { ts: 1000, metrics: { ping_ct: '0.6', loss_ct: '0', ping_cu: null, loss_cu: null } },
      latestSample
    ],
    latestSample
  );
  assert.equal(aggregated.ping_ct, 0.6);
  assert.equal(aggregated.loss_ct, 0);
  assert.equal(aggregated.ping_cu, null);
  assert.equal(aggregated.loss_cu, null);
  assert.equal(aggregated.ping_cm, 'false');
  assert.equal(aggregated.loss_cm, 'false');
});

test('public detail and list routes share display settings and D1 probe values for every switch combination', async () => {
  const miniflare = createMiniflare();
  clearAllCaches();
  try {
    const db = await miniflare.getD1Database('DB');
    await initDatabase(db);
    const env = { DB: db, API_SECRET: crypto.randomUUID() };
    const request = async (path, init) => {
      const response = await worker.fetch(new Request('https://example.com' + path, init), env, { waitUntil() {} });
      assert.equal(response.status, 200);
      return response.json();
    };
    const id = 'dashboard-contract';
    await db.prepare('INSERT INTO servers (id, name, history_partition_id, price) VALUES (?, ?, 1, ?)')
      .bind(id, 'Fixture', '12').run();
    const metrics = {
      ping_ct: 0.6, loss_ct: 0, ping_cu: null, loss_cu: 100,
      ping_cm: false, loss_cm: false, ping_bd: null, loss_bd: null,
      ping_node_1: 0, loss_node_1: 0.25, ping_node_2: 42, loss_node_2: null
    };
    const timestamp = Date.now() - 30_000;
    const inserted = await saveMetricsHistory(db, id, 1, {
      ...metrics, ping_ct: '0.6', loss_ct: '0', loss_cm: 'false'
    }, '', timestamp);
    assert.equal(inserted.status, 'inserted');

    const defaults = (await request('/api/server?id=' + id)).sysConfig;
    assert.equal(defaults.display_mode, 'ring');
    assert.equal(defaults.three_net_panel_count, 3);
    assert.equal(defaults.long_history_points, 120);
    assert.equal(defaults.custom_ct_name, '电信');
    assert.equal(defaults.node_4_name, 'Node 4');

    const names = {
      custom_ct_name: 'A', custom_cu_name: 'B', custom_cm_name: 'C', custom_bd_name: 'D',
      node_1_name: 'E', node_2_name: 'F', node_3_name: 'G', node_4_name: 'H'
    };
    const switches = ['show_price', 'show_expire', 'show_tf', 'show_three_net_details'];
    for (let mask = 0; mask < 16; mask++) {
      const flags = Object.fromEntries(switches.map((key, i) => [key, Boolean(mask & (1 << i))]));
      const mode = ['table', 'ring', 'bar'][mask % 3];
      const count = ['0', 8, 9, 2.5][mask % 4];
      await saveSiteOptions(db, {
        ...names, long_history_points: '240',
        ...Object.fromEntries(switches.map(key => [key, String(flags[key])]))
      });
      await saveAppearanceOptions(db, {
        display_mode: mode, theme_options: { three_net_panel_count: count, other: true }
      });
      // 先直达详情，不能依赖列表曾加载外观配置。
      const detail = await request('/api/server?id=' + id);
      const list = await request('/api/servers');
      assert.deepEqual(detail.sysConfig, {
        ...flags, ...names, display_mode: mode, three_net_panel_count: [0, 8, 3, 3][mask % 4],
        long_history_points: 240, latency_window: { hours: 2, points: 20 }
      });
      assert.deepEqual(list.sysConfig, detail.sysConfig);
      assert.equal(list.stats.total, 1);
      assert.deepEqual(list.latestReportUpdates, []);
      assert.deepEqual(detail.latestReportUpdates, []);
      assert.equal('ping' in detail || 'loss' in detail, false);
      const [server] = list.servers;
      for (const item of [server, detail]) {
        assert.equal(item.id, id);
        assert.equal(item.price, '12');
        assert.equal(item.last_updated, timestamp);
        for (const [key, value] of Object.entries(metrics)) assert.equal(item[key], value, key);
      }
      if (!flags.show_three_net_details) {
        assert.deepEqual(server.ping, []);
        assert.deepEqual(server.loss, []);
        continue;
      }
      assert.equal(server.ping.length, 20);
      assert.equal(server.loss.length, 20);
      const ping = server.ping.at(-1);
      const loss = server.loss.at(-1);
      assert.equal(ping.ts, loss.ts);
      assert.ok(ping.ts < timestamp);
      for (const [key, value] of Object.entries(metrics)) {
        const point = key.startsWith('ping_') ? ping : loss;
        assert.equal(point[key.slice(5)], value, key);
      }
      assert.deepEqual(server.ping[0], { ts: server.loss[0].ts });
    }

    // 外置主题只提交自己的键，回读配置和单机公开投影都应保留内置的 0。
    await saveAppearanceOptions(db, { theme_options: { three_net_panel_count: 0 } });
    const token = await generateToken(env, await loadSiteSettings(db));
    const saved = await request('/api/theme_options', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme_options: { defaultViewMode: 'card' } })
    });
    assert.deepEqual(saved.theme_options, { three_net_panel_count: 0, other: true, defaultViewMode: 'card' });
    assert.deepEqual((await request('/api/config')).theme_options, saved.theme_options);
    assert.equal((await request('/api/server?id=' + id)).sysConfig.three_net_panel_count, 0);
  } finally {
    clearAllCaches();
    clearDashboardLatencyHistoryCache();
    await miniflare.dispose();
  }
});

test('dashboard latency history cache is reused for five minutes per server', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const partitionId = 2;
    const start = Date.UTC(2026, 6, 29, 1, 0, 0);
    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${latencyRow(partitionId, start, 30)}
    `).run();

    const server = {
      id: 'server-cache',
      history_partition_id: partitionId,
      timestamp: start
    };
    const first = await getDashboardLatencyHistory(db, [server], {
      now: start + 60_000
    });
    assert.equal(first.get('server-cache').ping.at(-1).ct, 30);

    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${latencyRow(partitionId, start + 60_000, 90)}
    `).run();

    const cached = await getDashboardLatencyHistory(db, [server], {
      now: start + 4 * 60_000
    });
    assert.equal(cached.get('server-cache').ping.at(-1).ct, 30);

    const refreshed = await getDashboardLatencyHistory(db, [server], {
      now: start + 6 * 60_000
    });
    assert.equal(refreshed.get('server-cache').ping.at(-1).ct, 90);
  } finally {
    await miniflare.dispose();
  }
});

test('dashboard latency history batches more than 20 servers and preserves per-server order', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const start = Date.UTC(2026, 6, 29, 2, 0, 0);
    const servers = [];
    const rows = [];
    for (let index = 1; index <= 25; index++) {
      servers.push({
        id: `batch-server-${index}`,
        history_partition_id: index,
        timestamp: start
      });
      rows.push(latencyRow(index, start, 10 + index));
    }

    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${rows.join(',')}
    `).run();

    let batchCalls = 0;
    const wrappedDb = {
      prepare: sql => db.prepare(sql),
      batch: async statements => {
        batchCalls++;
        return db.batch(statements);
      }
    };

    const history = await getDashboardLatencyHistory(wrappedDb, servers, {
      now: start + 60_000,
      cache: false
    });

    assert.equal(batchCalls, Math.ceil(servers.length / DASHBOARD_LATENCY_WINDOW_BATCH_SIZE));
    assert.equal(history.size, 25);
    for (let index = 1; index <= 25; index++) {
      const window = history.get(`batch-server-${index}`);
      assert.ok(window, `window for batch-server-${index}`);
      assert.equal(window.ping.at(-1).ct, 10 + index);
    }
  } finally {
    await miniflare.dispose();
  }
});

test('dashboard latency history falls back to per-server queries when batch fails', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const start = Date.UTC(2026, 6, 29, 3, 0, 0);
    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${latencyRow(1, start, 42)}
    `).run();

    let batchThrew = false;
    const wrappedDb = {
      prepare: sql => db.prepare(sql),
      batch: async () => {
        batchThrew = true;
        throw new Error('batch boom');
      }
    };

    const history = await getDashboardLatencyHistory(wrappedDb, [{
      id: 'fallback-server-1',
      history_partition_id: 1,
      timestamp: start
    }], {
      now: start + 60_000,
      cache: false
    });

    assert.equal(batchThrew, true);
    assert.equal(history.size, 1);
    assert.equal(history.get('fallback-server-1').ping.at(-1).ct, 42);
  } finally {
    await miniflare.dispose();
  }
});

test('dashboard latency history isolates a malformed batch entry to its own server', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const start = Date.UTC(2026, 6, 29, 4, 0, 0);
    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${latencyRow(1, start, 42)}, ${latencyRow(2, start, 99)}
    `).run();

    // 模拟 D1 返回的批次结果缺项：第一台正常，第二台拿不到结果
    const wrappedDb = {
      prepare: sql => db.prepare(sql),
      batch: async statements => {
        const real = await db.batch(statements);
        return [real[0]];
      }
    };

    const history = await getDashboardLatencyHistory(wrappedDb, [
      { id: 'isolated-server-1', history_partition_id: 1, timestamp: start },
      { id: 'isolated-server-2', history_partition_id: 2, timestamp: start }
    ], {
      now: start + 60_000,
      cache: false
    });

    assert.equal(history.size, 2);
    assert.equal(history.get('isolated-server-1').ping.at(-1).ct, 42);
    assert.deepEqual(history.get('isolated-server-2'), { ping: [], loss: [] });
  } finally {
    await miniflare.dispose();
  }
});

test('dashboard latency history falls back to per-server queries when batch returns a non-array', async () => {
  const miniflare = createMiniflare();

  try {
    const db = await miniflare.getD1Database('DB');
    await createHistoryTable(db);

    const start = Date.UTC(2026, 6, 29, 5, 0, 0);
    await db.prepare(`
      INSERT INTO metrics_history (
        id, timestamp,
        ping_ct, ping_cu, ping_cm, ping_bd,
        loss_ct, loss_cu, loss_cm, loss_bd
      )
      VALUES ${latencyRow(1, start, 42)}
    `).run();

    let batchCalled = false;
    const wrappedDb = {
      prepare: sql => db.prepare(sql),
      batch: async () => {
        batchCalled = true;
        return undefined;
      }
    };

    const history = await getDashboardLatencyHistory(wrappedDb, [{
      id: 'non-array-server-1',
      history_partition_id: 1,
      timestamp: start
    }], {
      now: start + 60_000,
      cache: false
    });

    assert.equal(batchCalled, true);
    assert.equal(history.get('non-array-server-1').ping.at(-1).ct, 42);
  } finally {
    await miniflare.dispose();
  }
});
