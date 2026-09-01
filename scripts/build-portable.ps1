param(
  [switch]$FreshBuild,
  [switch]$SkipWebBuild,
  [switch]$SkipRuntimeInstall,
  [switch]$SkipExeBuild,
  [switch]$CreateZipDistribution
)

$ErrorActionPreference = "Stop"

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$buildRoot = Join-Path $projectRoot ".portable-build"
$stageRoot = Join-Path $buildRoot "stage"
$stageApp = Join-Path $stageRoot "app"
$runtimeCache = Join-Path $buildRoot "node-runtime"
$appiumHomeCache = Join-Path $runtimeCache "appium-home"
$runtimeArchive = Join-Path $buildRoot "blue-viral-runtime.zip"
$venvRoot = Join-Path $buildRoot "venv"
$defaultReleaseRoot = Join-Path $projectRoot "release"
$releaseRoot = $defaultReleaseRoot
$python311 = Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\python.exe"
$flowMediaRoot = "C:\Users\Blue\Documents\AutoGT Pro"
$flowReferenceRoot = "C:\Users\Blue\Documents\Aotutik\_eref\e_before_build_extracted"

function Assert-ChildPath {
  param([string]$Parent, [string]$Child)
  $parentFull = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
  $childFull = [IO.Path]::GetFullPath($Child)
  if (-not $childFull.StartsWith($parentFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Unsafe build path outside project: $childFull"
  }
}

function Copy-RequiredItem {
  param([string]$Source, [string]$Destination)
  if (-not (Test-Path -LiteralPath $Source)) {
    throw "Required portable dependency is missing: $Source"
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
}

Assert-ChildPath -Parent $projectRoot -Child $buildRoot
Assert-ChildPath -Parent $projectRoot -Child $releaseRoot

$defaultReleaseExe = Join-Path $defaultReleaseRoot "Blue Viral.exe"
if ($FreshBuild) {
  $buildStamp = Get-Date -Format "yyyyMMdd-HHmmss-fff"
  $releaseRoot = Join-Path $projectRoot "builds\Blue Viral Portable $buildStamp"
  Write-Host "[Blue Viral] Creating a new clean build: $releaseRoot"
} else {
  $runningDefaultRelease = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq $defaultReleaseExe }
  if ($runningDefaultRelease) {
    $releaseRoot = Join-Path $projectRoot "release-new"
    Write-Host "[Blue Viral] Current release is running; building safely to: $releaseRoot"
  }
}
$releaseExe = Join-Path $releaseRoot "Blue Viral.exe"
$runningSelectedRelease = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -eq $releaseExe }
if ($runningSelectedRelease) {
  throw "Close $releaseExe before rebuilding it. Running PID(s): $($runningSelectedRelease.ProcessId -join ', ')"
}

Assert-ChildPath -Parent $projectRoot -Child $releaseRoot

if (-not (Test-Path -LiteralPath $python311)) {
  throw "Python 3.11 is required only on the build PC: $python311"
}

if (-not $SkipWebBuild) {
  Push-Location $projectRoot
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "Blue Viral web build failed" }
  }
  finally {
    Pop-Location
  }
}

if (-not $SkipRuntimeInstall) {
  Assert-ChildPath -Parent $projectRoot -Child $runtimeCache
  if (Test-Path -LiteralPath $runtimeCache) {
    Remove-Item -LiteralPath $runtimeCache -Recurse -Force
  }
  New-Item -ItemType Directory -Path $runtimeCache -Force | Out-Null
  Copy-RequiredItem -Source (Join-Path $PSScriptRoot "portable-runtime-package.json") -Destination (Join-Path $runtimeCache "package.json")
  & npm.cmd install --prefix $runtimeCache --package-lock=false --no-audit --no-fund --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "Portable Node runtime installation failed" }
  $env:APPIUM_HOME = $appiumHomeCache
  $appiumCli = Join-Path $runtimeCache "node_modules\appium\index.js"
  & node.exe $appiumCli driver install --source=npm "appium-uiautomator2-driver@7.0.0"
  if ($LASTEXITCODE -ne 0) { throw "Portable UiAutomator2 driver installation failed" }
}
if (-not (Test-Path -LiteralPath (Join-Path $runtimeCache "node_modules\vite\bin\vite.js"))) {
  throw "Portable Node runtime cache is incomplete; run without -SkipRuntimeInstall"
}
if (-not (Test-Path -LiteralPath (Join-Path $runtimeCache "node_modules\webdriverio")) `
  -or -not (Test-Path -LiteralPath (Join-Path $runtimeCache "node_modules\appium\index.js")) `
  -or -not (Test-Path -LiteralPath (Join-Path $appiumHomeCache "node_modules\appium-uiautomator2-driver"))) {
  throw "Portable ADB/Appium runtime is incomplete; run without -SkipRuntimeInstall"
}

