# CFSMX 通用多面板（N 面板）智能引导脚本（Windows PowerShell 5.1+ / 7+）
# 底层探针下载、SHA-256 校验与系统服务安装 100% 委托官方 huilang-me/cfsm-agent。
# 源码明文可审计，零外部依赖。

$ErrorActionPreference = 'Stop'

# 兼容 Windows 8 / Server 2012 R2 等默认禁用 TLS 1.2 的环境
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$UpstreamRawBase = 'https://raw.githubusercontent.com/huilang-me/cfsm-agent/main'
$InstanceNameRegex = '^[a-z0-9][a-z0-9_-]{0,31}$'

function Remove-TrailingSlashes {
  param([string]$Value)
  if ($null -eq $Value) { return '' }
  return $Value.TrimEnd('/')
}

function Trim-AndUnquote {
  param([string]$Value)
  if ($null -eq $Value) { return '' }
  $v = $Value.Trim()
  if (($v.StartsWith('"') -and $v.EndsWith('"') -and $v.Length -ge 2) -or
      ($v.StartsWith("'") -and $v.EndsWith("'") -and $v.Length -ge 2)) {
    $v = $v.Substring(1, $v.Length - 2)
  }
  return $v.Trim()
}

function Normalize-PanelUrl {
  param([string]$Value)
  $raw = Remove-TrailingSlashes (Trim-AndUnquote $Value)
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  if ($raw -match '^([A-Za-z][A-Za-z0-9+.-]*)://([^/]+)(.*)$') {
    $scheme = $Matches[1].ToLowerInvariant()
    $auth = $Matches[2].ToLowerInvariant()
    $path = $Matches[3]
    return "${scheme}://${auth}${path}"
  }
  return $raw
}

function Test-ValidInstanceName {
  param([string]$Name)
  if ([string]::IsNullOrEmpty($Name)) { return $false }
  return $Name -cmatch $InstanceNameRegex
}

function ConvertTo-SafeSlug {
  param([string]$Raw)
  if ([string]::IsNullOrWhiteSpace($Raw)) { return 'panel' }
  $slug = $Raw.ToLowerInvariant() -replace '[^a-z0-9_-]', '-'
  $slug = $slug -replace '-{2,}', '-'
  $slug = $slug.Trim('-', '_')
  if ([string]::IsNullOrEmpty($slug)) { return 'panel' }
  if ($slug -notmatch '^[a-z0-9]') {
    $slug = "p-$slug"
  }
  if ($slug.Length -gt 28) {
    $slug = $slug.Substring(0, 28).TrimEnd('-', '_')
  }
  if ([string]::IsNullOrEmpty($slug)) { return 'panel' }
  return $slug
}

function Test-GenericSubdomain {
  param([string]$Seg)
  return $Seg -in @('www', 'panel', 'monitor', 'status', 'cfsm', 'cfsmx', 'app', 'api', 'probe', 'tz', 'vps', 'server', 'node', 'dash', 'dashboard')
}

function Test-CommonTldSegment {
  param([string]$Seg)
  return $Seg -in @('com', 'net', 'org', 'io', 'dev', 'cn', 'co', 'me', 'xyz', 'top', 'cc', 'work', 'site', 'app', 'cloud', 'info', 'biz', 'tv', 'uk', 'jp', 'de', 'fr', 'us', 'workers', 'pages')
}

function Get-BaseSlugFromUrl {
  param([string]$Url)
  $norm = Normalize-PanelUrl $Url
  if ([string]::IsNullOrEmpty($norm)) { return 'panel' }

  $hostPart = $norm -replace '^[a-z][a-z0-9+.-]*://', ''
  $hostPart = ($hostPart -split '/')[0]
  if ($hostPart.Contains('@')) {
    $hostPart = ($hostPart -split '@')[-1]
  }

  if ($hostPart.StartsWith('[')) {
    $endIdx = $hostPart.IndexOf(']')
    if ($endIdx -gt 1) {
      $hostPart = $hostPart.Substring(1, $endIdx - 1)
    }
  } elseif ($hostPart.Contains(':')) {
    $hostPart = ($hostPart -split ':')[0]
  }

  if ([string]::IsNullOrWhiteSpace($hostPart)) { return 'panel' }

  # IPv4 / IPv6
  if ($hostPart -match '^[0-9.]+$' -or $hostPart.Contains(':')) {
    return ConvertTo-SafeSlug "ip-$hostPart"
  }

  $parts = $hostPart -split '\.'
  $pick = $parts[0]
  if ((Test-GenericSubdomain $pick) -and $parts.Length -ge 2) {
    $second = $parts[1]
    if (-not [string]::IsNullOrEmpty($second) -and -not (Test-CommonTldSegment $second)) {
      if ((Test-GenericSubdomain $second) -and $parts.Length -ge 3 -and -not (Test-CommonTldSegment $parts[2])) {
        $pick = $parts[2]
      } else {
        $pick = $second
      }
    }
  }
  return ConvertTo-SafeSlug $pick
}

