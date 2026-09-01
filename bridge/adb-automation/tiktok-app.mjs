// Launch/foreground-check/force-stop TikTok via plain ADB — port of the launch logic inside
// BKode_tiktok_ADB's flows/setupFlow.js (openTikTok) and flows/cleanupFlow.js. TikTok is
// launched via a monkey LAUNCHER intent, not `am start -n <activity>` (the reference never
// hardcodes an activity name either — confirmed, no activity constants exist in its
// config/constants.js).

import { adb, sleep } from "./adb-exec.mjs";
import { dumpXml, extractNodes } from "./ui-xml.mjs";
import { TIKTOK_PKG } from "./constants.mjs";

// Elements that exist on the loaded TikTok feed on every device, identified the way the rest
// of these flows already identify things: by the app's own Thai content-desc. Deliberately no
// resource-ids (they differ per build/device) and no coordinates (screens differ in size) —
// confirmed present on a live feed dump. Any ONE of these means the feed is really up.
const FEED_MARKERS = [
  "ค้นหา", "หน้าหลัก", "สำหรับคุณ", "สร้าง", "เพื่อน", "กล่องข้อความ", "โปรไฟล์",
  "search", "home", "for you", "create", "friends", "inbox", "profile",
];

function containsFeedMarker(node) {
  const label = `${node["content-desc"] || ""} ${node.text || ""}`.trim().toLocaleLowerCase();
  return FEED_MARKERS.some((marker) => label.includes(marker));
}

// Reads the FOCUSED window only. The previous version dumped `window windows` (every window
// on the device) and just checked whether TikTok's package appeared anywhere in that text —
// which is true while TikTok is merely running in the BACKGROUND, and true while it is still
// sitting on its splash screen. openTikTok therefore returned "ready" almost immediately,
// the flow started tapping a screen that wasn't the feed yet, and those taps landed on
// whatever happened to be under the coordinates — the "why did it press Share?" behaviour.
async function focusedWindow(deviceId) {
  try {
    const { stdout } = await adb(deviceId, ["shell", "dumpsys", "window"]);
    const match = /mCurrentFocus=Window\{[^}]*\s(\S+)\}/.exec(stdout)
      || /mFocusedApp=.*?\s([\w.]+\/[\w.$]+)/.exec(stdout);
    if (match) return match[1];
  } catch {
    // Fall through to ActivityManager; Samsung/older Android builds can omit mCurrentFocus.
  }
  try {
    const { stdout } = await adb(deviceId, ["shell", "dumpsys", "activity", "activities"]);
    const match = /mResumedActivity:.*?\s([\w.]+\/[\w.$]+)/.exec(stdout)
      || /topResumedActivity=.*?\s([\w.]+\/[\w.$]+)/.exec(stdout);
    return match ? match[1] : "";
  } catch { return ""; }
}

// "Ready" = TikTok owns the focused window AND the feed has actually rendered. The activity
// name can't answer the second half: this build keeps hosting the feed inside SplashActivity
// long after loading finishes (verified live — feed fully visible, mCurrentFocus still
// SplashActivity), so neither "is it TikTok" nor "is it past splash" distinguishes a loading
// splash from a usable feed. Only the presence of a real feed element does.
async function isTikTokReady(deviceId) {
  const focused = await focusedWindow(deviceId);
  if (!focused.startsWith(`${TIKTOK_PKG}/`)) return false;
  const nodes = extractNodes(await dumpXml(deviceId).catch(() => ""));
  return nodes.some(containsFeedMarker);
}

async function launchTikTok(deviceId, attempt) {
  await adb(deviceId, ["shell", "monkey", "-p", TIKTOK_PKG, "-c", "android.intent.category.LAUNCHER", "1"]).catch(() => {});
  if (attempt < 2) return;
  // Some Samsung builds acknowledge monkey but leave the previous foreground app in place.
  // Resolve TikTok's installed launcher activity instead of hardcoding a version-specific one.
  const resolved = await adb(deviceId, ["shell", "cmd", "package", "resolve-activity", "--brief", TIKTOK_PKG])
    .then(({ stdout }) => stdout.trim().split(/\r?\n/).at(-1) || "")
    .catch(() => "");
  if (resolved.includes("/")) {
    await adb(deviceId, ["shell", "am", "start", "-W", "-n", resolved], { timeoutMs: 30_000 }).catch(() => {});
  }
}

async function waitForTikTokReady(deviceId, timeoutMs, attemptOffset = 0) {
  const deadline = Date.now() + timeoutMs;
  let attempt = attemptOffset;
  let nextLaunchAt = 0;
  while (Date.now() < deadline) {
    if (Date.now() >= nextLaunchAt) {
      attempt += 1;
      await launchTikTok(deviceId, attempt);
      nextLaunchAt = Date.now() + 10_000;
    }
    if (await isTikTokReady(deviceId)) {
      // The feed's first frame is still settling when its markers first appear; tapping into
      // that gap is what let taps land on whatever was underneath.
      await sleep(1_500);
      return true;
    }
    await sleep(700);
  }
  return false;
}

export async function openTikTok(deviceId, {
  timeoutMs = 90_000,
  recoveryAfterMs = 30_000,
  onRecovery = () => {},
} = {}) {
  // Give a normal launch a fair chance first. If TikTok still does not own a rendered feed,
  // clear its stuck process and retry from a clean state instead of returning a false failure.
  const initialWindowMs = Math.min(recoveryAfterMs, Math.max(1_000, Math.floor(timeoutMs / 3)));
  if (await waitForTikTokReady(deviceId, initialWindowMs)) return true;

  try { onRecovery("TikTok ไม่พร้อม — force-stop แล้วกำลังเปิดใหม่"); } catch { /* logging only */ }
  await forceStopTikTok(deviceId);
  await sleep(1_200);

  const recoveryWindowMs = Math.max(1_000, timeoutMs - initialWindowMs);
  // Offset 1 makes the first recovery launch use both monkey and resolved launcher activity.
  return waitForTikTokReady(deviceId, recoveryWindowMs, 1);
}

export async function forceStopTikTok(deviceId) {
  await adb(deviceId, ["shell", "am", "force-stop", TIKTOK_PKG]).catch(() => {});
}
