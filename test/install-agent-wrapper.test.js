import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import worker from '../src/index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const shWrapperPath = resolve(root, 'public/install-agent.sh')
const ps1WrapperPath = resolve(root, 'public/install-agent.ps1')

function createTestHarness() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cfsmx-multipanel-'))
  const configBase = join(tempRoot, 'etc-config')
  const stubPath = join(tempRoot, 'mock-upstream.sh')
  const argsFile = join(tempRoot, 'captured-args.txt')
  mkdirSync(configBase, { recursive: true })

  // 桩脚本：逐参数以 NUL 分隔落盘，并按需模拟官方 cfsm-agent 写入 config.conf 与 .instance
  const stubScript = `#!/bin/sh
set -e
: > "$CFSMX_STUB_ARGS_FILE"
_inst=""
_url=""
_action=""
for _a in "$@"; do
  printf '%s\\0' "$_a" >> "$CFSMX_STUB_ARGS_FILE"
  case "$_a" in
    -instance=*) _inst=\${_a#-instance=} ;;
    -url=*) _url=\${_a#-url=} ;;
    install|uninstall) [ -z "$_action" ] && _action="$_a" ;;
  esac
done

if [ "\${CFSMX_STUB_WRITE_CONF:-0}" = "1" ] && [ "$_action" = "install" ]; then
  if [ -n "$_inst" ]; then
    _dir="\${CFSMX_CONFIG_BASE_DIR}/\${CFSMX_CONFIG_PREFIX}-\${_inst}"
    mkdir -p "$_dir"
    printf '%s\\n' "$_inst" > "\${_dir}/.instance"
  else
    _dir="\${CFSMX_CONFIG_BASE_DIR}/\${CFSMX_CONFIG_PREFIX}"
    mkdir -p "$_dir"
  fi
  printf 'WORKER_URL="%s"\\n' "$_url" > "\${_dir}/config.conf"
fi
exit 0
`
  writeFileSync(stubPath, stubScript, 'utf8')
  chmodSync(stubPath, 0o755)

  function seedInstance(instanceName, workerUrl, { omitInstanceFile = false } = {}) {
    const dir = instanceName
      ? join(configBase, `cf-probe-${instanceName}`)
      : join(configBase, 'cf-probe')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.conf'), `WORKER_URL="${workerUrl}"\n`, 'utf8')
    if (instanceName && !omitInstanceFile) {
      writeFileSync(join(dir, '.instance'), `${instanceName}\n`, 'utf8')
    }
  }

  function runWrapper(args, { extraEnv = {}, ttyInput = null } = {}) {
    if (existsSync(argsFile)) rmSync(argsFile, { force: true })
    let ttyFile = null
    if (ttyInput !== null) {
      ttyFile = join(tempRoot, `tty-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`)
      writeFileSync(ttyFile, ttyInput, 'utf8')
    }

    const env = {
      ...process.env,
      CFSMX_UPSTREAM_SCRIPT: stubPath,
      CFSMX_CONFIG_BASE_DIR: configBase,
      CFSMX_CONFIG_PREFIX: 'cf-probe',
      CFSMX_STUB_ARGS_FILE: argsFile,
      CFSMX_NON_INTERACTIVE: ttyFile ? '0' : '1',
      ...(ttyFile ? { CFSMX_TTY_INPUT: ttyFile } : {}),
      ...extraEnv
    }

    const res = spawnSync('/bin/sh', [shWrapperPath, ...args], {
      env,
      encoding: 'utf8',
      timeout: 5000
    })

    let capturedArgs = null
    if (existsSync(argsFile)) {
      const raw = readFileSync(argsFile)
      capturedArgs = raw.length === 0 ? [] : raw.toString('utf8').replace(/\0$/, '').split('\0')
    }

    return {
      status: res.status,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      capturedArgs
    }
  }

  function cleanup() {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  return { configBase, seedInstance, runWrapper, cleanup }
}