function Read-WorkerUrlFromConf {
  param([string]$ConfPath)
  if (-not (Test-Path -LiteralPath $ConfPath -PathType Leaf)) { return '' }
  foreach ($line in Get-Content -LiteralPath $ConfPath -ErrorAction SilentlyContinue) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrEmpty($trimmed) -or $trimmed.StartsWith('#')) { continue }
    if ($trimmed -match '(?:^|\s)WORKER_URL=(.*)$') {
      return Trim-AndUnquote $Matches[1]
    }
  }
  return ''
}

function Get-ConfigBaseDir {
  if (-not [string]::IsNullOrWhiteSpace($env:CFSMX_CONFIG_BASE_DIR)) {
    return $env:CFSMX_CONFIG_BASE_DIR
  }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramData)) {
    return $env:ProgramData
  }
  return 'C:\ProgramData'
}

function Get-ExistingInstances {
  $baseDir = Get-ConfigBaseDir
  $items = New-Object System.Collections.Generic.List[object]

  $defaultConf = Join-Path (Join-Path $baseDir 'cf-probe') 'config.conf'
  if (Test-Path -LiteralPath $defaultConf -PathType Leaf) {
    $rawUrl = Read-WorkerUrlFromConf $defaultConf
    $items.Add([PSCustomObject]@{
      Name    = ''
      Label   = 'cf-probe（默认）'
      RawUrl  = $rawUrl
      NormUrl = Normalize-PanelUrl $rawUrl
    })
  }

  if (Test-Path -LiteralPath $baseDir -PathType Container) {
    $dirs = Get-ChildItem -LiteralPath $baseDir -Directory -Filter 'cf-probe-*' -ErrorAction SilentlyContinue | Sort-Object Name
    foreach ($dir in $dirs) {
      $confPath = Join-Path $dir.FullName 'config.conf'
      $instFile = Join-Path $dir.FullName '.instance'
      if (-not (Test-Path -LiteralPath $confPath -PathType Leaf)) { continue }
      if (-not (Test-Path -LiteralPath $instFile -PathType Leaf)) { continue }

      $suffix = $dir.Name.Substring('cf-probe-'.Length)
      $instVal = ((Get-Content -LiteralPath $instFile -TotalCount 1 -ErrorAction SilentlyContinue) -join '').Trim()
      if ([string]::IsNullOrEmpty($instVal) -or $instVal -cne $suffix) { continue }
      if (-not (Test-ValidInstanceName $instVal)) { continue }

      $rawUrl = Read-WorkerUrlFromConf $confPath
      $items.Add([PSCustomObject]@{
        Name    = $instVal
        Label   = "cf-probe-$instVal"
        RawUrl  = $rawUrl
        NormUrl = Normalize-PanelUrl $rawUrl
      })
    }
  }

  return $items
}

function Test-InstanceExists {
  param(
    [System.Collections.Generic.List[object]]$Instances,
    [string]$Candidate
  )
  foreach ($item in $Instances) {
    if ($item.Name -ceq $Candidate) { return $true }
  }
  return $false
}

function Get-SuggestedUniqueInstanceName {
  param(
    [System.Collections.Generic.List[object]]$Instances,
    [string]$TargetUrl
  )
  $base = Get-BaseSlugFromUrl $TargetUrl
  if (-not (Test-InstanceExists -Instances $Instances -Candidate $base)) {
    return $base
  }
  $idx = 2
  while ($true) {
    $suffix = "-$idx"
    $maxBase = 32 - $suffix.Length
    $trimmed = if ($base.Length -gt $maxBase) { $base.Substring(0, $maxBase).TrimEnd('-', '_') } else { $base }
    if ([string]::IsNullOrEmpty($trimmed)) { $trimmed = 'p' }
    $cand = "$trimmed$suffix"
    if (-not (Test-InstanceExists -Instances $Instances -Candidate $cand)) {
      return $cand
    }
    $idx++
  }
}

function Write-InstanceList {
  param([System.Collections.Generic.List[object]]$Instances)
  $n = 1
  foreach ($item in $Instances) {
    $urlDisp = if ([string]::IsNullOrWhiteSpace($item.RawUrl)) { '(未知面板 URL)' } else { $item.RawUrl }
    Write-Host ("  {0}. {1,-24} -> {2}" -f $n, $item.Label, $urlDisp)
    $n++
  }
}

