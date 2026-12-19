import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index.js';
import { handleServerAPI, handleServersAPI } from '../src/handlers/dashboard.js';
import { clearAllCaches, getServerDetail, setLatestMetricsCache } from '../src/utils/cache.js';
import { METRICS_HISTORY_CACHE_MAX_ENTRIES } from '../src/utils/config.js';

const panel = 'https://panel.example.com';
const request = path => new Request(panel + path);

test('unknown pages and API routes return lightweight 404s without dispatching to D1, DO or assets', async () => {
  const env = {
    API_SECRET: crypto.randomUUID(),
    get DB() { assert.fail('D1'); },
    get METRICS_BROADCASTER() { assert.fail('DO'); },
    get ASSETS() { assert.fail('ASSETS'); }
  };
  for (const path of ['/random', '/admin/unknown', '/dashboard.html', '/__do/unknown', '/api/unknown', '/api/v1/unknown', '/admin/api/extra']) {
    const response = await worker.fetch(request(path), env, {});
    assert.equal(response.status, 404);
    if (path.startsWith('/api/')) {
      assert.equal((await response.json()).code ?? response.status, 404);
    } else {
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=60');
      assert.equal(await response.text(), '');
    }
  }
  assert.equal((await worker.fetch(request('/api/ws'), env, {})).status, 426);
});

test('concurrent list and detail share DO reads, list misses never hit D1 and short cache expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  clearAllCaches();
  const rows = [{ id: 'visible', history_partition_id: 1 }, { id: 'private', is_hidden: 1 }];
  const sys = { is_public: 'true', show_three_net_details: 'false' };
  let listReads = 0;
  let details = 0;
  let doReads = 0;
  const env = {
    DB: { prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          assert.match(sql, /FROM servers ORDER BY/);
          listReads++;
          return { results: rows };
        },
        async first() { details++; return null; }
      };
    } },
    METRICS_BROADCASTER: {
      idFromName() {},
      get: () => ({ fetch: async (_, { body }) => {
        assert.deepEqual(JSON.parse(body).serverIds, ['visible']);
        doReads++;
        return Response.json({ updates: [] });
      } })
    }
  };
  const detail = id => handleServerAPI(request('/api/server?id=' + id), env, sys);
  setLatestMetricsCache(new Map([['visible', { timestamp: Date.now(), cpu: 25 }]]));
  const list = () => handleServersAPI(request('/api/servers'), env, sys);
  const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => i % 2 ? detail('visible') : list()));
  assert.ok(responses.every(r => r.ok));
  assert.equal((await responses[1].json()).cpu, 25);
  assert.equal((await detail('private')).status, 404);
  for (let i = 0; i < 1100; i++) assert.equal(await getServerDetail(env.DB, 'unknown-' + i), null);
  assert.equal((await detail('unknown')).status, 404);
  assert.equal((await getServerDetail(env.DB, 'private', true)).id, 'private');
  assert.deepEqual([listReads, details, doReads], [1, 0, 1]);
  t.mock.timers.tick(3001);
  await detail('visible');
  assert.deepEqual([listReads, details, doReads], [1, 0, 2]);
  assert.equal(METRICS_HISTORY_CACHE_MAX_ENTRIES, 600);
});
