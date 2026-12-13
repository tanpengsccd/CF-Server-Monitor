// The runtime owns the sockets. Only derived indexes live here.
export const AGENT_REPORT_KIND = 'agent-report';
export const isAgent = a => a?.kind === AGENT_REPORT_KIND || a?.role === 'agent';

function changeCount(map, id, by) {
  const count = (map.get(id) || 0) + by;
  if (count > 0) map.set(id, count);
  else map.delete(id);
}

function subscription(a) {
  const scope = a.scope || 'all';
  const ids = scope === 'all' ? [...new Set(a.serverIds || [])].sort() : [scope];
  const view = a.view === 'admin' ? 'admin' : 'public';
  // Demand can conservatively include old themes. Delivery still requires
  // explicit IDs, as before. Never turn an empty filter into a wildcard.
  const active = !a.pending && a.visible !== false;
  return { ...a, scope, view, active, ids: new Set(ids),
    key: view + '|' + ids.join(',') };
}

export class SessionRegistry {
  agents = new Set();
  waiting = new Set();
  byServer = new Map();
  frontends = new Map();
  fullSubscribers = 0;
  subscribers = 0;
  tables = 0;
  subscribedServerRefCount = new Map();
  tableRefs = new Map();

  constructor(owner, closing) {
    this.owner = owner;
    const sockets = new Set(owner.state.getWebSockets());
    // The runtime can remove the closing socket before delivering its event.
    if (closing) sockets.add(closing);
    for (const ws of sockets) {
      const a = ws.deserializeAttachment() || {};
      if (isAgent(a)) {
        this.trackAgent(ws, a);
        if (a.authenticated && a.serverId) {
          if (a.onDisk) {
            this.pending ??= [];
            this.pending.push([ws, a]);
          } else owner._restoreCheckpoint(a);
        }
      } else if (a.idsKey) {
        this.pending ??= [];
        this.pending.push([ws, a]);
      } else {
        this.replace(ws, a);
      }
    }
  }

  async ready(storage) {
    if (!this.pending?.length) return;
    if (!this.loading) {
      this.loading = (async () => {
        const restore = async ([ws, a]) => {
          if (isAgent(a)) {
            await this.owner._loadDisconnectedHistory(a.serverId, a.revision);
            const state = this.owner.agentHistoryWrites.get(a.serverId);
            if (state) state.onDisk = true;
            return;
          }
          const serverIds = await storage.get(a.idsKey);
          if (!Array.isArray(serverIds)) {
            ws.close(1013, 'resubscribe');
            return;
          }
          this.replace(ws, { ...a, serverIds });
        };
        for (let i = 0; i < this.pending.length; i += 8) {
          await Promise.all(this.pending.slice(i, i + 8).map(restore));
        }
        this.pending = null;
      })().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  trackAgent(ws, a) {
    this.agents.add(ws);
    if (!a.authenticated || !a.serverId) return;
    if (!this.byServer.has(a.serverId)) this.byServer.set(a.serverId, new Set());
    this.byServer.get(a.serverId).add(ws);
  }

  forgetAgent(ws, id) {
    this.agents.delete(ws);
    const group = this.byServer.get(id);
    if (group?.delete(ws) && !group.size) this.byServer.delete(id);
  }

  hasDemand(id) {
    return this.fullSubscribers > 0 || this.subscribedServerRefCount.has(id);
  }

  hasTableDemand(id) {
    return this.tableRefs.has(id);
  }

  count(sub, by) {
    if (!sub?.active) return;
    this.subscribers += by;
    if (!sub.ids.size) this.fullSubscribers += by;
    if (sub.scope === 'all') this.tables += by;
    for (const id of sub.ids) {
      changeCount(this.subscribedServerRefCount, id, by);
      if (sub.scope === 'all') changeCount(this.tableRefs, id, by);
    }
  }

  replace(ws, a) {
    const prev = this.frontends.get(ws);
    const next = a && subscription(a);
    const full = (prev?.active && !prev.ids.size) || (next?.active && !next.ids.size);
    const ids = full ? this.byServer.keys() : new Set([...(prev?.ids || []), ...(next?.ids || [])]);
    const before = new Map();
    for (const id of ids) before.set(id, this.hasDemand(id));
    this.count(prev, -1);
    if (next?.pending) this.waiting.add(ws);
    else this.waiting.delete(ws);
    if (next) this.frontends.set(ws, next);
    else this.frontends.delete(ws);
    this.count(next, 1);
    return [...before.keys()].filter(id => before.get(id) !== this.hasDemand(id));
  }

  activateLegacy(now = Date.now()) {
    // A client without a subscribe frame counts conservatively after one
    // handshake round trip. No timer is needed while the object is asleep.
    for (const ws of this.waiting) {
      const sub = this.frontends.get(ws);
      if (now >= sub.pending) this.replace(ws, { ...sub, pending: false });
    }
  }

  health() {
    let authenticated = 0;
    for (const group of this.byServer.values()) authenticated += group.size;
    return {
      ok: true, subscribers: this.subscribers, sockets: this.frontends.size + this.agents.size,
      frontendSockets: this.frontends.size, fullSubscribers: this.fullSubscribers,
      agentSockets: this.byServer.size, uniqueAgents: this.byServer.size,
      authenticatedAgentSockets: authenticated, pendingAgentSockets: this.agents.size - authenticated,
      duplicateAgentSockets: authenticated - this.byServer.size, standardAgentSockets: 0
    };
  }
}

export async function storeSubscription(ws, storage, a) {
  const value = { v: 1, role: 'frontend', scope: a.scope, view: a.view,
    visible: a.visible !== false, serverIds: a.serverIds };
  // All IDs are validated ASCII. Leave room for structured-clone overhead.
  if (JSON.stringify(value).length > 1500) {
    value.idsKey = 'subscription:' + crypto.randomUUID();
    await storage.put(value.idsKey, value.serverIds);
    delete value.serverIds;
  }
  try {
    ws.serializeAttachment(value);
  } catch (error) {
    if (value.idsKey) await storage.delete(value.idsKey);
    throw error;
  }
  return { ...value, serverIds: a.serverIds };
}