function Get-UpstreamUrl {
  param([string]$Proxy, [string]$FileName)
  if (-not [string]::IsNullOrWhiteSpace($Proxy)) {
    $cleanProxy = Remove-TrailingSlashes $Proxy
    return "${cleanProxy}/${UpstreamRawBase}/${FileName}"
  }
  return "${UpstreamRawBase}/${FileName}"
}

function Quote-PsSingle {
  param([string]$Value)
  return "'" + ($Value -replace "'", "''") + "'"
}

function Invoke-UpstreamInstaller {
  param(
    [string[]]$ForwardArgs,
    [string]$Proxy
  )

  if (-not [string]::IsNullOrWhiteSpace($env:CFSMX_UPSTREAM_SCRIPT)) {
    if (-not (Test-Path -LiteralPath $env:CFSMX_UPSTREAM_SCRIPT -PathType Leaf)) {
      throw "CFSMX_UPSTREAM_SCRIPT 不存在: $($env:CFSMX_UPSTREAM_SCRIPT)"
    }
    & $env:CFSMX_UPSTREAM_SCRIPT @ForwardArgs
    return $LASTEXITCODE
  }

  $upstreamUrl = Get-UpstreamUrl -Proxy $Proxy -FileName 'install.ps1'
  $tmpScript = Join-Path $env:TEMP ("cfsmx-upstream-{0}.ps1" -f ([Guid]::NewGuid().ToString('N')))
  try {
    Invoke-WebRequest -Uri $upstreamUrl -OutFile $tmpScript -UseBasicParsing
    if (-not (Test-Path -LiteralPath $tmpScript -PathType Leaf) -or (Get-Item -LiteralPath $tmpScript).Length -eq 0) {
      throw "官方安装脚本下载为空: $upstreamUrl"
    }
    & $tmpScript @ForwardArgs
    if ($null -eq $LASTEXITCODE) { return 0 }
    return $LASTEXITCODE
  } finally {
    if (Test-Path -LiteralPath $tmpScript -PathType Leaf) {
      Remove-Item -LiteralPath $tmpScript -Force -ErrorAction SilentlyContinue
    }
  }
}

