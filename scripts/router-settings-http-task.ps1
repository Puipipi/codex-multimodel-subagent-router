[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('Install', 'Start', 'Status', 'Remove')]
  [string]$Action = 'Status',

  [string]$PackageRoot = (Split-Path -Parent $PSScriptRoot),

  # Install creates a logon trigger only when this switch is explicitly supplied.
  [switch]$AtLogOn
)

$ErrorActionPreference = 'Stop'
$taskPrefix = 'CodexRouterSettingsHttp-'
$ownerPrefix = 'codex-router-settings-http-task:v1:'
$restartCount = 3
$restartMinutes = 1

function Get-CanonicalPath([string]$Path) {
  return [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path).TrimEnd('\')
}

function Get-Request {
  $root = Get-CanonicalPath $PackageRoot
  $manifestPath = Join-Path $root '.codex-plugin\plugin.json'
  $configPath = Join-Path $root '.mcp.json'
  $serverPath = Join-Path $root 'scripts\router-settings-http.mjs'
  foreach ($required in @($manifestPath, $configPath, $serverPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "HTTP package preflight failed: expected adjacent package file is missing." }
  }

  try { $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { throw 'HTTP package preflight failed: adjacent plugin manifest is not valid JSON.' }
  if ($manifest.name -cne 'codex-multimodel-subagent-router' -or [string]::IsNullOrWhiteSpace([string]$manifest.version)) {
    throw 'HTTP package preflight failed: adjacent plugin manifest identity is invalid.'
  }
  $port = $null
  if ($Action -in @('Install', 'Start')) {
    try { $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw 'HTTP package preflight failed: adjacent .mcp.json is not valid JSON.' }
    $servers = $config.mcpServers
    $server = $servers.'codex-multimodel-subagent-router'
    $serverNames = @($servers.PSObject.Properties | ForEach-Object { $_.Name })
    $urlMatch = [regex]::Match([string]$server.url, '^http://127\.0\.0\.1:([1-9][0-9]{0,4})/mcp$')
    if ($serverNames.Count -ne 1 -or $serverNames[0] -cne 'codex-multimodel-subagent-router' -or
        $server.type -cne 'http' -or -not $urlMatch.Success -or
        [int]$urlMatch.Groups[1].Value -gt 65535 -or [int]$urlMatch.Groups[1].Value -eq 80 -or
        @($server.http_headers.PSObject.Properties | ForEach-Object { $_.Name }).Count -ne 1 -or
        $null -eq $server.http_headers.Authorization -or
        [string]$server.http_headers.Authorization -cnotmatch '^Bearer [0-9a-f]{64}$') {
      throw 'HTTP package preflight failed: adjacent .mcp.json is not a valid single-entry router HTTP configuration.'
    }
    $port = [int]$urlMatch.Groups[1].Value
  }

  $nodeCommand = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $node = [IO.Path]::GetFullPath($nodeCommand.Source)
  if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw 'HTTP package preflight failed: resolved Node executable is missing.' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $identityInput = $sid.ToLowerInvariant() + "`n" + $root.ToLowerInvariant()
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identityInput)))).Replace('-', '').Substring(0, 24).ToLowerInvariant() }
  finally { $sha.Dispose() }
  return [pscustomobject]@{
    Root = $root; Sid = $sid; Node = $node; Script = [IO.Path]::GetFullPath($serverPath)
    ConfigPath = $configPath; Version = [string]$manifest.version; Port = $port
    Name = $taskPrefix + $hash; Marker = $ownerPrefix + $hash
    Arguments = '"' + [IO.Path]::GetFullPath($serverPath) + '"'
    AtLogOn = if ($Action -eq 'Install') { [bool]$AtLogOn } else { $null }
  }
}

