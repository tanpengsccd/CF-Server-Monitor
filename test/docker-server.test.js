import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildWorkerBundle } from '../docker/build-worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const serverEntry = path.join(rootDir, 'docker', 'server.mjs');
const distDashboardPath = path.join(rootDir, 'dist', 'dashboard.html');

const TEST_API_SECRET = 'demo_docker_api_secret_placeholder_2026';
const TEST_MCP_API_KEY = 'demo_docker_mcp_key_placeholder_123456';

function ensureFrontendBuilt() {
  if (!fs.existsSync(distDashboardPath)) {
    execFileSync(process.execPath, [path.join(rootDir, 'scripts', 'build.js')], {
      cwd: rootDir,
      stdio: 'pipe'
    });
  }
}

function spawnDockerServer(extraEnv = {}) {
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    CFSMX_DISABLE_CRON: '1',
    ...extraEnv
  };

  // 删除代理变量避免本地 127.0.0.1 探测误走外部代理
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.all_proxy;
  delete env.ALL_PROXY;

  const child = spawn(process.execPath, [serverEntry], {
    cwd: rootDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  let readyResolve;
  let readyReject;
  let settled = false;

  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // 防止不等待 readyPromise 的负向测试用例触发 unhandledRejection
  readyPromise.catch(() => {});

  const timeout = setTimeout(() => {
    if (!settled) {
      settled = true;
      readyReject(new Error(`启动超时。\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }
  }, 30000);

  const checkReady = () => {
    if (settled) return;
    const match = stdout.match(/服务已就绪:\s*(http:\/\/[^\s]+)/);
    if (match) {
      settled = true;
      clearTimeout(timeout);
      readyResolve(match[1]);
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    checkReady();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      clearTimeout(timeout);
      if (!settled) {
        settled = true;
        readyReject(new Error(`进程提前退出 (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
      resolve({ code, signal });
    });
  });

  async function stopGracefully() {
    if (child.exitCode !== null || child.signalCode !== null) {
      return exitPromise;
    }
    child.kill('SIGTERM');
    let stopTimer;
    try {
      const result = await Promise.race([
        exitPromise,
        new Promise((_, reject) => {
          stopTimer = setTimeout(() => reject(new Error('SIGTERM 优雅停机超时')), 15000);
          stopTimer.unref?.();
        })
      ]);
      return result;
    } finally {
      if (stopTimer) clearTimeout(stopTimer);
    }
  }

  return {
    child,
    readyPromise,
    exitPromise,
    stopGracefully,
    getLogs: () => ({ stdout, stderr })
  };
}

test('docker/server.mjs 缺失 API_SECRET 时拒绝裸奔启动并退出非 0', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfsmx-docker-nosecret-'));
  try {
    const proc = spawnDockerServer({
      API_SECRET: '',
      DATA_DIR: tempDataDir
    });
    const exit = await proc.exitPromise;
    const { stderr } = proc.getLogs();

    assert.notEqual(exit.code, 0, '未设置 API_SECRET 必须以非 0 状态码退出');
    assert.match(stderr, /API_SECRET/, '错误信息应明确指出缺少 API_SECRET');
  } finally {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});

test('docker/server.mjs 端到端全栈路由、鉴权、预构建 Bundle 与 D1 跨重启持久化', async () => {
  ensureFrontendBuilt();

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfsmx-docker-e2e-'));
  const dataDir = path.join(tempRoot, 'data');
  const prebuiltBundlePath = path.join(tempRoot, 'worker.mjs');

  let firstProc = null;
  let secondProc = null;

  try {
    // 1. 首次启动（验证内存 esbuild 加载模式）
    firstProc = spawnDockerServer({
      API_SECRET: TEST_API_SECRET,
      MCP_API_KEY: TEST_MCP_API_KEY,
      DATA_DIR: dataDir,
      WORKER_BUNDLE_PATH: prebuiltBundlePath // 此时尚不存在，自动回退内存打包
    });

    const baseUrl = await firstProc.readyPromise;
    const firstLogs = firstProc.getLogs();
    assert.equal(firstLogs.stdout.includes(TEST_API_SECRET), false, '启动日志严禁泄露 API_SECRET 明文');
    assert.equal(firstLogs.stdout.includes(TEST_MCP_API_KEY), false, '启动日志严禁泄露 MCP_API_KEY 明文');

    // GET /
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get('content-type') || '', /text\/html/i);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /<html/i);

    // GET /admin
    const adminRes = await fetch(`${baseUrl}/admin`);
    assert.equal(adminRes.status, 200);
    assert.match(adminRes.headers.get('content-type') || '', /text\/html/i);

    // GET /api/config
    const configRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(configRes.status, 200);
    const configJson = await configRes.json();
    assert.equal(typeof configJson.version, 'string');
    assert.equal(typeof configJson.is_public, 'boolean');

    // GET /__do/health（确认 Durable Object SQLite 绑定正常）
    assert.equal((await fetch(`${baseUrl}/__do/health`)).status, 401);
    const doHealthRes = await fetch(`${baseUrl}/__do/health`, {
      headers: { Authorization: `Bearer ${TEST_MCP_API_KEY}` }
    });
    assert.equal(doHealthRes.status, 200);
    const doHealthJson = await doHealthRes.json();
    assert.equal(doHealthJson.ok, true);

    // GET /install-agent.sh
    const shRes = await fetch(`${baseUrl}/install-agent.sh`);
    assert.equal(shRes.status, 200);
    assert.match(shRes.headers.get('content-type') || '', /text\/plain/i);
    const shText = await shRes.text();
    assert.equal(shText.startsWith('#!/bin/sh'), true, '/install-agent.sh 首行应为 #!/bin/sh');

    // GET /install-agent.ps1
    const ps1Res = await fetch(`${baseUrl}/install-agent.ps1`);
    assert.equal(ps1Res.status, 200);
    assert.match(ps1Res.headers.get('content-type') || '', /text\/plain/i);
    const ps1Text = await ps1Res.text();
    assert.ok(ps1Text.length > 100, '/install-agent.ps1 应返回完整脚本内容');

    // GET /api/v1/openapi.json
    const openapiRes = await fetch(`${baseUrl}/api/v1/openapi.json`);
    assert.equal(openapiRes.status, 200);
    const openapiJson = await openapiRes.json();
    assert.ok(openapiJson.paths?.['/api/v1/me'], 'OpenAPI 规范应包含 /api/v1/me');

    // 未鉴权 GET /api/v1/me -> 401
    const unauthMeRes = await fetch(`${baseUrl}/api/v1/me`);
    assert.equal(unauthMeRes.status, 401);

    // 携 Bearer MCP_API_KEY 访问 GET /api/v1/me -> 200 + X-CFSM-Token-Scope: full
    const authMeRes = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${TEST_MCP_API_KEY}` }
    });
    assert.equal(authMeRes.status, 200);
    assert.equal(authMeRes.headers.get('X-CFSM-Token-Scope'), 'full');
    const authMeJson = await authMeRes.json();
    assert.equal(authMeJson.ok, true);
    assert.equal(authMeJson.data.kind, 'env_key');

    // 创建一台测试节点写入 D1
    const createRes = await fetch(`${baseUrl}/api/v1/servers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_MCP_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name: 'Docker Persistence Node' })
    });
    assert.equal(createRes.status, 201);
    const createdJson = await createRes.json();
    const serverId = createdJson.data?.server?.id;
    assert.ok(serverId, '应成功创建测试节点并返回 server.id');

    // 优雅停机（SIGTERM -> 退出码 0）
    const stopResult = await firstProc.stopGracefully();
    assert.equal(stopResult.code, 0, '收到 SIGTERM 后应优雅退出并返回退出码 0');
    assert.equal(fs.existsSync(path.join(dataDir, 'd1')), true, 'DATA_DIR/d1 应存在持久化文件');

    // 2. 预构建单文件 Worker bundle，并使用同一 DATA_DIR 重启容器服务
    const built = await buildWorkerBundle({ rootDir, outFile: prebuiltBundlePath });
    assert.ok(built.bytes > 10000);

    secondProc = spawnDockerServer({
      API_SECRET: TEST_API_SECRET,
      MCP_API_KEY: TEST_MCP_API_KEY,
      DATA_DIR: dataDir,
      WORKER_BUNDLE_PATH: prebuiltBundlePath
    });

    const restartedUrl = await secondProc.readyPromise;
    const detailRes = await fetch(`${restartedUrl}/api/v1/servers/${serverId}`, {
      headers: { Authorization: `Bearer ${TEST_MCP_API_KEY}` }
    });
    assert.equal(detailRes.status, 200, '重启后应能从持久化 D1 中查回先前创建的节点');
    const detailJson = await detailRes.json();
    const persistedServer = detailJson.data?.server || detailJson.data;
    assert.equal(persistedServer?.id, serverId);
    assert.equal(persistedServer?.name, 'Docker Persistence Node');

    const secondStop = await secondProc.stopGracefully();
    assert.equal(secondStop.code, 0);
  } finally {
    if (firstProc) {
      await firstProc.stopGracefully().catch(() => { firstProc.child.kill('SIGKILL'); });
    }
    if (secondProc) {
      await secondProc.stopGracefully().catch(() => { secondProc.child.kill('SIGKILL'); });
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