if (Test-Path -LiteralPath $stageRoot) {
  Remove-Item -LiteralPath $stageRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $stageApp -Force | Out-Null
New-Item -ItemType Directory -Path $releaseRoot -Force | Out-Null

$directories = @("dist", "public", "bridge", "lib", "drizzle", "Main Extension", "Support Extension", "build")
foreach ($directory in $directories) {
  Copy-RequiredItem -Source (Join-Path $projectRoot $directory) -Destination (Join-Path $stageApp $directory)
}
foreach ($extensionDirectory in @("Main Extension", "Support Extension")) {
  if (-not (Test-Path -LiteralPath (Join-Path $stageApp $extensionDirectory))) {
    throw "Portable Extension directory is missing after staging: $extensionDirectory"
  }
}
foreach ($retiredExtensionDirectory in @("extension", "tiktok-extension")) {
  if (Test-Path -LiteralPath (Join-Path $stageApp $retiredExtensionDirectory)) {
    throw "Portable contains a retired Extension directory name: $retiredExtensionDirectory"
  }
}

$files = @("vite.config.ts", "next.config.ts", "wrangler.jsonc", "tsconfig.json")
foreach ($file in $files) {
  Copy-RequiredItem -Source (Join-Path $projectRoot $file) -Destination (Join-Path $stageApp $file)
}
Copy-RequiredItem -Source (Join-Path $PSScriptRoot "portable-runtime-package.json") -Destination (Join-Path $stageApp "package.json")
Copy-RequiredItem -Source (Join-Path $runtimeCache "node_modules") -Destination (Join-Path $stageApp "node_modules")
Copy-RequiredItem -Source $appiumHomeCache -Destination (Join-Path $stageApp "appium-home")

$wranglerDeployTarget = Join-Path $stageApp ".wrangler\deploy"
New-Item -ItemType Directory -Path $wranglerDeployTarget -Force | Out-Null
Copy-RequiredItem `
  -Source (Join-Path $projectRoot ".wrangler\deploy\config.json") `
  -Destination (Join-Path $wranglerDeployTarget "config.json")

$mediaCoreTarget = Join-Path $stageApp "flow-media-runtime\lib\media-core"
New-Item -ItemType Directory -Path $mediaCoreTarget -Force | Out-Null
foreach ($file in @("flow_backend_bridge.py", "media-core.js", "media-core.wasm", "ffmpeg-worker.js")) {
  Copy-RequiredItem -Source (Join-Path $flowMediaRoot "lib\media-core\$file") -Destination (Join-Path $mediaCoreTarget $file)
}
Copy-RequiredItem -Source $flowReferenceRoot -Destination (Join-Path $stageApp "flow-media-runtime\reference")

$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
$runtimeDir = Join-Path $stageApp "runtime"
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
Copy-RequiredItem -Source $nodeExecutable -Destination (Join-Path $runtimeDir "node.exe")

# ADB and scrcpy are runtime functions, not build-PC assumptions. Bundle the complete tool
# folders and let portable_launcher.py prepend them to PATH before starting the ADB Bridge.
$adbExecutable = (Get-Command adb.exe -ErrorAction Stop).Source
$platformToolsSource = Split-Path -Parent $adbExecutable
$scrcpyExecutable = (Get-Command scrcpy.exe -ErrorAction Stop).Source
$scrcpySource = Split-Path -Parent $scrcpyExecutable
Copy-RequiredItem -Source $platformToolsSource -Destination (Join-Path $stageApp "platform-tools")
Copy-RequiredItem -Source $scrcpySource -Destination (Join-Path $stageApp "scrcpy")

if (-not (Test-Path -LiteralPath (Join-Path $stageApp "node_modules\vite\bin\vite.js"))) {
  throw "Portable Node runtime is incomplete"
}
foreach ($requiredAdbRuntime in @(
  "bridge\adb-bridge.mjs",
  "platform-tools\adb.exe",
  "platform-tools\AdbWinApi.dll",
  "platform-tools\AdbWinUsbApi.dll",
  "scrcpy\scrcpy.exe",
  "node_modules\webdriverio",
  "node_modules\appium\index.js",
  "appium-home\node_modules\appium-uiautomator2-driver"
)) {
  if (-not (Test-Path -LiteralPath (Join-Path $stageApp $requiredAdbRuntime))) {
    throw "Portable ADB runtime is missing: $requiredAdbRuntime"
  }
}

$stagedBridgeSource = Get-Content -LiteralPath (Join-Path $stageApp "bridge\server.mjs") -Raw
$launcherSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot "portable_launcher.py") -Raw
$portableReadme = Get-Content -LiteralPath (Join-Path $PSScriptRoot "PORTABLE_README_TH.txt") -Raw
if (-not $stagedBridgeSource.Contains('"Documents", "Blue Viral", "Generated Media"')) {
  throw "Build contract failed: Bridge media output is not Documents\Blue Viral\Generated Media"
}
if (-not $launcherSource.Contains('documents_media_root') -or -not $launcherSource.Contains('migrate_legacy_media')) {
  throw "Build contract failed: portable media migration is missing"
}
if (-not $portableReadme.Contains('%USERPROFILE%\Documents\Blue Viral\Generated Media')) {
  throw "Build contract failed: portable README media path is missing"
}
Write-Host "[Blue Viral] Media output contract: %USERPROFILE%\Documents\Blue Viral\Generated Media"

