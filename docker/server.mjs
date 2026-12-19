#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const LOG_PREFIX = '[CFSMX Docker]';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function parsePort(rawValue, fallback = 8787) {
  if (rawValue === undefined || rawValue === '') return fallback;
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    console.error(`${LOG_PREFIX} 错误：环境变量 PORT="${rawValue}" 无效，请设置为 0–65535 之间的整数。`);
    process.exit(1);
  }
  return parsed;
}

function isTruthyFlag(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function collectBindings(env) {
  const apiSecret = String(env.API_SECRET || '').trim();
  if (!apiSecret) {
    console.error(`${LOG_PREFIX} 启动失败：缺少必填环境变量 API_SECRET（拒绝无鉴权裸奔启动）。`);
    console.error(`${LOG_PREFIX} 请在 .env 文件或容器环境变量中配置强随机密钥，例如：`);
    console.error(`${LOG_PREFIX}   API_SECRET=change_me_strong_secret`);
    console.error(`${LOG_PREFIX} 参考项目根目录 .env.example 或 docs/DEPLOY.md。`);
    process.exit(1);
  }

  const bindings = {
    API_SECRET: apiSecret
  };

  const optionalKeys = [
    'API_USER_NAME',
    'CORS_ALLOWED_ORIGINS',
    'MCP_API_KEY',
    'API_BASE',
    'TURNSTILE_SECRET_KEY',
    'DEBUG'
  ];

  for (const key of optionalKeys) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      bindings[key] = val.trim();
    }
  }

  return bindings;
}

async function loadWorkerScript(bundlePath) {
  if (fs.existsSync(bundlePath)) {
    const code = fs.readFileSync(bundlePath, 'utf8');
    return { code, source: path.relative(rootDir, bundlePath) || bundlePath };
  }

  const { buildWorkerBundle } = await import('./build-worker.mjs');
  const { code } = await buildWorkerBundle({ rootDir });
  return { code, source: 'src/index.js (esbuild in-memory)' };
}

function scheduleAligned(intervalMs, callback, handles) {
  const now = Date.now();
  const remainder = now % intervalMs;
  const initialDelay = remainder === 0 ? intervalMs : intervalMs - remainder;

  const timer = setTimeout(() => {
    callback();
    const interval = setInterval(callback, intervalMs);
    interval.unref?.();
    handles.intervals.add(interval);
  }, initialDelay);

  timer.unref?.();
  handles.timeouts.add(timer);
}

