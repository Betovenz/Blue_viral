$ErrorActionPreference = "Stop"

# Login goes through the remote License Server (bridge/auth-store.mjs ->
# license-server-client.mjs). Its client defaults to 127.0.0.1:3100, which is only correct if
# that server runs on this same PC — it doesn't, so point it at the real host. Set either of
# these in the environment before launching to override (e.g. FLOWBLUE_AUTH_MODE=local falls
# back to the built-in offline account for a machine with no server access).
if (-not $env:FLOWBLUE_AUTH_MODE) {
  $env:FLOWBLUE_AUTH_MODE = "remote"
}
if (-not $env:FLOWBLUE_LICENSE_SERVER_URL) {
  $env:FLOWBLUE_LICENSE_SERVER_URL = "http://103.91.190.195:3100"
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$npmPath = (Get-Command npm.cmd -ErrorAction Stop).Source
# Matches vite.config.ts's own PORT fallback, so setting $env:PORT before
# running this script (or electron.bat) moves the whole app - dev server,
# preview server, and this launcher - to the same port together.
$appPort = if ($env:PORT) { [int]$env:PORT } else { 3000 }
$appUrl = "http://localhost:$appPort"

$chromeCandidates = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)
$chromePath = $chromeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chromePath) {
  Write-Host "[Blue Viral] Google Chrome was not found in any of the usual install locations."
  Read-Host "Press Enter to exit"
  exit 1
}

function Get-PortOwnerCommandLine {
  param([int]$Port)
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if (-not $conn) { return $null }
  $ownerPid = $conn[0].OwningProcess
  $wmi = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
  return $wmi.CommandLine
}

# A previous run that didn't shut down cleanly (window force-closed, PC slept, etc.) can
# leave a stale node.exe still holding bridge/server.mjs's or bridge/adb-bridge.mjs's port,
# so the fresh one this script is about to start fails to bind and that half of the app
# silently doesn't work. Only ever kills a node.exe whose own command line names this exact
# script AND this exact project folder - never an unrelated Node process on the machine.
function Stop-StaleBlueViralNode {
  param([string]$ScriptRelativePath, [string]$Label)
  $matches = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$projectRoot*" -and $_.CommandLine -like "*$ScriptRelativePath*" }
  foreach ($proc in $matches) {
    Write-Host "[Blue Viral] Found a leftover $Label process (PID $($proc.ProcessId)) still running - closing it first."
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($matches) { Start-Sleep -Milliseconds 500 }
}

# Port 3000 might already be occupied by a completely different program on this
# machine (not something we started). Detect that up front instead of silently
# opening whatever answers on that port.
$existingCommandLine = Get-PortOwnerCommandLine -Port $appPort
$portOwnedByUs = $false
if ($existingCommandLine) {
  if ($existingCommandLine -like "*$projectRoot*") {
    Write-Host "[Blue Viral] Blue Viral's web app is already running on port $appPort - reusing it."
    $portOwnedByUs = $true
  } else {
    Write-Host "[Blue Viral] Port $appPort is already in use by a different program on this PC:"
    Write-Host "  $existingCommandLine"
    Write-Host "[Blue Viral] Close that program first, then run electron.bat again."
    Read-Host "Press Enter to exit"
    exit 1
  }
}

$bridgeProcess = $null
$adbBridgeProcess = $null
$devProcess = $null
$startedDevServer = $false
$chromeUserDataDir = Join-Path $env:LOCALAPPDATA "BlueViralAppWindow"

try {
  Stop-StaleBlueViralNode -ScriptRelativePath "bridge/server.mjs" -Label "Local Bridge"
  Write-Host "[Blue Viral] Starting Local Bridge..."
  $bridgeProcess = Start-Process `
    -FilePath $nodePath `
    -ArgumentList "bridge/server.mjs" `
    -WorkingDirectory $projectRoot `
    -WindowStyle Hidden `
    -PassThru

  Stop-StaleBlueViralNode -ScriptRelativePath "bridge/adb-bridge.mjs" -Label "ADB Bridge"
  Write-Host "[Blue Viral] Starting ADB Bridge..."
  $adbBridgeProcess = Start-Process `
    -FilePath $nodePath `
    -ArgumentList "bridge/adb-bridge.mjs" `
    -WorkingDirectory $projectRoot `
    -WindowStyle Hidden `
    -PassThru

  if (-not $portOwnedByUs) {
    Write-Host "[Blue Viral] Starting web app..."
    $devProcess = Start-Process `
      -FilePath $npmPath `
      -ArgumentList "run", "dev" `
      -WorkingDirectory $projectRoot `
      -WindowStyle Hidden `
      -PassThru
    $startedDevServer = $true
  }

  Write-Host "[Blue Viral] Waiting for the app to be ready..."
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    try {
      $response = Invoke-WebRequest -Uri $appUrl -UseBasicParsing -TimeoutSec 2
      if ($response.StatusCode -eq 200 -and $response.Content -like "*Blue Viral*") { $ready = $true; break }
    } catch { }
  }
  if (-not $ready) {
    Write-Host "[Blue Viral] The app did not respond as Blue Viral within 60s - opening the window anyway."
  }

  # A dedicated --user-data-dir forces Chrome to launch as a genuinely separate
  # process instead of just relaying to an already-running Chrome instance
  # (which would exit immediately and make WaitForExit below return right away).
  Write-Host "[Blue Viral] Opening Blue Viral in an app window..."
  $chromeProcess = Start-Process -FilePath $chromePath -ArgumentList `
    "--app=$appUrl", `
    "--window-size=1280,860", `
    "--window-position=40,20", `
    "--user-data-dir=`"$chromeUserDataDir`"" `
    -PassThru
  $chromeProcess.WaitForExit()
}
finally {
  Write-Host "[Blue Viral] Closing background services..."
  if ($startedDevServer -and $null -ne $devProcess -and -not $devProcess.HasExited) {
    & taskkill /F /T /PID $devProcess.Id 2>$null | Out-Null
  }
  if ($null -ne $bridgeProcess -and -not $bridgeProcess.HasExited) {
    & taskkill /F /T /PID $bridgeProcess.Id 2>$null | Out-Null
  }
  if ($null -ne $adbBridgeProcess -and -not $adbBridgeProcess.HasExited) {
    & taskkill /F /T /PID $adbBridgeProcess.Id 2>$null | Out-Null
  }
}