if ($SkipExeBuild) {
  Set-Content -LiteralPath (Join-Path $buildRoot "last-release-path.txt") -Value $stageApp -Encoding UTF8
  Write-Host "Portable staging completed: $stageApp"
  exit 0
}

if ($CreateZipDistribution) {
  if (Test-Path -LiteralPath $runtimeArchive) {
    Remove-Item -LiteralPath $runtimeArchive -Force
  }
  & $python311 (Join-Path $PSScriptRoot "create-portable-archive.py") $stageApp $runtimeArchive
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $runtimeArchive)) {
    throw "Could not create the portable runtime archive"
  }
}

if (-not (Test-Path -LiteralPath (Join-Path $venvRoot "Scripts\python.exe"))) {
  & $python311 -m venv $venvRoot
  if ($LASTEXITCODE -ne 0) { throw "Could not create the packaging environment" }
}
$buildPython = Join-Path $venvRoot "Scripts\python.exe"
& $buildPython -m pip install --disable-pip-version-check --quiet "pyinstaller==6.16.0" "httpx==0.28.1" "pillow==12.1.1" "pywebview==6.2.1" "pythonnet==3.1.0" "clr_loader==0.3.1"
if ($LASTEXITCODE -ne 0) { throw "Could not install the EXE build tools" }

$env:BLUE_VIRAL_PROJECT_ROOT = $projectRoot
& $buildPython -m PyInstaller `
  --noconfirm `
  --clean `
  --distpath $releaseRoot `
  --workpath (Join-Path $buildRoot "pyinstaller") `
  (Join-Path $PSScriptRoot "BlueViralPortable.spec")
if ($LASTEXITCODE -ne 0) { throw "Blue Viral EXE build failed" }

$exePath = Join-Path $releaseRoot "Blue Viral.exe"
if (-not (Test-Path -LiteralPath $exePath)) {
  throw "The EXE was not created: $exePath"
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "PORTABLE_README_TH.txt") -Destination (Join-Path $releaseRoot "README - Blue Viral Portable.txt") -Force

if ($CreateZipDistribution) {
  # Opt-in path for sharing a build with someone else: bundle the runtime as a zip that
  # extracts on first launch (adds a one-time extraction wait), plus a wrapping distribution
  # zip of the whole release folder.
  Copy-Item -LiteralPath $runtimeArchive -Destination (Join-Path $releaseRoot "blue-viral-runtime.zip") -Force
  $distributionZip = Join-Path $releaseRoot "Blue Viral Portable 0.1.0.zip"
  if (Test-Path -LiteralPath $distributionZip) {
    Remove-Item -LiteralPath $distributionZip -Force
  }
  & $python311 (Join-Path $PSScriptRoot "create-portable-distribution.py") $releaseRoot $distributionZip
  if ($LASTEXITCODE -ne 0) { throw "Could not create the portable distribution ZIP" }
} else {
  # Default path for local testing: ship the runtime already unpacked next to the EXE so
  # the launcher finds it immediately (portable_launcher.py's app_root() checks this exact
  # location) — no first-launch extraction wait, ever, even on a brand new build.
  $releaseApp = Join-Path $releaseRoot "app"
  if (Test-Path -LiteralPath $releaseApp) {
    Remove-Item -LiteralPath $releaseApp -Recurse -Force
  }
  Copy-Item -LiteralPath $stageApp -Destination $releaseApp -Recurse -Force
}

$sizeMb = [math]::Round((Get-Item -LiteralPath $exePath).Length / 1MB, 2)
Set-Content -LiteralPath (Join-Path $buildRoot "last-release-path.txt") -Value $releaseRoot -Encoding UTF8
Write-Host "Blue Viral portable package ready: $releaseRoot (launcher $sizeMb MB)"
