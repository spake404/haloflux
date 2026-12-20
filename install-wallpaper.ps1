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
$vbsLauncher = Join-Path $targetDir 'start-telemetry.vbs'
$wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcherArgs = '//B //Nologo "{0}"' -f $vbsLauncher

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$taskName = 'HALOFLUX_MagpieTelemetry'
$taskRegistered = $false
if (Get-Command Stop-ScheduledTask -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
$existing = Get-CimInstance Win32_Process -Filter "Name='wscript.exe' OR Name='node.exe' OR Name='wheel-bridge.exe'" |
  Where-Object {
    $_.Name -eq 'wheel-bridge.exe' -or
    ($_.Name -eq 'wscript.exe' -and $_.CommandLine -like '*start-telemetry.vbs*') -or
    ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*magpie-telemetry.mjs*')
  }
foreach ($proc in $existing) {
  Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}

Copy-Item -Path (Join-Path $srcDir '*') -Destination $targetDir -Recurse -Force
Copy-Item -LiteralPath (Join-Path $repoRoot 'LICENSE') -Destination $targetDir -Force
Write-Output "Installed wallpaper files to: $targetDir"

$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$bridgeExe = Join-Path $targetDir 'wheel-bridge.exe'
$bridgeSource = Join-Path $targetDir 'wheel-bridge.cs'
if (Test-Path -LiteralPath $compiler) {
  & $compiler /nologo /optimize+ /target:winexe "/out:$bridgeExe" $bridgeSource
  if ($LASTEXITCODE -ne 0) { throw "Wheel bridge compilation failed ($LASTEXITCODE)." }
} else {
  Write-Warning 'Windows .NET Framework compiler unavailable. Skipping desktop wheel bridge build.'
}

try {
  $action = New-ScheduledTaskAction -Execute $wscriptPath -Argument $launcherArgs -WorkingDirectory $targetDir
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
  $taskRegistered = $true
  Write-Output "Registered scheduled task: $taskName -> $wscriptPath //B //Nologo `"$vbsLauncher`" (logon +10s, hidden)"
} catch {
  $runValue = "wscript.exe $launcherArgs"
  Set-ItemProperty -Path $runKey -Name $taskName -Value $runValue
  Write-Output "Scheduled task unavailable ($($_.Exception.Message)); fell back to HKCU Run -> $runValue"
}

if ($taskRegistered) {
  Start-ScheduledTask -TaskName $taskName
} else {
  $nodePath = (Get-Command node -ErrorAction Stop).Source
  Start-Process -FilePath $nodePath -ArgumentList @("`"$telemetryScript`"") -WorkingDirectory $targetDir -WindowStyle Hidden
}

$timer = [System.Diagnostics.Stopwatch]::StartNew()
do {
  Start-Sleep -Milliseconds 500
  try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:17425/api/magpie/stats' -TimeoutSec 1
    $collector = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.CommandLine -like '*magpie-telemetry.mjs*' } | Select-Object -First 1
    if ($collector -and $health.today) { break }
  } catch {
    $lastFailure = $_.Exception.Message
  }
} while ($timer.Elapsed.TotalSeconds -lt 6)
if (-not ($collector -and $health.today)) {
  throw "Telemetry did not become ready on port 17425. $lastFailure"
}
Write-Output "Telemetry online: node.exe PID=$($collector.ProcessId), requestsToday=$($health.today.requests), tokensToday=$($health.today.total), models=$($health.models.Count)"

$weExe = Join-Path $weRoot 'wallpaper64.exe'
$projFile = Join-Path $targetDir 'project.json'
if (Test-Path $weExe) {
  & $weExe -control openWallpaper -file $projFile
  Write-Output "Applied wallpaper in Wallpaper Engine: $projFile"
}
