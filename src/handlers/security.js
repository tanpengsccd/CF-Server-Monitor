import { authenticateHarnessRequest } from '../middleware/apiToken.js';
import { recordAuditLog } from '../services/harnessStorage.js';
import { runEdgeAction } from '../services/cfEdgeProtection.js';

export const SECURITY_ACTIONS = new Set(['cf_waf_preview', 'cf_waf_apply', 'cf_waf_remove', 'cf_ingest_route_provision']);

export async function handleSecurityAction(request, env, sys, data, ctx) {
  const principal = await authenticateHarnessRequest(request, env, sys, ctx);
  if (!principal.authenticated || !principal.canMutate) {
    return Response.json({ error: 'full_scope_required' }, { status: principal.authenticated ? 403 : 401 });
  }
  const result = await runEdgeAction(sys, new URL(request.url).hostname, data);
  await recordAuditLog(env.DB, {
    actorType: principal.kind, actorId: principal.id, actorName: principal.name, ip: principal.ip,
    action: data.action, targetType: 'security', targetId: 'global',
    summary: [result.success ? 'ok' : result.error, ...result.written, result.rateLimitSkipped, result.dns, result.route].filter(Boolean).join(' ')
  });
  return Response.json(result);
}
