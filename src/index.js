import { guestVisit, SHIELD_PATHS } from './services/surgeShield.js';
import { encryptTurnstileData, isTurnstileVerified, ticketHeaders } from './utils/turnstileTicket.js';
import { authenticateHarnessRequest } from './middleware/apiToken.js';
import { matchAgentReportRoute } from './shared/agentReport.js';
import { loadReportSettings } from './utils/settings.js';
import { recordRouteSample } from './utils/routeSamples.js';
import { initDatabase, weeklyCleanup, getMetricsHistory, clearHistory } from './database/schema.js';
import { checkOfflineNodes, checkExpiringServers, checkResourceAlerts } from './services/notification.js';
import { updateDatabase } from './database/updateDatabase.js';
import { handleAdminAPI } from './handlers/admin.js';
import { handleApiV1Request } from './handlers/apiV1.js';
import { handleMcpIconRequest, handleMcpRequest } from './handlers/mcp.js';
import {
  applyMcpOAuthCors,
  createMcpOAuthOptionsResponse,
  handleOAuthRequest,
  isOAuthRoute
} from './handlers/oauth.js';
import { resolveConfiguredAdminThemeMode, serveFrontend } from './handlers/frontend.js';
import { handleUpdate, handleWebSocketUpgrade, handleUpdateWebSocketUpgrade } from './handlers/update.js';
import { handleServerAPI, handleServersAPI } from './handlers/dashboard.js';
import { handleTheme } from './handlers/theme.js';
import { isValidThemeOptions, loadSettings, loadSiteSettings, loadAppearanceOptions, normalizeAdminTheme, normalizeFrontendWsTimeoutMinutes, normalizeLongHistoryPoints, saveThemeOptions, setDebug, debug } from './utils/settings.js';
import { omitNullLossProbeFields } from './handlers/dashboard.js';
import { checkAuth, checkWebSocketAuth, hasAppPasswordAccess, simpleAuthResponse } from './middleware/auth.js';
import { getDashboardServer, isCachedPublicServer, getMetricsHistoryCache, setMetricsHistoryCache, getCacheDuration } from './utils/cache.js';
import { AppError, createSuccessResponse, createUnauthorizedResponse, createBadRequestResponse, createNotFoundResponse, createErrorResponse } from './utils/errors.js';
import { verifyTurnstileToken } from './utils/common.js';
import { getCorsAllowedOrigins, createOptionsResponse, applyCors } from './utils/cors.js';
import { parseFrameAncestorOrigins } from './utils/csp.js';
import { getRemoteVersion } from './utils/version.js';
import {
  HISTORY_ALL_QUERY_COLUMNS
} from './utils/historyFields.js';
import {
  CURRENT_VERSION,
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS
} from './utils/config.js';
// Durable Objects: 实时指标广播
// 显式 import + extends，确保 wrangler 静态分析器能在入口文件直接识别此 DO 类
import { MetricsBroadcaster as _MetricsBroadcaster }
  from './durable/MetricsBroadcaster.js';

export class MetricsBroadcaster extends _MetricsBroadcaster {}

const AGENT_WRAPPER_SCRIPT_PATHS = new Set(['/install-agent.sh', '/install-agent.ps1']);

