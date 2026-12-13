import { evaluateTrafficAlert } from './notification.js';
import { maybeAutoSyncServerDdns } from './ddnsService.js';

export async function onMetricsPersisted(env, server, metrics, patchCache) {
  const results = await Promise.allSettled([
    evaluateTrafficAlert(env, server, metrics, { patchCache }),
    maybeAutoSyncServerDdns(env, server, metrics)
  ]);
  if (results.some(result => result.status === 'rejected')) {
    console.warn('[metrics] post-write processing failed');
  }
}