test('install-agent.sh passes strict POSIX sh -n syntax check and contains no bashisms', () => {
  execFileSync('/bin/sh', ['-n', shWrapperPath], { stdio: 'pipe' })
  const src = readFileSync(shWrapperPath, 'utf8')
  const codeOnly = src
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
  assert.ok(src.startsWith('#!/bin/sh\n'), 'must use POSIX #!/bin/sh shebang')
  assert.doesNotMatch(codeOnly, /\[\[\s/, 'must not use bash [[ ]]')
  assert.doesNotMatch(codeOnly, /\bread\s+-p\b/, 'must not use bash read -p')
  assert.doesNotMatch(codeOnly, /(^|\s)eval\s/m, 'must not use eval')
  assert.doesNotMatch(codeOnly, /(^|\s)local\s/m, 'must avoid non-POSIX local keyword')
})

test('branch A: 0 existing instances silently passes through to default cf-probe', () => {
  const h = createTestHarness()
  try {
    const res = h.runWrapper([
      'install',
      '-id=srv-1',
      '-secret=demo_secret',
      '-url=https://panel.example.com/update',
      '-auto_update=0'
    ])
    assert.equal(res.status, 0)
    assert.deepEqual(res.capturedArgs, [
      'install',
      '-id=srv-1',
      '-secret=demo_secret',
      '-url=https://panel.example.com/update',
      '-auto_update=0'
    ])
    assert.doesNotMatch(res.stdout, /检测到本机已连接/)
  } finally {
    h.cleanup()
  }
})

test('branch B: same panel URL updates default or named instance in place (case + trailing slash normalized)', () => {
  const h = createTestHarness()
  try {
    h.seedInstance('', 'https://PANEL.example.com/update/')
    h.seedInstance('demo', 'https://Demo.Example.com/update')

    // 1. 命中默认实例
    const resDefault = h.runWrapper([
      'install',
      '-id=srv-1',
      '-secret=sec1',
      '-url=https://panel.example.com/update',
      '-auto_update=0'
    ])
    assert.equal(resDefault.status, 0)
    assert.match(resDefault.stdout, /已连接到实例 cf-probe，正在原地更新配置/)
    assert.ok(!resDefault.capturedArgs.some((a) => a.startsWith('-instance=')))

    // 2. 命中命名实例 cf-probe-demo：自动补上 -instance=demo 原地更新，不建第 3 份
    const resNamed = h.runWrapper([
      'install',
      '-id=srv-2',
      '-secret=sec2',
      '-url=https://demo.example.com/update/',
      '-auto_update=1'
    ])
    assert.equal(resNamed.status, 0)
    assert.match(resNamed.stdout, /已连接到实例 cf-probe-demo，正在原地更新配置/)
    assert.ok(resNamed.capturedArgs.includes('-instance=demo'))
  } finally {
    h.cleanup()
  }
})

test('branch C: N-panel coexistence (1 -> 2 -> 3 -> 4), slug deduplication, overwrite, and abort', () => {
  const h = createTestHarness()
  try {
    h.seedInstance('', 'https://panel.example.com/update')

    // 1. --on-conflict=abort 安全中止，不调上游
    const resAbort = h.runWrapper([
      'install',
      '--on-conflict=abort',
      '-id=srv-2',
      '-secret=sec2',
      '-url=https://demo.example.com/update'
    ])
    assert.equal(resAbort.status, 0)
    assert.equal(resAbort.capturedArgs, null)
    assert.match(resAbort.stdout, /已取消安装/)

    // 2. --on-conflict=overwrite 覆盖默认实例，剥离 --on-conflict
    const resOverwrite = h.runWrapper([
      'install',
      '--on-conflict=overwrite',
      '-id=srv-2',
      '-secret=sec2',
      '-url=https://demo.example.com/update'
    ])
    assert.equal(resOverwrite.status, 0)
    assert.ok(!resOverwrite.capturedArgs.some((a) => a.includes('on-conflict')))
    assert.ok(!resOverwrite.capturedArgs.some((a) => a.startsWith('-instance=')))

    // 3. K=1 -> K=2: --on-conflict=coexist 自动提取 demo
    const resCoexist1 = h.runWrapper(
      [
        'install',
        '--on-conflict=coexist',
        '--install-ghproxy=https://ghfast.top/',
        '-id=srv-demo-1',
        '-secret=sec2',
        '-url=https://demo.example.com/update'
      ],
      { extraEnv: { CFSMX_STUB_WRITE_CONF: '1' } }
    )
    assert.equal(resCoexist1.status, 0)
    assert.ok(resCoexist1.capturedArgs.includes('-instance=demo'))
    assert.ok(!resCoexist1.capturedArgs.some((a) => a.includes('on-conflict')))
    assert.match(resCoexist1.stdout, /共 2 个实例/)
    assert.match(resCoexist1.stdout, /uninstall -instance=demo/)
    assert.match(resCoexist1.stdout, /uninstall --all/)
    assert.match(resCoexist1.stdout, /ghfast\.top/)
    assert.doesNotMatch(resCoexist1.stdout, /~12 MB/)

    // 4. K=2 -> K=3: 另一域名同样提取基础名 demo，撞名自动顺延 demo-2，且触发 >=3 温和内存提示
    const resCoexist2 = h.runWrapper(
      [
        'install',
        '--on-conflict=coexist',
        '-id=srv-demo-2',
        '-secret=sec3',
        '-url=https://demo.other.example.org/update'
      ],
      { extraEnv: { CFSMX_STUB_WRITE_CONF: '1' } }
    )
    assert.equal(resCoexist2.status, 0)
    assert.ok(resCoexist2.capturedArgs.includes('-instance=demo-2'))
    assert.match(resCoexist2.stdout, /共 3 个实例/)
    assert.match(resCoexist2.stdout, /~12 MB/)

    // 5. K=3 -> K=4: 泛用前缀 panel.acme.example.com 智能提取 acme
    const resCoexist3 = h.runWrapper(
      [
        'install',
        '--on-conflict=coexist',
        '-id=srv-acme',
        '-secret=sec4',
        '-url=https://panel.acme.example.com/update'
      ],
      { extraEnv: { CFSMX_STUB_WRITE_CONF: '1' } }
    )
    assert.equal(resCoexist3.status, 0)
    assert.ok(resCoexist3.capturedArgs.includes('-instance=acme'))
    assert.match(resCoexist3.stdout, /共 4 个实例/)

    // 6. K=4 -> K=5: 裸 IP 生成干净 slug
    const resIp = h.runWrapper([
      'install',
      '--on-conflict=coexist',
      '-id=srv-ip',
      '-secret=sec5',
      '-url=https://198.51.100.25:8080/update'
    ])
    assert.equal(resIp.status, 0)
    assert.ok(resIp.capturedArgs.includes('-instance=ip-198-51-100-25'))
  } finally {
    h.cleanup()
  }
})

test('branch C interactive menu validates custom instance names, rejects duplicates, and non-interactive falls back cleanly', () => {
  const h = createTestHarness()
  try {
    h.seedInstance('', 'https://panel.example.com/update')
    h.seedInstance('demo', 'https://demo.example.com/update')

    // 1. 交互菜单：选 2 -> 输非法名 -> 输已存在名 demo -> 输合法名 stage
    const resInteractive = h.runWrapper(
      ['install', '-id=srv-stage', '-secret=sec', '-url=https://stage.panel.example.com/update'],
      { ttyInput: '2\nBad Name!\ndemo\nstage\n' }
    )
    assert.equal(resInteractive.status, 0)
    assert.ok(resInteractive.capturedArgs.includes('-instance=stage'))
    assert.match(resInteractive.stderr, /实例名不合法/)
    assert.match(resInteractive.stderr, /cf-probe-demo 已存在/)

    // 2. 交互菜单：直接回车默认选 [1] 覆盖默认实例
    const resEnterDefault = h.runWrapper(
      ['install', '-id=srv-enter', '-secret=sec', '-url=https://other.example.com/update'],
      { ttyInput: '\n' }
    )
    assert.equal(resEnterDefault.status, 0)
    assert.ok(!resEnterDefault.capturedArgs.some((a) => a.startsWith('-instance=')))
    assert.match(resEnterDefault.stdout, /覆盖默认实例/)

    // 3. 交互菜单：输入 0 取消安装
    const resCancel = h.runWrapper(
      ['install', '-id=srv-cancel', '-secret=sec', '-url=https://other.example.com/update'],
      { ttyInput: '0\n' }
    )
    assert.equal(resCancel.status, 0)
    assert.equal(resCancel.capturedArgs, null)
    assert.match(resCancel.stdout, /已取消安装/)

    // 4. 无交互终端且未传 --on-conflict：打印 WARN 并回退默认覆盖
    const resNonInteractive = h.runWrapper([
      'install',
      '-id=srv-ci',
      '-secret=sec',
      '-url=https://other.example.com/update'
    ])
    assert.equal(resNonInteractive.status, 0)
    assert.match(resNonInteractive.stdout, /当前无交互终端.*--on-conflict=coexist/)
    assert.ok(!resNonInteractive.capturedArgs.some((a) => a.startsWith('-instance=')))
  } finally {
    h.cleanup()
  }
})

test('explicit -instance, non-install actions, and special characters in args pass through losslessly', () => {
  const h = createTestHarness()
  try {
    h.seedInstance('', 'https://panel.example.com/update')

    // 1. 显式 -instance=custom 跳过冲突检测直接透传，同时剥离 --on-conflict 且保真带空格/特殊字符的参数
    const resExplicit = h.runWrapper([
      'install',
      '--on-conflict=abort',
      '-instance=custom',
      '-id=srv-9',
      '-secret=s!@# $%^&*()',
      '-url=https://new.example.com/update',
      '-name=Tokyo Edge 01 (Prod)',
      "-ua=My Custom UA 'v2' $HOME"
    ])
    assert.equal(resExplicit.status, 0)
    assert.deepEqual(resExplicit.capturedArgs, [
      'install',
      '-instance=custom',
      '-id=srv-9',
      '-secret=s!@# $%^&*()',
      '-url=https://new.example.com/update',
      '-name=Tokyo Edge 01 (Prod)',
      "-ua=My Custom UA 'v2' $HOME"
    ])

    // 2. 非 install（uninstall）直接透传且不误删参数
    const resUninstall = h.runWrapper([
      'uninstall',
      '--all',
      '--install-ghproxy=https://ghfast.top/'
    ])
    assert.equal(resUninstall.status, 0)
    assert.deepEqual(resUninstall.capturedArgs, [
      'uninstall',
      '--all',
      '--install-ghproxy=https://ghfast.top/'
    ])

    // 3. 无效 --on-conflict 值直接报错退出 1
    const resInvalid = h.runWrapper(['install', '--on-conflict=unknown', '-url=https://new.example.com/update'])
    assert.equal(resInvalid.status, 1)
    assert.match(resInvalid.stderr, /无效的 --on-conflict/)
  } finally {
    h.cleanup()
  }
})

test('install-agent.ps1 preserves TLS 1.2, ProgramData N-panel scan, conflict options and upstream delegation', () => {
  const ps1 = readFileSync(ps1WrapperPath, 'utf8')
  assert.match(ps1, /SecurityProtocolType\]::Tls12/, 'must enable TLS 1.2 for legacy Windows')
  assert.match(ps1, /ProgramData/, 'must scan ProgramData config directory')
  assert.match(ps1, /--on-conflict/, 'must handle and strip --on-conflict')
  assert.match(ps1, /\.instance/, 'must validate .instance marker file')
  assert.match(ps1, /huilang-me\/cfsm-agent\/main/, 'must delegate to official cfsm-agent install.ps1')
  assert.match(ps1, /uninstall -instance=/, 'must print single-instance uninstall hint')
  assert.match(ps1, /uninstall --all/, 'must print full uninstall hint')
})

test('Worker routes /install-agent.sh and /install-agent.ps1 bypass global Turnstile and respond as text/plain', async () => {
  const shBody = readFileSync(shWrapperPath, 'utf8')
  const ps1Body = readFileSync(ps1WrapperPath, 'utf8')
  const assetMap = {
    '/install-agent.sh': shBody,
    '/install-agent.ps1': ps1Body
  }

  const env = {
    API_SECRET: 'test_secret_123456',
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname
        if (Object.prototype.hasOwnProperty.call(assetMap, pathname)) {
          return new Response(assetMap[pathname], { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      }
    },
    DB: {
      prepare() {
        return {
          async first() {
            return { value: JSON.stringify({ turnstile_enabled: 'true', turnstile_secret_key: 'turnstile_sec' }) }
          },
          async all() {
            return { results: [] }
          },
          async run() {
            return { success: true }
          }
        }
      }
    }
  }

  for (const scriptPath of ['/install-agent.sh', '/install-agent.ps1']) {
    const res = await worker.fetch(new Request(`https://panel.example.com${scriptPath}`), env, {})
    assert.equal(res.status, 200, `${scriptPath} should bypass Turnstile and return 200`)
    assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8')
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff')
    const text = await res.text()
    assert.equal(text, assetMap[scriptPath].replace(/^\uFEFF/, ''))

    const headRes = await worker.fetch(new Request(`https://panel.example.com${scriptPath}`, { method: 'HEAD' }), env, {})
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('Content-Type'), 'text/plain; charset=utf-8')
  }

  // ASSETS 缺失时安全返回 404 纯文本，绝不回落 HTML
  const missingEnv = { ...env, ASSETS: { async fetch() { return new Response('Not Found', { status: 404 }) } } }
  const missingRes = await worker.fetch(new Request('https://panel.example.com/install-agent.sh'), missingEnv, {})
  assert.equal(missingRes.status, 404)
  assert.equal(missingRes.headers.get('Content-Type'), 'text/plain; charset=utf-8')
})

test('report URL overrides reach the external installer as a single supported -url argument', t => {
  const harness = createTestHarness()
  t.after(harness.cleanup)
  const url = 'https://ingest.example.com/u/ExamplePath'
  const extraEnv = { CFSM_REPORT_URL: url }
  assert.deepEqual(harness.runWrapper(['install'], { extraEnv }).capturedArgs, ['install', '-url=' + url])
  assert.deepEqual(harness.runWrapper(['install', '--report-url=' + url]).capturedArgs, ['install', '-url=' + url])
  assert.deepEqual(harness.runWrapper(['install', '-url=explicit'], { extraEnv }).capturedArgs, ['install', '-url=explicit'])
  assert.match(readFileSync(ps1WrapperPath, 'utf8'), /CFSM_REPORT_URL/)
})

test('PowerShell -File keeps the scheme, case-sensitive path and explicit URL precedence', t => {
  const pwsh = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
  if (spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).error?.code === 'ENOENT') {
    return t.skip('PowerShell unavailable')
  }
  const dir = mkdtempSync(join(tmpdir(), 'cfsmx-powershell-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'stub.ps1')
  const output = join(dir, 'args.txt')
  writeFileSync(script, '[System.IO.File]::WriteAllLines($env:CFSMX_STUB_ARGS_FILE, [string[]]$args)\nexit 0\n')
  const url = 'https://ingest.example.com/u/ExamplePath'
  for (const [flags, expected] of [[[], url], [['-url=' + url + 'A'], url + 'A'], [['--report-url=' + url + 'B'], url + 'B']]) {
    execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', ps1WrapperPath, 'install', '-instance=example', ...flags], {
      env: { ...process.env, CFSMX_UPSTREAM_SCRIPT: script, CFSMX_STUB_ARGS_FILE: output, CFSM_REPORT_URL: url }
    })
    assert.deepEqual(readFileSync(output, 'utf8').trim().split(/\r?\n/), ['install', '-instance=example', '-url=' + expected])
  }
})