async function main() {
  const bindings = collectBindings(process.env);
  const host = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
  const port = parsePort(process.env.PORT, 8787);
  const dataDir = path.resolve(process.env.DATA_DIR || '/data');
  const distDir = path.resolve(process.env.DIST_DIR || path.join(rootDir, 'dist'));
  const bundlePath = path.resolve(process.env.WORKER_BUNDLE_PATH || path.join(rootDir, 'docker', 'dist', 'worker.mjs'));
  const disableCron = isTruthyFlag(process.env.CFSMX_DISABLE_CRON);

  if (!fs.existsSync(distDir) || !fs.existsSync(path.join(distDir, 'dashboard.html'))) {
    console.error(`${LOG_PREFIX} 启动失败：未找到静态前端构建产物 (${distDir})。`);
    console.error(`${LOG_PREFIX} 请先执行 npm run build:frontend 后再启动服务。`);
    process.exit(1);
  }

  fs.mkdirSync(dataDir, { recursive: true });

  const { code: workerScript, source: workerSource } = await loadWorkerScript(bundlePath);

  const mf = new Miniflare({
    host,
    port,
    modules: true,
    script: workerScript,
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    resourcePersistencePath: dataDir,
    kvNamespaces: ['REPORT_POLICY'],
    d1Databases: {
      DB: 'server-monitor-db'
    },
    durableObjects: {
      METRICS_BROADCASTER: {
        className: 'MetricsBroadcaster',
        useSQLite: true
      }
    },
    assets: {
      directory: distDir,
      binding: 'ASSETS',
      routerConfig: {
        has_user_worker: true,
        invoke_user_worker_ahead_of_assets: true
      }
    },
    bindings
  });

  let shuttingDown = false;
  const timerHandles = {
    timeouts: new Set(),
    intervals: new Set()
  };

  const clearAllTimers = () => {
    for (const handle of timerHandles.timeouts) clearTimeout(handle);
    for (const handle of timerHandles.intervals) clearInterval(handle);
    timerHandles.timeouts.clear();
    timerHandles.intervals.clear();
  };

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${LOG_PREFIX} 收到 ${signal}，正在清理定时任务并安全关闭 SQLite 连接...`);
    clearAllTimers();
    try {
      await mf.dispose();
      console.log(`${LOG_PREFIX} 已优雅退出。`);
      process.exit(0);
    } catch (err) {
      console.error(`${LOG_PREFIX} 关闭运行环境时出现异常:`, err);
      process.exit(1);
    }
  };

  // Miniflare 内部 exitHook 会注册同步 process.exit(128+sig) 的 SIGTERM/SIGINT 处理器，
  // 会抢先打断异步 mf.dispose()；此处接管 SIGTERM/SIGINT 以保障先优雅关闭 SQLite 再退出 0，
  // 同时保留其 'exit' 监听器作为意外退出的兜底清理。
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  const readyUrl = await mf.ready;
  const actualPort = readyUrl.port || String(port);
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  // 预热并自动初始化 D1 表结构（首次启动空卷时即刻建表，避免首次访问首页出现表缺失日志）
  try {
    const warmupRes = await fetch(`http://${probeHost}:${actualPort}/api/config`);
    if (!warmupRes.ok) {
      console.warn(`${LOG_PREFIX} 预热探测 /api/config 返回状态码 ${warmupRes.status}`);
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} 预热探测失败（将在首次请求时重试）:`, err?.message || err);
  }

  const runningCrons = new Set();
  const dispatchCron = async (cron) => {
    if (shuttingDown) return;
    if (runningCrons.has(cron)) {
      console.warn(`${LOG_PREFIX} Cron (${cron}) 上一轮尚未完成，跳过本次重叠触发。`);
      return;
    }
    runningCrons.add(cron);
    try {
      const worker = await mf.getWorker();
      const result = await worker.scheduled({
        cron,
        scheduledTime: Date.now()
      });
      if (result && result.outcome && result.outcome !== 'ok') {
        console.error(`${LOG_PREFIX} Cron (${cron}) 执行结果异常: ${result.outcome}`);
      }
    } catch (err) {
      console.error(`${LOG_PREFIX} Cron (${cron}) 执行失败:`, err?.message || err);
    } finally {
      runningCrons.delete(cron);
    }
  };

  if (!disableCron) {
    scheduleAligned(MINUTE_MS, () => { void dispatchCron('*/1 * * * *'); }, timerHandles);
    scheduleAligned(HOUR_MS, () => { void dispatchCron('0 * * * *'); }, timerHandles);
  }

  const enabledBindings = [
    'DB (D1 -> SQLite)',
    'REPORT_POLICY (KV)',
    'METRICS_BROADCASTER (DO -> SQLite)',
    'ASSETS (./dist)',
    ...Object.keys(bindings).map((key) => `${key}=***`)
  ];

  console.log(`${LOG_PREFIX} 服务已就绪: http://${host}:${actualPort}`);
  console.log(`${LOG_PREFIX} Worker 入口: ${workerSource}`);
  console.log(`${LOG_PREFIX} 持久化数据目录: ${dataDir} (d1/ + do/ + kv/)`);
  console.log(`${LOG_PREFIX} 已启用绑定: ${enabledBindings.join(', ')}`);
  console.log(`${LOG_PREFIX} Cron 定时巡检: ${disableCron ? '已通过 CFSMX_DISABLE_CRON 禁用' : '已启用 (*/1 * * * *, 0 * * * *)'}`);
}

main().catch((err) => {
  console.error(`${LOG_PREFIX} 启动异常:`, err);
  process.exit(1);
});
