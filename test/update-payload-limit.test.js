import test from 'node:test';
import assert from 'node:assert/strict';
import { handleUpdate, normalizeMetricSamples } from '../src/handlers/update.js';
import { UPDATE_MAX_BATCH_SAMPLES, UPDATE_MAX_REQUEST_BYTES } from '../src/utils/config.js';

function createRequest(body, headers = {}) {
  return new Request('https://example.com/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body
  });
}

test('handleUpdate rejects oversized payload before touching D1', async () => {
  let dbTouched = false;
  const env = {
    API_SECRET: 'secret',
    DB: {
      prepare() {
        dbTouched = true;
        throw new Error('D1 should not be touched');
      }
    }
  };

  const response = await handleUpdate(
    createRequest('{}', { 'Content-Length': String(UPDATE_MAX_REQUEST_BYTES + 1) }),
    env,
    { waitUntil() {} }
  );

  assert.equal(response.status, 413);
  assert.equal(response.headers.get('X-CFSM-Agent-Status'), 'payload_too_large');
  assert.equal(dbTouched, false);
});

test('handleUpdate without Content-Length skips the size guard', async () => {
  let queriedId = '';
  const env = {
    API_SECRET: 'secret',
    DB: {
      prepare() {
        return {
          bind(id) {
            queriedId = id;
            return { first: async () => null };
          }
        };
      }
    }
  };

  const response = await handleUpdate(
    createRequest(JSON.stringify({ id: 'payload-limit-test-server', secret: 'secret' })),
    env,
    { waitUntil() {} }
  );

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('X-CFSM-Agent-Status'), 'server_not_found');
  assert.equal(response.headers.get('Retry-After'), '300');
  assert.equal(queriedId, 'payload-limit-test-server');
});

test('normalizeMetricSamples keeps only the latest samples before processing', () => {
  const samples = Array.from({ length: UPDATE_MAX_BATCH_SAMPLES + 200 }, (_, index) => ({
    ts: 1700000000 + index,
    metrics: { cpu: String(index) }
  }));

  const result = normalizeMetricSamples({ samples });

  assert.equal(result.length, UPDATE_MAX_BATCH_SAMPLES);
  assert.equal(result[0].metrics.cpu, String(200));
  assert.equal(result[result.length - 1].metrics.cpu, String(UPDATE_MAX_BATCH_SAMPLES + 199));
});

test('normalizeMetricSamples keeps the newest samples for out-of-order batches', () => {
  const total = UPDATE_MAX_BATCH_SAMPLES + 200;
  const samples = Array.from({ length: total }, (_, index) => ({
    ts: 1700000000000 + (total - 1 - index),
    metrics: { cpu: String(index) }
  }));

  const result = normalizeMetricSamples({ samples });

  assert.equal(result.length, UPDATE_MAX_BATCH_SAMPLES);
  assert.equal(result[result.length - 1].ts, 1700000000000 + total - 1);
  assert.equal(result[0].ts, 1700000000000 + total - UPDATE_MAX_BATCH_SAMPLES);
});

test('stable ordering across mixed timestamp units before clipping an interior peak', () => {
  const base = Date.UTC(2026, 0, 1);
  const samples = Array.from({ length: 302 }, (_, i) => ({ ts: base + i, metrics: { cpu: i } }));
  samples[1].ts = base / 1000 + 2;
  samples[2].ts = base + 2000;
  const result = normalizeMetricSamples({ samples });
  assert.equal(result.length, 300);
  assert.deepEqual(result.slice(-2).map(s => [s.ts, s.metrics.cpu]), [[base + 2000, 1], [base + 2000, 2]]);
});

test('history insert errors survive schema repair and HTTP never acknowledges failure', async () => {
  const id = 'write-failure';
  let attempts = 0;
  const db = { prepare(sql) {
    return {
      bind() { return this; },
      first: async () => sql.includes('FROM servers') ? { id, history_partition_id: 1 } : null,
      all: async () => ({ results: [] }),
      async run() {
        if (!sql.includes('INSERT INTO metrics_history')) return { success: true };
        attempts++;
        if (attempts === 1) throw new Error('has no column named missing');
        return { success: false, error: attempts === 2 ? 'database busy' : 'datatype mismatch' };
      }
    };
  } };
  for (const status of [503, 500]) {
    const response = await handleUpdate(createRequest(JSON.stringify({ id, secret: 'fixture', metrics: { cpu: 10 } })),
      { DB: db, API_SECRET: 'fixture' }, { waitUntil() { assert.fail('no post-commit actions'); } });
    assert.equal(response.status, status);
  }
  assert.equal(attempts, 3);
});