function Get-TaskRecord($request) {
  $task = Get-ScheduledTask -TaskName $request.Name -TaskPath '\' -ErrorAction SilentlyContinue
  if (-not $task) { return [pscustomobject]@{ Exists = $false; Owned = $false; Enabled = $false; State = 'Missing' } }
  $taskSid = $null
  try { $taskSid = (New-Object Security.Principal.SecurityIdentifier([string]$task.Principal.UserId)).Value }
  catch { try { $taskSid = (New-Object Security.Principal.NTAccount([string]$task.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { } }
  $actionMatches = @($task.Actions).Count -eq 1 -and
    $task.Actions[0].Execute -ceq $request.Node -and
    $task.Actions[0].Arguments -ceq $request.Arguments -and
    $task.Actions[0].WorkingDirectory -ceq $request.Root
  $owned = $task.Description -ceq $request.Marker -and $taskSid -ceq $request.Sid -and $actionMatches
  $taskXml = Export-ScheduledTask -TaskName $request.Name -TaskPath '\'
  $taskXmlDoc = [xml]$taskXml
  $xmlValue = {
    param($name)
    $node = $taskXmlDoc.SelectSingleNode(('//*[local-name()="' + $name + '"]'))
    if ($null -eq $node) { return $null }
    return [string]$node.InnerText
  }
  $restart = -1; $interval = -1
  $restartPolicy = $taskXmlDoc.SelectSingleNode('//*[local-name()="RestartOnFailure"]')
  try { $restart = [int]$restartPolicy.SelectSingleNode('./*[local-name()="Count"]').InnerText } catch { }
  try { $interval = [int][Xml.XmlConvert]::ToTimeSpan([string]$restartPolicy.SelectSingleNode('./*[local-name()="Interval"]').InnerText).TotalSeconds } catch { }
  $timeTriggers = $taskXmlDoc.SelectNodes('//*[local-name()="TimeTrigger"]')
  $logonTriggers = $taskXmlDoc.SelectNodes('//*[local-name()="LogonTrigger"]')
  $allTriggers = $taskXmlDoc.SelectNodes('//*[local-name()="Triggers"]/*')
  $repetition = if ($timeTriggers.Count -eq 1) { $timeTriggers[0].SelectSingleNode('.//*[local-name()="Repetition"]') } else { $null }
  $repetitionInterval = if ($repetition) { $repetition.SelectSingleNode('./*[local-name()="Interval"]') } else { $null }
  $repetitionDuration = if ($repetition) { $repetition.SelectSingleNode('./*[local-name()="Duration"]') } else { $null }
  $recoveryTrigger = $null -ne $repetitionInterval -and $repetitionInterval.InnerText -ceq 'PT1M' -and $null -eq $repetitionDuration
  $triggerPolicyMatches = if ($null -eq $request.AtLogOn) { $logonTriggers.Count -le 1 }
    elseif ($request.AtLogOn) { $logonTriggers.Count -eq 1 }
    else { $logonTriggers.Count -eq 0 }
  $triggerPolicyMatches = $triggerPolicyMatches -and $recoveryTrigger -and $timeTriggers.Count -eq 1 -and $allTriggers.Count -eq (1 + $logonTriggers.Count)
  $settingsMatch = (& $xmlValue 'MultipleInstancesPolicy') -ceq 'IgnoreNew' -and
    (& $xmlValue 'ExecutionTimeLimit') -ceq 'PT0S' -and
    $restart -eq $restartCount -and $interval -eq ($restartMinutes * 60) -and [bool]$task.Settings.AllowDemandStart -and $triggerPolicyMatches
  $principalLogon = [string]$task.Principal.LogonType
  $principalRunLevel = [string]$task.Principal.RunLevel
  $principalMatch = $taskSid -ceq $request.Sid -and $principalLogon -in @('3', 'Interactive') -and $principalRunLevel -in @('0', 'Limited')
  $info = Get-ScheduledTaskInfo -InputObject $task
  return [pscustomobject]@{
    Exists = $true; Owned = $owned; SpecMatches = ($owned -and $settingsMatch -and $principalMatch)
    Enabled = [bool]$task.Settings.Enabled; State = [string]$task.State; AtLogOn = ($logonTriggers.Count -eq 1)
    RestartCount = $restart; RestartIntervalSeconds = $interval; LastTaskResult = [long]$info.LastTaskResult
  }
}

function Assert-Owned($request, $record, [switch]$RequireSpec) {
  if (-not $record.Exists) { throw 'The package-scoped HTTP task is not registered.' }
  if (-not $record.Owned) { throw 'Task identity conflict: the matching name is not owned by this user and canonical package action.' }
  if ($RequireSpec -and -not $record.SpecMatches) { throw 'Owned task specification differs; refusing to stop, remove, or replace it.' }
}

function Test-ListenerOwned($request) {
  $connections = @(Get-NetTCPConnection -State Listen -LocalPort $request.Port -ErrorAction SilentlyContinue)
  if ($connections.Count -eq 0) { return $false }
  foreach ($connection in $connections) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.OwningProcess)" -ErrorAction SilentlyContinue
    if (-not $process -or $process.ExecutablePath -ine $request.Node -or
        [string]::IsNullOrEmpty([string]$process.CommandLine) -or
        $process.CommandLine.IndexOf($request.Script, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      throw 'A listener already owns the configured port but is not the package task process; refusing to accept its readiness.'
    }
  }
  return $true
}

$request = Get-Request
$record = Get-TaskRecord $request
switch ($Action) {
  'Status' {
    $status = if (-not $record.Exists) { 'missing' } elseif (-not $record.Owned) { 'conflict' } else { 'owned' }
    [pscustomobject]@{ status = $status; taskName = $request.Name; packageRoot = $request.Root; version = $request.Version; state = $record.State; enabled = $record.Enabled; atLogOn = $record.AtLogOn; specMatches = [bool]$record.SpecMatches; restartCount = $record.RestartCount; restartIntervalSeconds = $record.RestartIntervalSeconds } | ConvertTo-Json -Compress
  }
  'Install' {
    if ($record.Exists) {
      Assert-Owned $request $record
      if ($record.SpecMatches) {
        [pscustomobject]@{ installed = $true; unchanged = $true; taskName = $request.Name; atLogOn = $record.AtLogOn; packageRoot = $request.Root } | ConvertTo-Json -Compress
        break
      }
      throw 'Owned task has a different specification; remove it explicitly before reinstalling with new options.'
    }
    $taskAction = New-ScheduledTaskAction -Execute $request.Node -Argument $request.Arguments -WorkingDirectory $request.Root
    $principal = New-ScheduledTaskPrincipal -UserId $request.Sid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount $restartCount -RestartInterval (New-TimeSpan -Minutes $restartMinutes) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $settings.AllowDemandStart = $true
    $triggers = @((New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1)))
    if ($AtLogOn) { $triggers += New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name) }
    $register = @{ TaskName = $request.Name; TaskPath = '\'; Description = $request.Marker; Action = $taskAction; Principal = $principal; Settings = $settings; Trigger = $triggers; ErrorAction = 'Stop' }
    Register-ScheduledTask @register | Out-Null
    $verified = Get-TaskRecord $request
    Assert-Owned $request $verified -RequireSpec
    [pscustomobject]@{ installed = $true; taskName = $request.Name; atLogOn = [bool]$AtLogOn; packageRoot = $request.Root } | ConvertTo-Json -Compress
  }
  'Start' {
    Assert-Owned $request $record -RequireSpec
    if (-not $record.Enabled) { throw 'The owned HTTP task is disabled.' }
    $listenerExists = Test-ListenerOwned $request
    if ($listenerExists -and $record.State -ne 'Running') {
      throw 'The configured port is served by a matching process, but the owned task is not running; refusing unmanaged readiness.'
    }
    if (-not $listenerExists) { Start-ScheduledTask -TaskName $request.Name -TaskPath '\' }
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Milliseconds 500
      $current = Get-TaskRecord $request
      Assert-Owned $request $current -RequireSpec
      if ($current.State -eq 'Running' -and (Test-ListenerOwned $request)) {
        $checkOutput = & $request.Node $request.Script --check 2>$null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
      }
    }
    if (-not $ready) { throw 'Owned HTTP task did not pass its authenticated package readiness check within 15 seconds.' }
    [pscustomobject]@{ ready = $true; taskName = $request.Name; version = $request.Version; port = $request.Port; readiness = 'authenticated --check and package process ownership' } | ConvertTo-Json -Compress
  }
  'Remove' {
    if (-not $record.Exists) { [pscustomobject]@{ removed = $false; taskName = $request.Name } | ConvertTo-Json -Compress; break }
    Assert-Owned $request $record
    Disable-ScheduledTask -TaskName $request.Name -TaskPath '\' | Out-Null
    if ($record.State -eq 'Running') {
      Stop-ScheduledTask -TaskName $request.Name -TaskPath '\'
      Start-Sleep -Milliseconds 300
      $record = Get-TaskRecord $request
      Assert-Owned $request $record
    }
    Unregister-ScheduledTask -TaskName $request.Name -TaskPath '\' -Confirm:$false
    [pscustomobject]@{ removed = $true; taskName = $request.Name; filesRemoved = $false } | ConvertTo-Json -Compress
  }
}