function Test-InteractiveConsole {
  if ($env:CFSMX_NON_INTERACTIVE -eq '1') { return $false }
  try {
    return [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
  } catch {
    return $false
  }
}

# ---------------------------------------------------------------------------
# 参数解析与无损过滤（剥离 --on-conflict，原样透传其余参数）
# ---------------------------------------------------------------------------

$Action = ''
$ExplicitInstance = ''
$TargetUrl = ''
$GhProxy = ''
$OnConflict = ''
$PassArgs = New-Object System.Collections.Generic.List[string]

$rawArgs = @($args)
$i = 0
while ($i -lt $rawArgs.Count) {
  $arg = [string]$rawArgs[$i]

  # PowerShell -File may split a switch at the scheme colon into two arguments.
  if ($arg -match '^(-{1,2}url|--report-url|--install-ghproxy)=https?$' -and
      ($i + 1) -lt $rawArgs.Count -and $rawArgs[$i + 1] -like '//*') {
    $i++
    $arg = $arg + ':' + $rawArgs[$i]
  }

  if ($arg -like '--on-conflict=*') {
    $OnConflict = $arg.Substring('--on-conflict='.Length)
    $i++
    continue
  }
  if ($arg -eq '--on-conflict') {
    if (($i + 1) -lt $rawArgs.Count) {
      $OnConflict = [string]$rawArgs[$i + 1]
      $i += 2
    } else {
      $i++
    }
    continue
  }

  if ($arg -like '-instance=*' -or $arg -like '--instance=*') {
    $ExplicitInstance = ($arg -split '=', 2)[1]
    $PassArgs.Add($arg)
    $i++
    continue
  }
  if ($arg -eq '-instance' -or $arg -eq '--instance') {
    $PassArgs.Add($arg)
    if (($i + 1) -lt $rawArgs.Count) {
      $ExplicitInstance = [string]$rawArgs[$i + 1]
      $PassArgs.Add($ExplicitInstance)
      $i += 2
    } else {
      $i++
    }
    continue
  }

  if ($arg -like '--report-url=*') {
    $arg = '-url=' + ($arg -split '=', 2)[1]
  }
  if ($arg -like '-url=*' -or $arg -like '--url=*') {
    $TargetUrl = ($arg -split '=', 2)[1]
    $PassArgs.Add($arg)
    $i++
    continue
  }
  if ($arg -eq '-url' -or $arg -eq '--url') {
    $PassArgs.Add($arg)
    if (($i + 1) -lt $rawArgs.Count) {
      $TargetUrl = [string]$rawArgs[$i + 1]
      $PassArgs.Add($TargetUrl)
      $i += 2
    } else {
      $i++
    }
    continue
  }

  if ($arg -like '--install-ghproxy=*') {
    $GhProxy = $arg.Substring('--install-ghproxy='.Length)
    $PassArgs.Add($arg)
    $i++
    continue
  }
  if ($arg -eq '--install-ghproxy') {
    $PassArgs.Add($arg)
    if (($i + 1) -lt $rawArgs.Count) {
      $GhProxy = [string]$rawArgs[$i + 1]
      $PassArgs.Add($GhProxy)
      $i += 2
    } else {
      $i++
    }
    continue
  }

  if (-not $arg.StartsWith('-') -and [string]::IsNullOrEmpty($Action)) {
    $Action = $arg
  }
  $PassArgs.Add($arg)
  $i++
}

if ($Action -eq 'install' -and !$TargetUrl -and $env:CFSM_REPORT_URL) {
  $TargetUrl = $env:CFSM_REPORT_URL
  $PassArgs.Add("-url=$TargetUrl")
}

if (-not [string]::IsNullOrEmpty($OnConflict) -and ($OnConflict -notin @('overwrite', 'coexist', 'abort'))) {
  Write-Error "[ERROR] 无效的 --on-conflict 参数值: $OnConflict（仅支持 overwrite|coexist|abort）"
  exit 1
}

# 非 install 或显式指定 -instance= 时直接透传官方脚本
if ($Action -ne 'install' -or -not [string]::IsNullOrEmpty($ExplicitInstance)) {
  $rc = Invoke-UpstreamInstaller -ForwardArgs $PassArgs.ToArray() -Proxy $GhProxy
  exit $rc
}

# ---------------------------------------------------------------------------
# 通用 N 面板全量探测状态机
# ---------------------------------------------------------------------------

$existing = Get-ExistingInstances

# 分支 A：0 个已装实例，静默直通安装默认实例
if ($existing.Count -eq 0) {
  $rc = Invoke-UpstreamInstaller -ForwardArgs $PassArgs.ToArray() -Proxy $GhProxy
  exit $rc
}

$targetNorm = Normalize-PanelUrl $TargetUrl
$matched = $null
if (-not [string]::IsNullOrEmpty($targetNorm)) {
  foreach ($item in $existing) {
    if (-not [string]::IsNullOrEmpty($item.NormUrl) -and $item.NormUrl -ceq $targetNorm) {
      $matched = $item
      break
    }
  }
}

# 分支 B：目标面板 URL 命中现有实例（默认或命名实例），原地更新
if ($null -ne $matched) {
  if ([string]::IsNullOrEmpty($matched.Name)) {
    Write-Host '[INFO] 检测到目标面板已连接到实例 cf-probe，正在原地更新配置（其余面板不受影响）'
  } else {
    Write-Host "[INFO] 检测到目标面板已连接到实例 cf-probe-$($matched.Name)，正在原地更新配置（其余面板不受影响）"
    $PassArgs.Add("-instance=$($matched.Name)")
  }
  $rc = Invoke-UpstreamInstaller -ForwardArgs $PassArgs.ToArray() -Proxy $GhProxy
  exit $rc
}

# 分支 C：目标面板不在已有列表中，且本机已连 K >= 1 个其他面板
$suggestedName = Get-SuggestedUniqueInstanceName -Instances $existing -TargetUrl $TargetUrl
$coexistName = ''

Write-Host ''
Write-Host "[INFO] 检测到本机已连接 $($existing.Count) 个其他面板实例："
Write-InstanceList -Instances $existing
Write-Host ("本次目标面板 URL: {0}" -f $(if ([string]::IsNullOrWhiteSpace($TargetUrl)) { '(未指定)' } else { $TargetUrl }))

if ($OnConflict -eq 'overwrite') {
  Write-Host '[INFO] 按 --on-conflict=overwrite 覆盖默认实例 (cf-probe)，其余已共存实例保持不变'
} elseif ($OnConflict -eq 'coexist') {
  $coexistName = $suggestedName
  Write-Host "[INFO] 按 --on-conflict=coexist 并行新增独立实例 cf-probe-$coexistName"
} elseif ($OnConflict -eq 'abort') {
  Write-Host '[INFO] 检测到已有其他面板连接，按 --on-conflict=abort 已取消安装'
  exit 0
} elseif (Test-InteractiveConsole) {
  Write-Host ''
  Write-Host '请选择安装方式：'
  Write-Host '  [1] 覆盖默认实例 (cf-probe)（默认）—— 替换默认面板，其余已共存实例保持不变'
  Write-Host "  [2] 并行新增一个面板连接（多面板共存）—— 保留全部现有 $($existing.Count) 个面板，以独立实例 cf-probe-$suggestedName 并行上报"
  Write-Host '  [0] 取消安装'

  while ($true) {
    $choice = (Read-Host '请输入选项 [1/2/0]（直接回车默认 1）').Trim()
    if ([string]::IsNullOrEmpty($choice) -or $choice -eq '1') {
      Write-Host '[INFO] 已选择 [1] 覆盖默认实例 (cf-probe)'
      break
    } elseif ($choice -eq '0') {
      Write-Host '[INFO] 已取消安装，现有面板未受影响'
      exit 0
    } elseif ($choice -eq '2') {
      while ($true) {
        $custom = (Read-Host "请输入新实例短名（直接回车使用 $suggestedName，仅限小写字母/数字/_/-，最长 32 位）").Trim()
        if ([string]::IsNullOrEmpty($custom)) {
          $coexistName = $suggestedName
          break
        }
        if (-not (Test-ValidInstanceName $custom)) {
          Write-Host '[WARN] 实例名不合法：必须以小写字母或数字开头，仅允许小写字母、数字、_、-，且不超过 32 位，请重试。'
          continue
        }
        if (Test-InstanceExists -Instances $existing -Candidate $custom) {
          Write-Host "[WARN] 实例 cf-probe-$custom 已存在，请换一个名称。"
          continue
        }
        $coexistName = $custom
        break
      }
      Write-Host "[INFO] 已选择 [2] 多面板共存，将创建独立实例 cf-probe-$coexistName"
      break
    } else {
      Write-Host "[WARN] 无效选项 `"$choice`"，请输入 1、2 或 0。"
    }
  }
} else {
  Write-Host '[WARN] 当前无交互终端，将执行默认操作 [1] 覆盖默认实例 (cf-probe)。如需无交互多面板共存，请追加 --on-conflict=coexist 或 -instance=<名称>。'
}

if (-not [string]::IsNullOrEmpty($coexistName)) {
  $PassArgs.Add("-instance=$coexistName")
}

$exitCode = Invoke-UpstreamInstaller -ForwardArgs $PassArgs.ToArray() -Proxy $GhProxy
if ($exitCode -ne 0) {
  exit $exitCode
}

if (-not [string]::IsNullOrEmpty($coexistName)) {
  $after = Get-ExistingInstances
  if (-not (Test-InstanceExists -Instances $after -Candidate $coexistName)) {
    $after.Add([PSCustomObject]@{
      Name    = $coexistName
      Label   = "cf-probe-$coexistName"
      RawUrl  = $TargetUrl
      NormUrl = $targetNorm
    })
  }

  Write-Host ''
  Write-Host '=================================================================='
  Write-Host "[OK] 多面板共存实例 cf-probe-$coexistName 安装完成！"
  Write-Host "当前本机全部已连接面板（共 $($after.Count) 个实例）："
  Write-InstanceList -Instances $after
  if ($after.Count -ge 3) {
    Write-Host "[提示] 当前本机共运行 $($after.Count) 个探针实例（约 ~12 MB 内存/实例），各自独立上报互不干扰。"
  }

  $upstreamPs1 = Get-UpstreamUrl -Proxy $GhProxy -FileName 'install.ps1'
  $proxyFlag = if (-not [string]::IsNullOrWhiteSpace($GhProxy)) { " --install-ghproxy=$(Quote-PsSingle $GhProxy)" } else { '' }
  $quotedUrl = Quote-PsSingle $upstreamPs1

  Write-Host ''
  Write-Host '卸载参考命令：'
  Write-Host "  仅卸载本实例: `$script = `"`$env:TEMP\install-cf-probe.ps1`"; Invoke-WebRequest -Uri $quotedUrl -OutFile `$script -UseBasicParsing; PowerShell -ExecutionPolicy Bypass -File `$script uninstall -instance=$coexistName$proxyFlag"
  Write-Host "  卸载全部实例: `$script = `"`$env:TEMP\install-cf-probe.ps1`"; Invoke-WebRequest -Uri $quotedUrl -OutFile `$script -UseBasicParsing; PowerShell -ExecutionPolicy Bypass -File `$script uninstall --all$proxyFlag"
  Write-Host '=================================================================='
}

exit 0
