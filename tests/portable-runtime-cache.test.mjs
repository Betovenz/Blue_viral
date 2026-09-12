import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("portable runtime cache is content-addressed and does not delete an active target", async () => {
  const source = await readFile(new URL("../scripts/portable_launcher.py", import.meta.url), "utf8");

  assert.match(
    source,
    /f"\{RUNTIME_VERSION\}-\{archive_digest\[:16\]\}"/,
    "each runtime archive must extract to its own digest-specific folder",
  );
  assert.doesNotMatch(
    source,
    /if target\.exists\(\):\s*\n\s*shutil\.rmtree\(target\)/,
    "startup must not delete the runtime that another portable process may be using",
  );
  assert.match(
    source,
    /show_runtime_preparing_notice\(\)/,
    "a fresh runtime extraction must give the user immediate startup feedback",
  );
});

test("portable launcher opens only the WebView app and never auto-starts a Guest Chrome", async () => {
  const source = await readFile(new URL("../scripts/portable_launcher.py", import.meta.url), "utf8");

  assert.doesNotMatch(source, /find_chrome\(\)/);
  assert.doesNotMatch(source, /--load-extension/);
  assert.doesNotMatch(source, /--user-data-dir=/);
  assert.doesNotMatch(source, /about:blank/);
  assert.match(source, /webview\.create_window\(/);
  assert.match(source, /gui="edgechromium"/);
});

test("portable startup uses the same Minimal Pulse loader as in-app navigation", async () => {
  const source = await readFile(new URL("../scripts/portable_launcher.py", import.meta.url), "utf8");

  assert.match(source, /class="badge"/);
  assert.match(source, /M8 5v14l11-7z/);
  assert.match(source, /BLUE <span class="cyan">VIRAL<\/span>/);
  assert.match(source, /class="line"/);
  assert.match(source, /class="dots"/);
  assert.match(source, /@keyframes pulse/);
  assert.match(source, /@keyframes sweep/);
  assert.match(source, /@keyframes dot/);
  assert.match(source, /--bg:#020c18/);
  assert.doesNotMatch(source, /class="spin"/);
});

test("portable release embeds and automatically starts the complete ADB runtime", async () => {
  const [launcher, builder, runtimePackage, appiumManager] = await Promise.all([
    readFile(new URL("../scripts/portable_launcher.py", import.meta.url), "utf8"),
    readFile(new URL("../scripts/build-portable.ps1", import.meta.url), "utf8"),
    readFile(new URL("../scripts/portable-runtime-package.json", import.meta.url), "utf8"),
    readFile(new URL("../bridge/adb-automation/appium-manager.mjs", import.meta.url), "utf8"),
  ]);
  const dependencies = JSON.parse(runtimePackage).dependencies;

  assert.equal(dependencies.webdriverio, "9.31.2");
  assert.equal(dependencies.appium, "3.6.0");
  assert.match(builder, /driver install --source=npm "appium-uiautomator2-driver@7\.0\.0"/);
  assert.match(builder, /Copy-RequiredItem -Source \$platformToolsSource/);
  assert.match(builder, /Copy-RequiredItem -Source \$scrcpySource/);
  assert.match(launcher, /adb_bridge = root \/ "bridge" \/ "adb-bridge\.mjs"/);
  assert.match(launcher, /\[str\(node\), str\(adb_bridge\)\]/);
  assert.match(launcher, /wait_until\(lambda: json_health\(ADB_BRIDGE_URL\)/);
  assert.match(launcher, /"BLUE_VIRAL_APPIUM_COMMAND": str\(root \/ "runtime" \/ "node\.exe"\)/);
  assert.match(launcher, /"BLUE_VIRAL_APPIUM_ARGS_JSON": json\.dumps\(\[str\(root \/ "node_modules" \/ "appium" \/ "index\.js"\)\]\)/);
  assert.match(launcher, /"BLUE_VIRAL_ADB_MAX_DEVICES": env\.get\("BLUE_VIRAL_ADB_MAX_DEVICES", "1000"\)/);
  assert.match(launcher, /"BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE": env\.get\("BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE", "10"\)/);
  assert.match(launcher, /"BLUE_VIRAL_APPIUM_START_CONCURRENCY": env\.get\("BLUE_VIRAL_APPIUM_START_CONCURRENCY", "3"\)/);
  assert.match(launcher, /"BLUE_VIRAL_APPIUM_BASE_PORT": str\(APPIUM_BASE_PORT\)/);
  assert.match(launcher, /"BLUE_VIRAL_UI2_SYSTEM_PORT_BASE": str\(UI2_SYSTEM_PORT_BASE\)/);
  assert.match(launcher, /"BLUE_VIRAL_UI2_MJPEG_PORT_BASE": str\(UI2_MJPEG_PORT_BASE\)/);
  assert.match(launcher, /def find_free_port_block\(preferred: int, count: int/);
  assert.match(launcher, /def port_is_available\(port: int\)/);
  assert.match(launcher, /if not port_is_available\(port\)/);
  assert.match(launcher, /APPIUM_BASE_PORT = find_free_port_block\(APPIUM_BASE_PORT, appium_pool_size\)/);
  assert.match(launcher, /UI2_SYSTEM_PORT_BASE = find_free_port_block\(UI2_SYSTEM_PORT_BASE, max_device_slots\)/);
  assert.match(launcher, /UI2_MJPEG_PORT_BASE = find_free_port_block\(mjpeg_preferred, max_device_slots\)/);
  assert.match(launcher, /"BLUE_VIRAL_UI2_CREATE_CONCURRENCY": env\.get\("BLUE_VIRAL_UI2_CREATE_CONCURRENCY", "12"\)/);
  assert.match(launcher, /"BLUE_VIRAL_ADB_COMMAND_CONCURRENCY": env\.get\("BLUE_VIRAL_ADB_COMMAND_CONCURRENCY", "32"\)/);
  assert.match(launcher, /"BLUE_VIRAL_ADB_COHORT_READY_TIMEOUT_MS": env\.get\("BLUE_VIRAL_ADB_COHORT_READY_TIMEOUT_MS", "1800000"\)/);
  assert.match(appiumManager, /APPIUM_COMMAND_PREFIX_ARGS/);
  assert.match(appiumManager, /shell: process\.platform === "win32" && APPIUM_COMMAND_PREFIX_ARGS\.length === 0/);
  assert.match(appiumManager, /diagnostics\.trim\(\)/);
  assert.match(launcher, /"BLUE_VIRAL_SCRCPY_PATH": str\(root \/ "scrcpy" \/ "scrcpy\.exe"\)/);
  assert.match(launcher, /def prepare_portable_appium_home\(root: Path, state: Path\)/);
  assert.match(launcher, /registry = appium_home \/ "node_modules" \/ "\.cache" \/ "appium" \/ "extensions\.yaml"/);
  assert.match(launcher, /install_path = json\.dumps\(driver_root\.as_posix\(\), ensure_ascii=False\)/);
  assert.match(launcher, /"APPIUM_HOME": str\(appium_home\)/);
  assert.match(launcher, /"ANDROID_HOME": str\(root\)/);
  assert.match(launcher, /"ANDROID_SDK_ROOT": str\(root\)/);
  assert.match(launcher, /str\(root \/ "runtime"\)/);
  assert.match(launcher, /root \/ "platform-tools" \/ "adb\.exe"/);
  assert.match(launcher, /terminate_tree\(adb_bridge_process\)/);
});

test("ADB Bridge launches portable scrcpy by absolute path", async () => {
  const [bridge, launcherScript] = await Promise.all([
    readFile(new URL("../bridge/adb-bridge.mjs", import.meta.url), "utf8"),
    readFile(new URL("../bridge/launch-scrcpy.vbs", import.meta.url), "utf8"),
  ]);

  assert.match(bridge, /BLUE_VIRAL_SCRCPY_PATH/);
  assert.match(bridge, /execFileAsync\(SCRCPY_COMMAND, \["--version"\]/);
  // The ADB server port is passed through as a fourth argument now, so scrcpy attaches to the
  // right adb server when several are running side by side.
  assert.match(bridge, /\[scriptPath, SCRCPY_COMMAND, target\.serial, String\(target\.adbServerPort\)\]/);
  assert.match(launcherScript, /If WScript\.Arguments\.Count >= 3 Then adbServerPort = WScript\.Arguments\(2\)/);
  assert.match(launcherScript, /WScript\.Arguments\.Count < 2/);
  assert.match(launcherScript, /fileSystem\.GetParentFolderName\(scrcpyPath\)/);
  assert.match(launcherScript, /shell\.Run command, 0, False/);
});
