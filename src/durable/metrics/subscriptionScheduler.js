import { AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS, AGENT_MIN_IDLE_WSS_REPORT_INTERVAL_MS, AGENT_SERVER_DETAIL_TTL_MS } from '../../utils/config.js';
import { DEFAULT_WSS_REPORT_INTERVAL } from '../../utils/agentConfig.js';

export const withScheduling = Base => class extends Base {
  _getAgentRealtimeState(now = Date.now(), serverId) {
    const frontendActive = this.sessions.hasDemand(serverId);
    const resourceAlertActive = this._shouldCacheResourceAlertSamples(now);
    return {
      frontendActive,
      resourceAlertActive,
      realtimeActive: frontendActive || resourceAlertActive
    };
  }

  _normalizeRealtimeState(realtimeState) {
    if (realtimeState && typeof realtimeState === 'object') {
      return {
        frontendActive: realtimeState.frontendActive === true,
        resourceAlertActive: realtimeState.resourceAlertActive === true,
        realtimeActive: realtimeState.realtimeActive === true ||
          realtimeState.frontendActive === true ||
          realtimeState.resourceAlertActive === true
      };
    }
    return {
      frontendActive: realtimeState === true,
      resourceAlertActive: false,
      realtimeActive: realtimeState === true
    };
  }

  _getAgentNextWssReportAfterMs(wssReportIntervalMs, reportIntervalMs, realtimeState) {
    const normalizedWssReportIntervalMs = Math.max(
      1000,
      Number(wssReportIntervalMs) || DEFAULT_WSS_REPORT_INTERVAL * 1000
    );
    const state = this._normalizeRealtimeState(realtimeState);
    const normalizedReportIntervalMs = Math.max(
      AGENT_MIN_IDLE_WSS_REPORT_INTERVAL_MS,
      Number(reportIntervalMs) || AGENT_DEFAULT_HISTORY_WRITE_INTERVAL_MS
    );
    return state.frontendActive
      ? normalizedWssReportIntervalMs
      : normalizedReportIntervalMs;
  }

  async _getAgentHintReportIntervalMs(a, ws) {
    if (a.wssReportIntervalMs && Date.now() < a.intervalExpiresAt) return a.wssReportIntervalMs;
    try {
      const detail = await this._getAgentServerDetail(a.serverId);
      if (detail) {
        const interval = this._getWssReportIntervalMs(detail);
        if (ws?.serializeAttachment && this.sessions.agents.has(ws)) {
          ws.serializeAttachment({
            ...ws.deserializeAttachment(), wssReportIntervalMs: interval,
            intervalExpiresAt: (this.agentServerDetails.get(a.serverId)?.time || 0) + AGENT_SERVER_DETAIL_TTL_MS
          });
        }
        return interval;
      }
    } catch {
      console.warn('[update-ws] interval lookup failed');
    }
    return a.wssReportIntervalMs || DEFAULT_WSS_REPORT_INTERVAL * 1000;
  }

  async _hintAgentRealtimeIntervals(override = null, changed = this.sessions.byServer.keys()) {
    const jobs = [];
    for (const id of changed) {
      for (const ws of this.sessions.byServer.get(id) || []) jobs.push([id, ws]);
    }
    let hinted = 0;
    const run = async () => {
      while (jobs.length) {
        const [id, ws] = jobs.pop();
        const a = ws.deserializeAttachment();
        const active = override?.frontendActive ?? this.sessions.hasDemand(id);
        const interval = active ? await this._getAgentHintReportIntervalMs(a, ws) : 0;
        // An unsubscribe or a disconnect can race a cold D1 lookup.
        if (!this.sessions.agents.has(ws) || (!override && active !== this.sessions.hasDemand(id))) continue;
        this._sendWsJson(ws, {
          type: 'ack', ts: Date.now(), realtimeHint: true, sampleNow: active,
          nextWssReportAfterMs: this._getAgentNextWssReportAfterMs(interval, a.reportIntervalMs, active)
        });
        hinted++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs.length, 6) }, run));
    return hinted;
  }
};