test('batch queue drains a tail without another report and retries with sorted, capped samples', async () => {
  const { createBroadcastQueue } = await import('../src/utils/broadcastQueue.js');
  const sent = [];
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const env = { METRICS_BROADCASTER: {
    idFromName: () => 'global',
    get: () => ({ fetch: async (_, { body }) => {
      assert.ok(new TextEncoder().encode(body).length <= 512);
      sent.push(JSON.parse(body).updates);
      if (sent.length === 1) {
        started();
        await new Promise(resolve => { release = resolve; });
        return new Response(null, { status: 503 });
      }
      return new Response();
    } })
  } };
  const queue = createBroadcastQueue({ delay: async () => 0, realtime: () => false,
    intent: async () => ({}), maxBytes: 512, maxHosts: 1 });
  const first = queue.enqueue(env, 'a', [{ ts: 2 }]);
  await ready;
  const tail = queue.enqueue(env, 'a', [{ ts: 3 }, { ts: 1 }]);
  const extra = queue.enqueue(env, 'b', Array.from({ length: 50 }, (_, ts) => ({ ts, text: '样本' })));
  release();
  await Promise.all([first, tail, extra]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.slice(1).flat().find(item => item.serverId === 'a').samples.map(s => s.ts), [1, 2, 3]);
  assert.equal(sent.slice(1).flat().find(item => item.serverId === 'b').samples.at(-1).ts, 49);
});

test('successful in-flight send also drains its tail and limits failed retries', async () => {
  const { createBroadcastQueue } = await import('../src/utils/broadcastQueue.js');
  const queue = createBroadcastQueue({ delay: async () => 0, realtime: () => false, intent: async () => ({}) });
  const sent = [];
  const env = { METRICS_BROADCASTER: {
    idFromName: () => 'global',
    get: () => ({ fetch: async (_, { body }) => {
      sent.push(JSON.parse(body).updates[0].samples[0].ts);
      if (sent.length === 1) {
        queue.enqueue(env, 'a', [{ ts: 2 }]);
        return new Response();
      }
      return new Response(null, { status: 500 });
    } })
  } };
  await queue.enqueue(env, 'a', [{ ts: 1 }]);
  assert.deepEqual(sent, [1, 2, 2]);
});

test('HTTP accepts a verified same-second replay without scheduling duplicate side effects', async () => {
  const id = 'replay';
  const db = { prepare(sql) {
    return {
      bind() { return this; },
      first: async () => sql.includes('FROM servers') ? { id, history_partition_id: 1 } : { server_id: id },
      run: async () => { throw new Error('UNIQUE constraint failed: metrics_history.id'); }
    };
  } };
  let scheduled = 0;
  const response = await handleUpdate(createRequest(JSON.stringify({ id, secret: 'fixture', metrics: { cpu: 1 } })),
    { DB: db, API_SECRET: 'fixture' }, { waitUntil() { scheduled++; } });
  assert.equal(response.status, 200);
  assert.equal(scheduled, 0);
});

test('batch queue skips DO fetch when oversized samples leave pending queue empty', async () => {
  const { createBroadcastQueue } = await import('../src/utils/broadcastQueue.js');
  let intentCalls = 0;
  let fetchCalls = 0;
  const queue = createBroadcastQueue({
    delay: async () => 0,
    realtime: () => false,
    intent: async () => {
      intentCalls++;
      return {};
    },
    maxBytes: 200
  });
  const env = {
    METRICS_BROADCASTER: {
      idFromName: () => 'global',
      get: () => ({
        fetch: async () => {
          fetchCalls++;
          return new Response();
        }
      })
    }
  };
  await queue.enqueue(env, 'oversized-host', [{ ts: 1, blob: 'x'.repeat(250) }]);
  assert.equal(intentCalls, 0);
  assert.equal(fetchCalls, 0);
});
