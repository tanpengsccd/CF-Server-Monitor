import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8')
const between = (source, start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `missing section ${start} ... ${end}`)
  return source.slice(from, to)
}

function run(shell, input, args = []) {
  const result = spawnSync(shell, args, { input, encoding: 'utf8', timeout: 5000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result
}

for (const suffix of ['', '-alpine', '-openwrt', '-synology', '-mac']) {
  const name = `install${suffix}.sh`
  const installer = read(name)
  const probe = installer.match(/<< 'PROBE_EOF'[^\n]*\n([\s\S]+?)\nPROBE_EOF\n/)[1]
  const shell = installer.split('\n')[0].slice(2)
  const engine = probe.split('\n')[0].slice(2)
  const runtime = between(probe, 'REPORT_CONNECT_TIMEOUT=', '\nreset_samples\n')
  const portable = shell === '/bin/sh' && existsSync('/bin/dash') ? '/bin/dash' : shell

  test(`${name} validates installer, embedded probe and delayed upgrade`, () => {
    const update = probe.match(/update_cmd='([\s\S]*?)\n    '/)[1]
    run(shell, installer, ['-n'])
    run(engine, probe, ['-n'])
    run(shell, update, ['-n'])
    if (shell === '/bin/sh') {
      run(portable, installer, ['-n'])
      run(portable, probe, ['-n'])
      assert.doesNotMatch(runtime + update, /\[\[|<<<|<\(|\$\{[^}]+:\d|(?:^|\s)function\s/)
    }
    assert.match(update, /\[ -s "\$tmp" \][\s\S]* -n "\$tmp" && \/bin\/(?:ba)?sh "\$tmp" install/)
    assert.match(probe, /AUTO_UPDATE_DELAY_SECONDS=60/)
    assert.match(probe, /AUTO_UPDATE\}" != "1"[\s\S]*auto_update\.lock[\s\S]*-lt 1800/)
    assert.match(installer, /mktemp "\$\{SCRIPT_FILE\}\.XXXXXX"[\s\S]*-s "\$staged"[\s\S]* -n "\$staged"[\s\S]*mv -f "\$staged" "\$SCRIPT_FILE"/)
    assert.match(installer, /\n    create_script\n    stop_old_service/)
    assert.match(probe, /run_network_worker\(\)[\s\S]*sleep 5\n/)
    assert.match(probe, /STATIC_REFRESH_INTERVAL=3600[\s\S]*NEXT_STATIC_CS" \]; then\s+(?:#.*\s+)?(?:if |OS=)[\s\S]*CPU_CORES=[\s\S]*NEXT_STATIC_CS=\$\(\(/)
    assert.match(probe, /REPORT_CONNECT_TIMEOUT=3\nREPORT_TOTAL_TIMEOUT=8/)
    assert.match(probe, /X-Agent-Config-Schema: 3[\s\S]*--max-time "\$REPORT_TOTAL_TIMEOUT" --connect-timeout "\$REPORT_CONNECT_TIMEOUT"/)
    assert.match(runtime, /MAX_SAMPLES=300\nMAX_SAMPLE_BYTES=65536\nMAX_SAMPLE_AGE=900/)
    assert.match(runtime, /jitter=[\s\S]*RETRY_DELAY=\$\(\(RETRY_DELAY \* 2\)\)/)
  })

  test(`${name} collects memory once and refreshes static specs independently`, () => {
    if (suffix === '-mac') {
      assert.equal(probe.match(/vm_stat 2>/g).length, 1)
      assert.match(probe, /NEXT_STATIC_CS" \]; then[\s\S]*hw\.memsize[\s\S]*hw\.pagesize[\s\S]*NEXT_STATIC_CS=\$\(\(/)
      const collectors = between(probe, 'get_cpu_stat() {', 'get_gpu_metrics() {')
      const { stdout } = run(engine, `
        set -u
        ${collectors}
        sysctl() {
          if [ "$1" = vm.swapusage ]; then
            echo 'vm.swapusage: total = 2.00G used = 100.00M free = 1948.00M'
          else
            echo '30 0 20 0 150'
          fi
        }
        vm_stat() { printf 'Pages free: 256.\\nPages inactive: 128.\\nPages speculative: 128.\\n'; }
        PREV_CPU_TOTAL=100 PREV_CPU_IDLE=75 MEM_TOTAL_BYTES=8388608 PAGE_SIZE=4096
        get_cpu_stat
        echo "$CPU"
        get_memory_stats
        get_swap_stats
      `)
      assert.equal(stdout, '25.00\n6\n2048 100\n')
      return
    }
    assert.equal(probe.match(/\/proc\/meminfo/g).length, 1)
    const mock = runtime.replace('/proc/meminfo 2>/dev/null', '<<MEM\n$fixture\nMEM\n  ')
    const { stdout } = run(portable, `
      ${mock}
      LOOP_START_CS=1 NEXT_STATIC_CS=0 RAM_TOTAL=0
      fixture='MemTotal: 8192 kB
MemAvailable: 2048 kB
MemFree: 4096 kB
SwapTotal: 4096 kB
SwapFree: 1024 kB'
      read_memory
      echo "$RAM_TOTAL $RAM_USED $SWAP_TOTAL $SWAP_USED"
      fixture='MemTotal: 8192 kB
MemFree: 1024 kB
Buffers: 1024 kB
Cached: 1024 kB'
      read_memory
      echo "$RAM_TOTAL $RAM_USED $SWAP_TOTAL $SWAP_USED"
    `)
    assert.equal(stdout, '8 6 4 3\n8 5 0 0\n')
  })

  test(`${name} subtracts work time and skips missed ticks without spinning`, () => {
    assert.match(runtime, suffix === '-mac' ? /CLOCK_MONOTONIC/ : /\/proc\/uptime/)
    assert.doesNotMatch(probe, /sleep "\$\{ACTIVE_INTERVAL\}"/)
    const { stdout } = run(portable, `
      ${runtime}
      read_clock() { :; }
      sleep() { echo "$1"; }
      ACTIVE_INTERVAL=5 NEXT_SAMPLE_CS=1000
      NOW_CS=1123; wait_for_sample
      NOW_CS=2700; wait_for_sample
      NOW_CS=3499; wait_for_sample
    `)
    assert.equal(stdout, '3.77\n3.00\n0.10\n')
  })

  test(`${name} evicts oldest by count, UTF-8 byte budget and age`, () => {
    const { stdout, stderr } = run(portable, `
      set -u
      ${runtime}
      reset_samples
      MAX_SAMPLES=2 LOOP_START_CS=100
      append_sample '{"ts":1,"metrics":{}}'
      append_sample '{"ts":2,"metrics":{}}'
      append_sample '{"ts":3,"metrics":{}}'
      echo "[$SAMPLES_JSON]"
      MAX_SAMPLE_BYTES=52
      append_sample '{"ts":4,"metrics":{"x":"测"}}'
      echo "[$SAMPLES_JSON]"
      LOOP_START_CS=90101
      append_sample '{"ts":5,"metrics":{}}'
      echo "[$SAMPLES_JSON]"
      MAX_SAMPLE_BYTES=2
      append_sample '{"ts":6,"metrics":{}}'
      echo "[$SAMPLES_JSON]"
    `)
    assert.deepEqual(stdout.trim().split('\n').map(line => JSON.parse(line).map(s => s.ts)), [[2, 3], [4], [5], []])
    assert.match(stderr, /dropped=1 pending=2/)
    assert.doesNotMatch(stderr, /metrics|测/)
  })

  test(`${name} retains transport and HTTP failures and clears only on 2xx`, () => {
    // Exercise only in-memory helpers and payload logic. No installation, network or real timers.
    assert.match(probe, /"timestamp":\$SAMPLE_TS,/)
    const append = between(probe, '    SAMPLE_METRICS_JSON=', '\n    if [ "$LOOP_START_CS" -lt')
    const post = between(probe, '    if [ "$COLLECT_INTERVAL" -gt 0 ] || [ "$SAMPLE_COUNT"', '\n    rm -f "$REPORT_RESPONSE_FILE"')
    const { stdout, stderr } = run(portable, `
      set -u
      ${runtime}
      reset_samples
      exec 3>&1
      read_clock() { NOW_CS=$LOOP_START_CS; }
      curl() { cat >&3; echo >&3; echo "$status"; return "$rc"; }
      apply_remote_config() { return 1; }
      CPU=1 RAM_TOTAL=2 RAM_USED=1 SWAP_TOTAL=0 SWAP_USED=0 RX_SPEED=0 TX_SPEED=0
      TEMP_DIR=. AGENT_VERSION=x WORKER_URL=unused SERVER_ID=stub SECRET="$SERVER_ID"
      REPORT_INTERVAL=60 COLLECT_INTERVAL=0 METRICS_JSON='{}' NEXT_REPORT_CS=0
      for i in 1 2 3 4; do
        SAMPLE_TS=$((i * 60000)) LOOP_START_CS=$((i * 6000))
        status=200 rc=0
        if [ "$i" = 1 ]; then rc=28; fi
        if [ "$i" = 2 ]; then status=503; fi
        if [ "$i" = 3 ]; then status=204; fi
        ${append}
        ${post}
        if [ "$i" -le 2 ]; then
          [ "$RETRY_AFTER_CS" -gt "$LOOP_START_CS" ] || exit 1
        else
          [ "$SAMPLE_COUNT:$RETRY_AFTER_CS:$RETRY_DELAY" = 0:0:5 ] || exit 2
          COLLECT_INTERVAL=5
        fi
      done
    `)
    const payloads = stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(payloads.map(p => p.samples?.map(s => s.ts)), [undefined, [60000, 120000], [60000, 120000, 180000], [240000]])
    assert.equal(payloads[2].samples[0].metrics.ram_used, '1')
    assert.doesNotMatch(stderr, /stub|unused|metrics/)
  })
}

test('Windows uses one CIM snapshot per class and schedules from Stopwatch deadlines', () => {
  const ps = read('cf-server-monitor.ps1')
  for (const type of ['Win32_OperatingSystem', 'Win32_Processor']) {
    assert.equal(ps.split('Get-CimInstance ' + type).length - 1, 1)
  }
  assert.match(ps, /cs_nextStaticMs = \$nowMs \+ 3600000/)
  assert.match(ps, /Stopwatch\]::StartNew\(\)[\s\S]*\$timer\.Stop\(\)[\s\S]*finally \{[\s\S]*Max\(60, \[int\]\$script:cs_reportInterval\)[\s\S]*cs_nextTickMs - \$endMs/)
  assert.match(ps, /cs_maxSamples = 300[\s\S]*cs_maxSampleBytes = 64KB[\s\S]*cs_maxSampleAgeMs = 900000/)
  assert.match(ps, /UTF8\.GetByteCount[\s\S]*\.Peek\(\)\.time[\s\S]*\.Dequeue\(\)\.bytes/)
  assert.match(ps, /cs_reportTimeoutSec = 8[\s\S]*'X-Agent-Config-Schema' = '3'[\s\S]*-TimeoutSec \$script:cs_reportTimeoutSec/)
  assert.match(ps, /timestamp = \$sampleTimestamp[\s\S]*-Timestamp \$sampleTimestamp/)
  assert.match(ps, /cs_pending\.Count -gt 1[\s\S]*\$payload\.samples[\s\S]*StatusCode -ge 300[\s\S]*cs_pending\.Clear\(\)[\s\S]*Get-Random[\s\S]*cs_retryAfterMs =/)
  assert.match(ps, /auto_update\.lock[\s\S]*-lt 1800[\s\S]*\.Length -eq 0[\s\S]*Parser\]::ParseFile[\s\S]*\[IO\.File\]::Replace/)
})
