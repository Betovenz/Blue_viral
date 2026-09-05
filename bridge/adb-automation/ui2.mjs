// One WebDriver (Appium) session per device, cached and reused — port of
// BKode_tiktok_ADB's core/ui2Automate.js. TikTok itself is launched separately via a plain
// `adb shell monkey` intent (see flows/tiktok-app.mjs), not through Appium's `app`
// capability — noReset/dontStopAppOnReset just means the session attaches to whatever's in
// the foreground, matching the reference exactly.

import { remote } from "webdriverio";
import { adb } from "./adb-exec.mjs";
import { resolveAdbTarget } from "./adb-target.mjs";
import { ensureAppiumForDevice } from "./appium-manager.mjs";

// First session against a device can take a while — the uiautomator2 driver has to install
// its own server + Appium Settings companion APKs over USB (tens of MB), not just connect.
// The reference's own timeouts for this (uiautomator2ServerInstallTimeout etc, set below)
// are 180s; the WebDriver-level connection timeout needs to be at least that long too, or
// webdriverio gives up long before the driver itself would.
const CONNECT_TIMEOUT_MS = 180_000;
const sessions = new Map();
const verifiedAtByDevice = new Map();
const connectionByDevice = new Map();

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

// A WebDriver health request before every selector becomes very expensive at 60 devices.
// Validate an active session at most once per TTL; normal WebDriver commands still surface a
// dead session immediately and the next call recreates it. Session creation is also globally
// bounded: installing/starting 60 UiAutomator2 servers at the exact same millisecond overloads
// the ADB daemon and USB hubs, which is slower (and much less reliable) than a controlled wave.
const SESSION_HEALTH_TTL_MS = boundedInteger(process.env.BLUE_VIRAL_UI2_HEALTH_TTL_MS, 30_000, 1_000, 300_000);
const MAX_CONCURRENT_SESSION_CREATIONS = boundedInteger(
  process.env.BLUE_VIRAL_UI2_CREATE_CONCURRENCY,
  12,
  1,
  32,
);
let activeSessionCreations = 0;
const sessionCreationWaiters = [];

async function withSessionCreationSlot(task) {
  if (activeSessionCreations >= MAX_CONCURRENT_SESSION_CREATIONS) {
    await new Promise((resolve) => sessionCreationWaiters.push(resolve));
  }
  activeSessionCreations += 1;
  try {
    return await task();
  } finally {
    activeSessionCreations -= 1;
    sessionCreationWaiters.shift()?.();
  }
}

function buildUiSelector(selector = {}) {
  const parts = [];
  if (selector.resourceId) parts.push(`.resourceId("${selector.resourceId}")`);
  if (selector.text) parts.push(`.text("${selector.text}")`);
  if (selector.textContains) parts.push(`.textContains("${selector.textContains}")`);
  if (selector.description) parts.push(`.description("${selector.description}")`);
  if (selector.descContains) parts.push(`.descriptionContains("${selector.descContains}")`);
  if (selector.className) parts.push(`.className("${selector.className}")`);
  if (selector.clickable !== undefined) parts.push(`.clickable(${Boolean(selector.clickable)})`);
  if (selector.enabled !== undefined) parts.push(`.enabled(${Boolean(selector.enabled)})`);
  if (selector.focused !== undefined) parts.push(`.focused(${Boolean(selector.focused)})`);
  if (Number.isInteger(selector.instance) && selector.instance >= 0) parts.push(`.instance(${selector.instance})`);
  if (!parts.length) throw new Error("empty UI2 selector");
  return `new UiSelector()${parts.join("")}`;
}

// A run that ends without deleteSession (crash, kill, Stop mid-step, a test harness calling
// process.exit) leaves TWO things behind: an `adb forward` still bound to this device's
// systemPort, and io.appium.uiautomator2.server still running on the phone. The next session
// then fails with "systemPort is busy", every ui2Find returns null, and every flow action
// silently degrades to its blind coordinate fallback — which is what "it taps randomly / why
// did it press Share" actually is. Clearing both first makes a fresh run self-healing instead
// of depending on someone remembering to clean up by hand.
async function clearStaleSession(deviceId, systemPort) {
  await adb(deviceId, ["forward", "--remove", `tcp:${systemPort}`]).catch(() => {});
  await adb(deviceId, ["shell", "am", "force-stop", "io.appium.uiautomator2.server"]).catch(() => {});
  await adb(deviceId, ["shell", "am", "force-stop", "io.appium.uiautomator2.server.test"]).catch(() => {});
}

