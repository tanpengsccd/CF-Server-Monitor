export async function notifyAgentConfigChanged(env, serverId) {
  const ids = Array.isArray(serverId) ? serverId : [serverId];
  const serverIds = [...new Set(ids.map(value => String(value || '').trim()).filter(Boolean))];
  if (!serverIds.length || !env?.METRICS_BROADCASTER) return null;

  const id = env.METRICS_BROADCASTER.idFromName('global');
  const stub = env.METRICS_BROADCASTER.get(id);
  const response = await stub.fetch('http://internal/agent-config-changed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(serverIds.length === 1 ? { serverId: serverIds[0] } : { serverIds })
  });
  if (!response.ok) throw new Error('DO status ' + response.status);
  return response;
}

export async function notifyAgentReportModeChanged(env) {
  if (!env?.METRICS_BROADCASTER) return null;

  const id = env.METRICS_BROADCASTER.idFromName('global');
  const stub = env.METRICS_BROADCASTER.get(id);
  return stub.fetch('http://internal/agent-config-changed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentReportModeChanged: true })
  });
}

export function scheduleAgentConfigChanged(env, ctx, serverId) {
  const promise = notifyAgentConfigChanged(env, serverId).catch(e => {
    console.warn('[agent-config] notify change failed:', e?.message || e);
    return null;
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise);
  }

  return promise;
}

export function scheduleAgentReportModeChanged(env, ctx) {
  const promise = notifyAgentReportModeChanged(env).catch(e => {
    console.warn('[agent-config] notify report mode change failed:', e?.message || e);
    return null;
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise);
  }

  return promise;
}
