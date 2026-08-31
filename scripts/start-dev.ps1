$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$npmPath = (Get-Command npm.cmd -ErrorAction Stop).Source
$bridgeProcess = $null
$adbBridgeProcess = $null

function Wait-JsonEndpoint {
  param(
    [string]$Uri,
    [scriptblock]$Validate,
    [System.Diagnostics.Process]$Process,
    [string]$Label,
    [int]$Attempts = 30
  )
  for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    if ($null -ne $Process -and $Process.HasExited) {
      throw "$Label stopped during startup (exit code $($Process.ExitCode))"
    }
    try {
      $payload = Invoke-RestMethod -Uri $Uri -Method Get -TimeoutSec 2
      if (& $Validate $payload) {
        Write-Host "[Blue Viral] $Label ready."
        return
      }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  throw "$Label did not become ready at $Uri"
}

function Wait-LocalBridge {
  param([System.Diagnostics.Process]$Process, [int]$Attempts = 30)
  for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    if ($null -ne $Process -and $Process.HasExited) {
      throw "Local Bridge stopped during startup (exit code $($Process.ExitCode))"
    }
    for ($port = 22222; $port -le 22322; $port++) {
      try {
        $payload = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -Method Get -TimeoutSec 1
        if ($payload.service -eq "blue-viral" -and $payload.status -eq "ok") {
          Write-Host "[Blue Viral] Local Bridge ready on port $port."
          return
        }
      } catch { }
    }
    Start-Sleep -Milliseconds 500
  }
  throw "Local Bridge did not become ready on ports 22222-22322"
}

if (-not $env:FLOWBLUE_AUTH_MODE) {
  $env:FLOWBLUE_AUTH_MODE = "remote"
}
if (-not $env:FLOWBLUE_LICENSE_SERVER_URL) {
  $env:FLOWBLUE_LICENSE_SERVER_URL = "http://103.91.190.195:3100"
}

try {
  Write-Host "[Blue Viral] Starting Local Bridge..."
  $bridgeProcess = Start-Process `
    -FilePath $nodePath `
    -ArgumentList "bridge/server.mjs" `
    -WorkingDirectory $projectRoot `
    -WindowStyle Hidden `
    -PassThru

  $reuseAdbBridge = $false
  try {
    $existingAdbHealth = Invoke-RestMethod -Uri "http://127.0.0.1:23480/health" -Method Get -TimeoutSec 2
    $reuseAdbBridge = $existingAdbHealth.ok -eq $true -and [int]$existingAdbHealth.port -eq 23480
  } catch { }
  if ($reuseAdbBridge) {
    Write-Host "[Blue Viral] ADB Bridge is already healthy on port 23480 - reusing it."
  } else {
    Write-Host "[Blue Viral] Starting ADB Bridge..."
    $adbBridgeProcess = Start-Process `
      -FilePath $nodePath `
      -ArgumentList "bridge/adb-bridge.mjs" `
      -WorkingDirectory $projectRoot `
      -WindowStyle Hidden `
      -PassThru
  }

  # Do not expose the web UI until its local dependencies are answering.
  # This makes start-blue-viral.bat fail clearly in the terminal instead of
  # opening a page whose background poll immediately crashes or stays offline.
  Wait-JsonEndpoint `
    -Uri "http://127.0.0.1:23480/health" `
    -Process $adbBridgeProcess `
    -Label "ADB Bridge" `
    -Validate { param($payload) $payload.ok -eq $true -and [int]$payload.port -eq 23480 }

  Wait-LocalBridge -Process $bridgeProcess

  Write-Host "[Blue Viral] Starting web app..."
  & $npmPath run dev
  exit $LASTEXITCODE
}
finally {
  if ($null -ne $bridgeProcess -and -not $bridgeProcess.HasExited) {
    Stop-Process -Id $bridgeProcess.Id -ErrorAction SilentlyContinue
  }
  if ($null -ne $adbBridgeProcess -and -not $adbBridgeProcess.HasExited) {
    Stop-Process -Id $adbBridgeProcess.Id -ErrorAction SilentlyContinue
  }
}