async function createSession(deviceId) {
  const appiumInfo = await ensureAppiumForDevice(deviceId);
  const target = resolveAdbTarget(deviceId);
  await clearStaleSession(deviceId, appiumInfo.systemPort);
  const driver = await remote({
    hostname: appiumInfo.host,
    port: Number(appiumInfo.appiumPort),
    path: appiumInfo.path,
    logLevel: process.env.BLUE_VIRAL_UI2_LOG_LEVEL || "error",
    connectionRetryTimeout: CONNECT_TIMEOUT_MS,
    connectionRetryCount: 0,
    capabilities: {
      platformName: "Android",
      "appium:automationName": "UiAutomator2",
      "appium:udid": target.serial,
      "appium:deviceName": target.serial,
      "appium:remoteAdbHost": "127.0.0.1",
      "appium:adbPort": target.adbServerPort,
      "appium:noReset": true,
      "appium:fullReset": false,
      "appium:dontStopAppOnReset": true,
      "appium:newCommandTimeout": 900,
      "appium:systemPort": Number(appiumInfo.systemPort),
      "appium:mjpegServerPort": Number(appiumInfo.mjpegPort),
      "appium:ignoreHiddenApiPolicyError": true,
      "appium:adbExecTimeout": 180_000,
      "appium:uiautomator2ServerInstallTimeout": 180_000,
      "appium:uiautomator2ServerLaunchTimeout": 180_000,
      "appium:uiautomator2ServerReadTimeout": 180_000,
    },
  });
  return driver;
}

export async function getUi2Driver(deviceId) {
  const existing = sessions.get(deviceId);
  if (existing && Date.now() - (verifiedAtByDevice.get(deviceId) || 0) < SESSION_HEALTH_TTL_MS) {
    return existing;
  }
  if (!connectionByDevice.has(deviceId)) {
    const connection = (async () => {
      const current = sessions.get(deviceId);
      if (current) {
        try {
          await current.getWindowSize();
          verifiedAtByDevice.set(deviceId, Date.now());
          return current;
        } catch {
          if (sessions.get(deviceId) === current) sessions.delete(deviceId);
          verifiedAtByDevice.delete(deviceId);
          try { await current.deleteSession(); } catch { /* already gone */ }
        }
      }
      const driver = await withSessionCreationSlot(() => createSession(deviceId));
      sessions.set(deviceId, driver);
      verifiedAtByDevice.set(deviceId, Date.now());
      return driver;
    })().finally(() => connectionByDevice.delete(deviceId));
    connectionByDevice.set(deviceId, connection);
  }
  return connectionByDevice.get(deviceId);
}

// Returns the cached session for a device WITHOUT creating a new one — used by ui-xml.mjs's
// dumpXml to reuse an already-live Appium session instead of contending with it for Android's
// UiAutomation connection (only one process can hold it at a time; confirmed live that a raw
// `uiautomator dump` gets silently killed while a ui2 session is active).
export function peekUi2Driver(deviceId) {
  return sessions.get(deviceId) || null;
}

export async function closeUi2Driver(deviceId) {
  const driver = sessions.get(deviceId);
  if (!driver) return;
  sessions.delete(deviceId);
  verifiedAtByDevice.delete(deviceId);
  try { await driver.deleteSession(); } catch { /* already gone */ }
}

export function closeAllUi2Drivers() {
  return Promise.all([...sessions.keys()].map((deviceId) => closeUi2Driver(deviceId)));
}

export function ui2ConcurrencyCapacity() {
  return {
    maxConcurrentSessionCreations: MAX_CONCURRENT_SESSION_CREATIONS,
    sessionHealthTtlMs: SESSION_HEALTH_TTL_MS,
  };
}

// Finds ONE element via a UiSelector-shaped query. Returns null (not a throw) on
// not-found, so callers can implement their own fallback chain (matches the reference's
// "try UI2, fall back to XML+coordinate" pattern used by every flow action).
export async function ui2Find(deviceId, selector, { timeoutMs = 4_000 } = {}) {
  const driver = await getUi2Driver(deviceId);
  const value = buildUiSelector(selector);
  try {
    const element = await driver.$(`android=${value}`);
    const exists = await element.waitForExist({ timeout: timeoutMs }).catch((e) => {
      if (process.env.BLUE_VIRAL_UI2_DEBUG) console.error(`[ui2Find] waitForExist failed for ${value}:`, e.message);
      return false;
    });
    return exists ? element : null;
  } catch (e) {
    if (process.env.BLUE_VIRAL_UI2_DEBUG) console.error(`[ui2Find] error for ${value}:`, e.message);
    return null;
  }
}

export async function ui2Tap(deviceId, selector, options = {}) {
  const element = await ui2Find(deviceId, selector, options);
  if (!element) return false;
  try {
    await element.click();
    return true;
  } catch (e) {
    if (process.env.BLUE_VIRAL_UI2_DEBUG) console.error("[ui2Tap] click() failed:", e.message);
    return false;
  }
}

export async function ui2Exists(deviceId, selector, options = {}) {
  return Boolean(await ui2Find(deviceId, selector, options));
}

export async function ui2ExistsAny(deviceId, selectors = [], options = {}) {
  for (const selector of selectors) {
    if (await ui2Exists(deviceId, selector, options)) return true;
  }
  return false;
}

export async function ui2GetText(deviceId, selector, options = {}) {
  const element = await ui2Find(deviceId, selector, options);
  if (!element) return null;
  try { return await element.getText(); } catch { return null; }
}

export async function ui2SetValue(deviceId, selector, text, options = {}) {
  const element = await ui2Find(deviceId, selector, options);
  if (!element) return false;
  await element.setValue(text);
  return true;
}
