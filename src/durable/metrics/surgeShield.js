import { RollingCount, shieldMetadata, shieldConfig } from '../../services/surgeShield.js';

const key = 'surge:v1';
export class GlobalShield {
  connects = new RollingCount();
  state = { shieldActiveUntil: 0, triggerReason: '', triggeredAt: 0, manual: false };
  degradedRequests = 0;

  constructor(owner) {
    this.owner = owner;
  }

  async ready(cfg) {
    this.loading ??= this.restore(cfg);
    await this.loading;
  }

  async restore(cfg) {
    const stored = await this.owner.state.storage?.get?.(key);
    this.cfg = stored?.cfg || cfg || shieldConfig();
    if (stored) this.state = stored.state;
  }

  counts() {
    let adminWs = 0;
    const sockets = this.owner.sessions.frontends;
    for (const a of sockets.values()) if (a.authenticated ?? (a.view === 'admin')) adminWs++;
    return { adminWs, guestWs: sockets.size - adminWs };
  }

  status(now = Date.now()) {
    const shield = shieldMetadata(this.cfg, this.state, now);
    return {
      ...this.state, ...this.counts(), mode: this.cfg.mode, active: !!shield,
      reason: shield?.reason || '', retryAfterSec: shield?.retryAfterSec || 0,
      manual: !!shield && this.state.manual && this.state.shieldActiveUntil > now, connects10s: this.connects.count(now),
      degradedRequests: this.degradedRequests, snapshotTtlSec: this.cfg.snapshotTtlSec
    };
  }

  async disconnect(shield) {
    const owner = this.owner;
    const frame = JSON.stringify({ type: 'shield_mode', ...shield });
    const changed = new Set();
    for (const [ws, attachment] of owner.sessions.frontends) {
      if (attachment.authenticated ?? (attachment.view === 'admin')) continue;
      this.degradedRequests++;
      owner.closed.add(ws);
      for (const id of owner.sessions.replace(ws, null)) changed.add(id);
      try { ws.send(frame); } catch { /* already closing */ }
      try { ws.close(4008, 'shield_mode'); } catch { /* already closed */ }
    }
    await owner._applyDemandChanges([...changed]);
  }

  async persist() {
    const shield = shieldMetadata(this.cfg, this.state);
    const write = this.owner.state.storage?.put?.(key, { cfg: this.cfg, state: this.state });
    if (shield) await this.disconnect(shield);
    await write;
  }

  async trigger(reason, minutes) {
    const now = Date.now();
    const manual = reason === 'manual';
    if (!manual && (this.cfg.mode !== 'auto' || (this.state.manual && this.state.shieldActiveUntil > now))) return;
    const until = now + (manual ? minutes * 60 : this.cfg.cooldownSec) * 1000;
    if (!manual && this.state.shieldActiveUntil > now && until - this.state.shieldActiveUntil < 10000) return;
    this.state = { shieldActiveUntil: manual ? until : Math.max(this.state.shieldActiveUntil, until),
      triggerReason: reason, triggeredAt: now, manual };
    await this.persist();
  }

  async command({ command, cfg, minutes }) {
    await this.ready(cfg);
    if (command === 'force') await this.trigger('manual', minutes);
    if (command === 'burst') await this.trigger('request_burst');
    if (command === 'configure' || command === 'release') {
      if (command === 'release' || (cfg.mode !== this.cfg.mode && !(this.state.manual && this.state.shieldActiveUntil > Date.now()))) {
        this.state = { shieldActiveUntil: 0, triggerReason: '', triggeredAt: 0, manual: false };
        this.connects = new RollingCount();
      }
      this.cfg = cfg;
      await this.persist();
    }
    return this.status();
  }

  // Run synchronously through the threshold check and acceptance. No two
  // concurrent upgrades may both reserve the last available guest slot.
  checkGuest(checkOnly = false) {
    const shield = shieldMetadata(this.cfg, this.state);
    if (shield) {
      this.degradedRequests++;
      return shield;
    }
    if (checkOnly || this.cfg.mode !== 'auto') return null;
    const burst = this.connects.count(Date.now(), true) > this.cfg.connect10s;
    const crowded = this.counts().guestWs + 1 > this.cfg.concurrent;
    if (!burst && !crowded) return null;
    this.degradedRequests++;
    return this.trigger(crowded ? 'ws_concurrent' : 'ws_connect_burst').then(() => shieldMetadata(this.cfg, this.state));
  }
}