function cleanThemeAssetResponse(response) {
  const headers = new Headers(response.headers);
  headers.delete('X-CFSM-Theme-Asset');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function fetchHistoryData(env, request, id, hours, columns, sys = null, access = {}) {
  if (!id) return createBadRequestResponse('Missing ID');

  const ALLOWED_HOURS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168];
  if (!ALLOWED_HOURS.includes(hours)) {
    return createBadRequestResponse('Invalid hours parameter');
  }
  
  if (!sys) {
    sys = await loadSiteSettings(env.DB);
  }
  const isLoggedIn = access.admin ?? await checkAuth(request, env, sys);
  // App 口令与登录态等价，只放宽只读范围：私有站点、隐藏服务器与超过 24 小时的历史。
  const canViewPrivate = access.authenticated || isLoggedIn || hasAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  
  if (hours > 24 && !canViewPrivate) {
    return createUnauthorizedResponse();
  }

  // 最多查询7天数据
  const clampedHours = Math.min(hours, 168);
  const cacheDuration = getCacheDuration(clampedHours);
  const longHistoryPoints = clampedHours > 1
    ? Number(normalizeLongHistoryPoints(sys.long_history_points))
    : null;

  const cached = getMetricsHistoryCache(id, clampedHours, columns, longHistoryPoints);
  if (!canViewPrivate && access.shield) {
    // A cached admin history is usable only if current visibility is known without I/O.
    const hit = isCachedPublicServer(id) && Array.isArray(cached?.data);
    return createSuccessResponse({ data: hit ? cached.data.map(omitNullLossProbeFields) : [],
      shieldDegraded: !hit, shield: access.shield }, { 'Cache-Control': 'private, no-store', 'X-Cache': hit ? 'HIT' : 'MISS' });
  }
  const server = await getDashboardServer(env.DB, id, canViewPrivate);
  if (!server) return createNotFoundResponse();
  if (cached && Date.now() - cached.timestamp < cacheDuration) {
    const cachedData = Array.isArray(cached.data)
      ? cached.data.map(omitNullLossProbeFields)
      : cached.data;
    return createSuccessResponse(cachedData, { 'X-Cache': 'HIT' });
  }
  
  let data;
  try {
    data = await getMetricsHistory(
      env.DB,
      id,
      clampedHours,
      columns,
      server,
      longHistoryPoints
    );
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    if (/invalid history partition id/i.test(message)) {
      debug('[History] 服务器未分配历史分区，无法按主键范围查询:', message);
      return new Response(JSON.stringify({
        message: 'historyPartitionNotAssigned'
      }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (/no such column/i.test(message)) {
      debug('[History] 数据库字段缺失，可能尚未升级数据库:', message);
      return new Response(JSON.stringify({
        message: 'databaseUpgradeRequired'
      }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    throw e;
  }
  
  const sanitizedData = Array.isArray(data)
    ? data.map(omitNullLossProbeFields)
    : data;
  setMetricsHistoryCache(id, clampedHours, columns, sanitizedData, longHistoryPoints);
  
  return createSuccessResponse(sanitizedData, { 'X-Cache': 'MISS' });
}

async function runHistoryRotation(db, now) {
  const result = await weeklyCleanup(db, now);
  if (result.success) debug('[Cron] history rotation', result);
  else console.error('[Cron] history rotation failed', result);
}

async function dispatch(request, env, ctx, url) {
    setDebug(env.DEBUG);
    const method = request.method;
    const path = url.pathname;

    let policy;
    try {
      policy = await loadReportSettings(env);
    } catch {
      // Never fall through to panel content when the isolation policy is unavailable.
      return new Response(null, { status: 503 });
    }
    const report = matchAgentReportRoute(url, policy);
    if (report === false || (report && method !== 'GET' && method !== 'POST')) {
      return new Response(null, { status: 404 });
    }
    const corsAllowedOrigins = getCorsAllowedOrigins(env);
    
    if (!env.API_SECRET || env.API_SECRET.length === 0) {
      const response = createBadRequestResponse('API_SECRET is required');
      return applyCors(response, request, corsAllowedOrigins);
    }
    
    if (report) {
      const response = method === 'GET'
        ? await handleUpdateWebSocketUpgrade(request, env, policy)
        : await handleUpdate(request, env, ctx);
      return response.status === 101 ? response : applyCors(response, request, corsAllowedOrigins);
    }

    if (method === 'OPTIONS') {
      if (isOAuthRoute(path) || path === '/mcp' || path === '/api/mcp') {
        return createMcpOAuthOptionsResponse(request);
      }
      return createOptionsResponse(request, corsAllowedOrigins);
    }

    if (path === '/mcp/icon.svg' || path === '/api/mcp/icon.svg') {
      return handleMcpIconRequest(request);
    }

    if (isOAuthRoute(path)) {
      return handleOAuthRequest(request, env, null);
    }

    if (method === 'GET' && path === '/admin/') {
      const target = new URL(request.url);
      const search = target.search;
      target.pathname = '/admin';
      target.search = '';
      // 与前端入口地址统一为 #/admin 形式；旧式 #admin 由前端归一化兼容
      target.hash = `/admin${search}`;
      return Response.redirect(target.toString(), 302);
    }

    if (method === 'GET' && (path.startsWith('/assets/') || path.startsWith('/admin/assets/'))) {
      try {
        const asset = await serveFrontend(request, env, await loadSettings(env.DB));
        return applyCors(cleanThemeAssetResponse(asset), request, corsAllowedOrigins);
      } catch {
        return new Response(null, { status: 502 });
      }
    }

    if ((method === 'GET' || method === 'HEAD') && AGENT_WRAPPER_SCRIPT_PATHS.has(path)) {
      const assetRes = env.ASSETS
        ? await env.ASSETS.fetch(new Request(`http://static${path}`, { method }))
        : null;
      if (assetRes && assetRes.ok) {
        const headers = new Headers(assetRes.headers);
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        headers.set('Cache-Control', 'public, max-age=300');
        headers.set('X-Content-Type-Options', 'nosniff');
        return applyCors(new Response(method === 'HEAD' ? null : assetRes.body, {
          status: 200,
          headers
        }), request, corsAllowedOrigins);
      }
      return applyCors(new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff'
        }
      }), request, corsAllowedOrigins);
    }

    const access = {};
    let setTurnstileVerified = false;
    let sys = null;

    async function ensureSiteSettings() {
      if (!sys) {
        sys = await loadSiteSettings(env.DB);
      }
      return sys;
    }

    async function ensureFullSettings() {
      sys = await loadSettings(env.DB);
      return sys;
    }

    if (path === '/mcp' || path === '/api/mcp') {
      const mcpResponse = await handleMcpRequest(request, env, sys, ctx);
      return applyMcpOAuthCors(applyCors(mcpResponse, request, corsAllowedOrigins));
    }

    if (path === '/api/v1' || path.startsWith('/api/v1/')) {
      const apiV1Response = await handleApiV1Request(request, env, sys, ctx);
      return applyCors(apiV1Response, request, corsAllowedOrigins);
    }

    const routes = [
      { method: 'GET', path: '/__do/health', handler: async () => {
        const principal = await authenticateHarnessRequest(request, env, null, ctx);
        if (!principal.authenticated || !principal.canMutate) return simpleAuthResponse();
        if (!env.METRICS_BROADCASTER) {
          return createSuccessResponse({ ok: false, reason: 'DO not bound' });
        }
        try {
          const id = env.METRICS_BROADCASTER.idFromName('global');
          const stub = env.METRICS_BROADCASTER.get(id);
          return await stub.fetch('http://internal/health');
        } catch (e) {
          return createSuccessResponse({ ok: false, reason: e.message });
        }
      }},
      { method: 'GET', path: '/api/config', handler: async () => {
        await ensureSiteSettings();
        const appearanceOptions = await loadAppearanceOptions(env.DB);
        const turnstileEnabled = sys.turnstile_enabled === 'true';
        const turnstileLoginEnabled = sys.turnstile_login_enabled === 'true';
        const isLoggedIn = await checkAuth(request, env, sys);
        let verified = false;
        let turnstileVerified = null;

        if (turnstileEnabled) {
          verified = setTurnstileVerified || isLoggedIn || await isTurnstileVerified(request, env, sys);
          if (setTurnstileVerified) {
            turnstileVerified = await encryptTurnstileData(request, env, sys);
          }
        }

        const remoteVersion = isLoggedIn ? await getRemoteVersion() : null;

        const normalizedAdminTheme = normalizeAdminTheme(appearanceOptions.admin_theme);
        const adminThemeMode = resolveConfiguredAdminThemeMode({ ...sys, ...appearanceOptions });
        const publicAdminTheme = isLoggedIn
          ? normalizedAdminTheme
          : (['builtin', 'follow'].includes(normalizedAdminTheme) ? normalizedAdminTheme : 'external');

        return createSuccessResponse({
          version: CURRENT_VERSION,
          ...(isLoggedIn ? {
            last_workers_version: remoteVersion?.workers || null,
            last_agent_version: remoteVersion?.agent || null
          } : {}),
          is_public: sys.is_public === 'true',
          authorization: isLoggedIn,
          ...(access.shield ? { shield: access.shield } : {}),
          turnstile_enabled: turnstileEnabled,
          turnstile_login_enabled: turnstileEnabled || turnstileLoginEnabled,
          turnstile_site_key: sys.turnstile_site_key || '',
          custom_ct_name: sys.custom_ct_name || '电信',
          custom_cu_name: sys.custom_cu_name || '联通',
          custom_cm_name: sys.custom_cm_name || '移动',
          custom_bd_name: sys.custom_bd_name || 'BGP',
          node_1_name: sys.node_1_name || 'Node 1',
          node_2_name: sys.node_2_name || 'Node 2',
          node_3_name: sys.node_3_name || 'Node 3',
          node_4_name: sys.node_4_name || 'Node 4',
          site_title: appearanceOptions.site_title || '',
          display_mode: appearanceOptions.display_mode || 'bar',
          preferred_theme: appearanceOptions.preferred_theme || 'auto',
          default_language: appearanceOptions.default_language || 'auto',
          admin_theme: publicAdminTheme,
          admin_theme_mode: adminThemeMode,
          theme_options: appearanceOptions.theme_options || {},
          embed_allowed_origins: parseFrameAncestorOrigins(appearanceOptions.csp_frame_ancestors),
          admin_embed_allowed_origins: parseFrameAncestorOrigins(appearanceOptions.csp_admin_frame_ancestors),
          verified: verified,
          turnstile_verified: turnstileVerified,
          frontend_ws_timeout_minutes: Number(normalizeFrontendWsTimeoutMinutes(sys.frontend_ws_timeout_minutes)),
          long_history_points: Number(normalizeLongHistoryPoints(sys.long_history_points)),
          latency_window: {
            points: DASHBOARD_LATENCY_WINDOW_POINTS,
            hours: DASHBOARD_LATENCY_WINDOW_HOURS
          }
        }, ticketHeaders(turnstileVerified));
      }},
      { method: 'GET', path: '/theme', handler: async () => {
        const themeResult = await handleTheme()
        if (!themeResult.ok) {
          return new Response(JSON.stringify({
            error: themeResult.error || 'themeStoreProxyFailed',
            code: 502,
            fallback: 'client'
          }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
          })
        }

        return createSuccessResponse(themeResult.themeStore, {
          'X-CFSM-Theme-Source': themeResult.cached ? 'cache' : 'raw'
        })
      }},
      { method: 'POST', path: '/api/theme_options', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }

        let data;
        try {
          data = await request.json();
        } catch (_) {
          return createBadRequestResponse('invalidJson');
        }

        const themeOptions = data?.theme_options;
        if (!isValidThemeOptions(themeOptions)) {
          return createBadRequestResponse('invalidThemeOptionsFormat');
        }

        const saved = await saveThemeOptions(env.DB, themeOptions);
        return createSuccessResponse({
          success: true,
          theme_options: saved,
          message: 'updateSuccess'
        });
      }},
      { method: 'GET', path: '/api/server', handler: async () => {
        await ensureFullSettings();
        return handleServerAPI(request, env, sys, access);
      }},
      { method: 'GET', path: '/api/servers', handler: async () => {
        await ensureFullSettings();
        return handleServersAPI(request, env, sys, access);
      }},
      { method: 'GET', path: '/api/ws', handler: async () => handleWebSocketUpgrade(request, env, access) },

      { method: 'GET', path: '/api/history/all', handler: async () => {
        await ensureSiteSettings();
        const id = url.searchParams.get('id');
        const hours = parseFloat(url.searchParams.get('hours') || '24');
        const allColumns = HISTORY_ALL_QUERY_COLUMNS.join(', ');
        // 后续版本可以删掉region 字段，用于升级数据库提示
        return fetchHistoryData(env, request, id, hours, allColumns, sys, access);
      }},
      { method: 'POST', path: '/admin/api', handler: async () => {
        await ensureSiteSettings();
        return handleAdminAPI(request, env, sys, ensureFullSettings, ctx);
      }},
      { method: 'POST', path: '/updateDatabase', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }
        const result = await updateDatabase(env.DB);
        return createSuccessResponse(result);
      }},
      { method: 'POST', path: '/clearHistory', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }
        const result = await clearHistory(env.DB);
        return createSuccessResponse(result);
      }}
    ];

    const route = routes.find(item => item.method === method && item.path === path);
    const isApiRequest = path.startsWith('/api/') || path === '/api' || path === '/admin/api';
    if (!route) {
      if (isApiRequest) return applyCors(createNotFoundResponse(), request, corsAllowedOrigins);
      if (method === 'GET' && (path === '/' || path === '/admin')) {
        const frontend = await serveFrontend(request, env, await loadSettings(env.DB));
        return applyCors(frontend, request, corsAllowedOrigins);
      }
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } });
    }

    if (path === '/api/config' || path === '/api/theme_options' || path === '/clearHistory') {
      await initDatabase(env.DB);
    }

    if (method === 'GET' && SHIELD_PATHS.has(path)) {
      await ensureSiteSettings();
      access.admin = path === '/api/ws' ? await checkWebSocketAuth(request, env, sys) : await checkAuth(request, env, sys);
      access.authenticated = access.admin || hasAppPasswordAccess(request, sys);
      if (!access.authenticated && (request.headers.has('X-API-Key') || request.headers.has('Authorization'))) {
        const principal = await authenticateHarnessRequest(request, env, sys, ctx);
        access.authenticated = principal.authenticated && principal.canRead;
      }
      if (!access.authenticated) access.shield = guestVisit(env, sys, ctx);
    }

    // 配置探测由处理器报告旧票状态。提交新挑战时仍必须经过 Siteverify。
    const isConfig = method === 'GET' && path === '/api/config';
    const turnstileToken = request.headers.get('X-Turnstile-Token');
    const bypass = path === '/admin/api' || path === '/api/ws' || (isConfig && !turnstileToken);
    if (isApiRequest && !bypass) {
      sys = await loadSiteSettings(env.DB);
      const turnstileEnabled = sys.turnstile_enabled === 'true';
      const turnstileSecretKey = sys.turnstile_secret_key || '';

      // 全局 Turnstile 验证：仅 turnstile_enabled 开启时拦截所有 API 请求
      // turnstile_login_enabled 仅在登录时验证，不在此处拦截
      // 携带正确 App 访问口令的第三方客户端与已通过管理员登录鉴权的会话放行；登录处的 Turnstile 校验同样可由 App 口令绕过。
      if (turnstileEnabled && !hasAppPasswordAccess(request, sys) && !access.authenticated) {
        const alreadyVerified = (!turnstileToken && await isTurnstileVerified(request, env, sys))
          || await checkAuth(request, env, sys);

        if (!alreadyVerified) {
          const isVerified = await verifyTurnstileToken(turnstileToken, turnstileSecretKey);

          if (!isVerified) {
            const response = createErrorResponse(new AppError('Turnstile verification failed', 403));
            response.headers.set('Cache-Control', 'private, no-store');
            return applyCors(response, request, corsAllowedOrigins);
          }

          setTurnstileVerified = true;
        }
      }
    }

    const response = await route.handler();
    if (response.status === 101) return response;
    if (access.authenticated || access.shield || isConfig || path === '/admin/api' || (isApiRequest &&
        (turnstileToken || request.headers.has('X-Turnstile-Verified') || sys?.turnstile_enabled === 'true'))) {
      response.headers.set('Cache-Control', 'private, no-store');
    }
    return applyCors(response, request, corsAllowedOrigins);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;
    try {
      response = await dispatch(request, env, ctx, url);
      return response;
    } finally {
      recordRouteSample(url.pathname, request.method, request.headers.get('Upgrade'), response?.status ?? 500);
    }
  },

  async scheduled(event, env, ctx) {
    const cron = event.cron;
    debug(`[Cron] 定时任务触发: ${cron}`);

    const now = new Date();
    const day = now.getUTCDay();
    const hour = now.getUTCHours();
    const minute = now.getUTCMinutes();
    
    if (cron === '*/1 * * * *') {
      if (day === 0 && hour === 0 && minute < 5) {
        debug('[Cron] 每周日0:00-0:05表轮换期间，跳过离线节点检测');
      } else {
        // 两项检测共用本轮设置，避免偶数分钟再次强制刷新。
        const siteSettings = await loadSiteSettings(env.DB, {
          forceRefresh: !!env.METRICS_BROADCASTER && minute % 2 === 0
        });
        debug('[Cron] 开始执行离线节点检测');
        await checkOfflineNodes(env.DB, { siteSettings });
        debug('[Cron] 离线节点检测完成');
        debug('[Cron] 开始执行资源负载告警检测');
        await checkResourceAlerts(env, { siteSettings });
        debug('[Cron] 资源负载告警检测完成');
      }
    } else if (cron === '0 * * * *') {
      if (day === 0 && hour === 0) {
        debug('[Cron] 开始执行每周数据清理任务（表轮换）');
        await runHistoryRotation(env.DB, now);
      }
      debug('[Cron] 检查是否到达服务器到期检测时间');
      await checkExpiringServers(env.DB, { scheduled: true, now: now.getTime() });
    }else if(env.DEBUG == 1){
      if (cron === '0 0 * * 0') {
        debug('[Cron DEBUG] 开始执行每周数据清理任务（表轮换）');
        await runHistoryRotation(env.DB, now);
      } else if (cron === '0 12 * * *') {
        debug('[Cron DEBUG] 开始执行服务器到期检测');
        await checkExpiringServers(env.DB);
        debug('[Cron DEBUG] 服务器到期检测完成');
      }
    }
  }
};
