import { loadSiteSettings } from '../utils/settings.js';
import { shieldAction } from '../services/surgeShield.js';
import { authenticateHarnessRequest } from '../middleware/apiToken.js';
import { recordAuditLog } from '../services/harnessStorage.js';
import { runEdgeAction } from '../services/cfEdgeProtection.js';

export const SECURITY_ACTIONS = new Set(['surge_shield_status', 'surge_shield_override', 'cf_waf_preview', 'cf_waf_apply', 'cf_waf_remove', 'cf_ingest_route_provision']);

export async function handleSecurityAction(request, env, sys, data, ctx) {
  const principal = await authenticateHarnessRequest(request, env, sys, ctx);
  if (!principal.authenticated || !principal.canMutate) {
    return Response.json({ error: 'full_scope_required' }, { status: principal.authenticated ? 403 : 401 });
  }
  let result;
  if (data.action.startsWith('surge_shield_')) {
    result = await shieldAction(env, sys, data);
  } else {
    // Another isolate may have changed the target Zone or revoked the token.
    // Never make an external write based on a stale settings fallback.
    try {
      const fresh = await loadSiteSettings(env.DB, { forceRefresh: true, requireFresh: true });
      result = await runEdgeAction(fresh, new URL(request.url).hostname, data);
    } catch {
      result = { success: false, error: 'settings_unavailable', message: '无法确认最新配置，未执行边缘操作' };
    }
  }
  if (data.action === 'surge_shield_status') return Response.json(result);
  await recordAuditLog(env.DB, {
    actorType: principal.kind, actorId: principal.id, actorName: principal.name, ip: principal.ip,
    action: data.action, targetType: 'security', targetId: 'global',
    summary: [result.success ? 'ok' : result.error, ...(result.written || []),
      data.action === 'surge_shield_override' && result.success && data.command, result.rateLimitSkipped, result.dns, result.route].filter(Boolean).join(' ')
  });
  return Response.json(result);
}
