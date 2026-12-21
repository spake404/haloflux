$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$srcDir = Join-Path $repoRoot 'wallpaper'

function Find-WallpaperEngineRoot {
  $reg = Get-ItemProperty -Path 'HKCU:\Software\WallpaperEngine' -ErrorAction SilentlyContinue
  if ($reg -and $reg.installPath -and (Test-Path $reg.installPath)) {
    return Split-Path -Parent $reg.installPath
  }
  $candidates = @(
    'E:\SteamLibrary\steamapps\common\wallpaper_engine',
    'D:\SteamLibrary\steamapps\common\wallpaper_engine',
    'D:\Steam\steamapps\common\wallpaper_engine',
    'C:\Program Files (x86)\Steam\steamapps\common\wallpaper_engine'
  )
  foreach ($candidate in $candidates) {
    if (Test-Path (Join-Path $candidate 'wallpaper64.exe')) {
      return $candidate
    }
  }
  throw 'Could not locate Wallpaper Engine installation directory.'
}

$weRoot = Find-WallpaperEngineRoot
$myProjects = Join-Path $weRoot 'projects\myprojects'
$targetDir = Join-Path $myProjects 'HALOFLUX'
if (-not (Test-Path $myProjects)) {
  New-Item -ItemType Directory -Path $myProjects -Force | Out-Null
}
if (-not (Test-Path $targetDir)) {
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

$telemetryScript = Join-Path $targetDir 'magpie-telemetry.mjs'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$taskName = 'HALOFLUX_MagpieTelemetry'
if (Get-Command Stop-ScheduledTask -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
$existing = Get-CimInstance Win32_Process -Filter "Name='wscript.exe' OR Name='node.exe' OR Name='wheel-bridge.exe' OR Name='haloflux-daemon.exe'" |
  Where-Object {
    $_.Name -in @('wheel-bridge.exe', 'haloflux-daemon.exe') -or
    ($_.Name -eq 'wscript.exe' -and $_.CommandLine -like '*start-telemetry.vbs*') -or
    ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*magpie-telemetry.mjs*')
  }
foreach ($proc in $existing) {
  Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  Wait-Process -Id $proc.ProcessId -Timeout 5 -ErrorAction SilentlyContinue
}

Copy-Item -Path (Join-Path $srcDir '*') -Destination $targetDir -Recurse -Force
Copy-Item -LiteralPath (Join-Path $repoRoot 'LICENSE') -Destination $targetDir -Force
Write-Output "Installed wallpaper files to: $targetDir"

$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
foreach ($legacy in 'wheel-bridge.exe', 'wheel-bridge.cs', 'start-telemetry.vbs', 'halo-gl-lines.js') {
  $oldPath = Join-Path $targetDir $legacy
  if (Test-Path -LiteralPath $oldPath) { Remove-Item -LiteralPath $oldPath -Force }
}
$daemonExe = Join-Path $targetDir 'haloflux-daemon.exe'
$daemonSource = Join-Path $targetDir 'haloflux-daemon.cs'
$native = Test-Path -LiteralPath $compiler
if ($native) {
  & $compiler /nologo /optimize+ /target:winexe /r:System.Web.Extensions.dll "/out:$daemonExe" $daemonSource
  if ($LASTEXITCODE -ne 0) { throw "Daemon compilation failed ($LASTEXITCODE)." }
  $executable = $daemonExe
  $runValue = '"{0}"' -f $daemonExe
} else {
  Write-Warning 'Windows .NET Framework compiler unavailable. Using Node telemetry without desktop wheel input.'
  $executable = (Get-Command node.exe -ErrorAction Stop).Source
  $nodeArgs = '"{0}"' -f $telemetryScript
  $runValue = '"{0}" {1}' -f $executable, $nodeArgs
}

try {
  if ($native) {
    $action = New-ScheduledTaskAction -Execute $daemonExe -WorkingDirectory $targetDir
  } else {
    $action = New-ScheduledTaskAction -Execute $executable -Argument $nodeArgs -WorkingDirectory $targetDir
  }
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $trigger.Delay = 'PT10S'
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'HALOFLUX local Magpie telemetry collector' -Force | Out-Null
  Remove-ItemProperty -Path $runKey -Name $taskName -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName $taskName
  Write-Output "Started scheduled task: $taskName -> $runValue (logon +10s)"
} catch {
  Write-Warning "Scheduled task unavailable ($($_.Exception.Message)). Starting directly."
  Set-ItemProperty -Path $runKey -Name $taskName -Value $runValue -ErrorAction Continue
  if ($native) {
    Start-Process -FilePath $daemonExe -WorkingDirectory $targetDir -WindowStyle Hidden
  } else {
    Start-Process -FilePath $executable -ArgumentList $nodeArgs -WorkingDirectory $targetDir -WindowStyle Hidden
  }
}

$processName = Split-Path -Leaf $executable
$collector = $null
$timer = [System.Diagnostics.Stopwatch]::StartNew()
do {
  Start-Sleep -Milliseconds 500
  try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:17425/api/magpie/stats' -TimeoutSec 1
    $running = @(Get-CimInstance Win32_Process -Filter "Name='$processName'" |
      Where-Object { $_.ExecutablePath -eq $executable -and ($native -or $_.CommandLine.Contains($telemetryScript)) })
    if ($running.Count -eq 1 -and $health.ok -and $health.today) {
      $collector = $running[0]
      break
    }
    $lastFailure = "Found $($running.Count) matching processes."
  } catch {
    $lastFailure = $_.Exception.Message
  }
} while ($timer.Elapsed.TotalSeconds -lt 6)
if (-not ($collector -and $health.today)) {
  throw "Telemetry did not become ready on port 17425. $lastFailure"
}
Write-Output "Telemetry online: $processName PID=$($collector.ProcessId), requestsToday=$($health.today.requests), tokensToday=$($health.today.total), models=$($health.models.Count)"

$weExe = Join-Path $weRoot 'wallpaper64.exe'
$projFile = Join-Path $targetDir 'project.json'
if (Test-Path $weExe) {
  & $weExe -control openWallpaper -file $projFile
  Write-Output "Applied wallpaper in Wallpaper Engine: $projFile"
}
