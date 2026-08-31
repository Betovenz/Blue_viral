// Selects the just-pushed video inside TikTok's native upload picker — port of
// BKode_tiktok_ADB's flows/postMediaFlow.js. Blue Viral's Results are always video (Flow
// only generates video), so only the video branch (two "ถัดไป"/Next taps) is ported — the
// reference's separate image-only tapAutoCut branch is not needed here.
import { sleep } from "../adb-exec.mjs";
import { dumpXml, extractNodes, xmlWaitAny } from "../ui-xml.mjs";
import { tap } from "../device-gestures.mjs";
import { runMappedAction } from "../action-runner.mjs";
import { dismissTikTokPopupIfPresent } from "../tiktok-popup.mjs";
import { TIKTOK_PKG } from "../constants.mjs";

// Targets are identified by the app's own Thai content-desc / text, verified present on a
// live screen dump. No fixed coordinates (device screens differ in size, and a "tapRatio"
// step reports success whatever it actually hit, so a miss became a random tap that also hid
// the failure) and no obfuscated per-build resource ids (o70/pje differ between devices).
const TAP_CREATE_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { description: "สร้าง", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { description: "สร้าง", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
  ],
};
// The Upload button is the one control in this flow with no language-level identity at all:
// re-confirmed on a live dump that it carries NEITHER text NOR content-desc (icon-only
// FrameLayout). So the two signals below are the only ones available, in order of stability:
//   1. resource-id "upload_hot_area" — unlike the obfuscated per-build ids removed elsewhere
//      (o70/pje/st6/h00), this is a real semantic name, which is far more likely to survive
//      across builds and brands;
//   2. findUploadButtonByPosition() below — measured against the live screen's OWN bounds
//      rather than a recorded coordinate, so it adapts to any screen size.
// The descContains guess stays first and costs nothing in case a future build adds a label.
const TAP_UPLOAD_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { className: "android.widget.FrameLayout", descContains: "อัปโหลด", clickable: true, enabled: true },
      { resourceId: `${TIKTOK_PKG}:id/upload_hot_area`, clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { className: "android.widget.FrameLayout", descContains: "อัปโหลด", clickable: true, enabled: true },
      { resourceId: `${TIKTOK_PKG}:id/upload_hot_area`, clickable: true, enabled: true },
    ] },
  ],
};
const NEXT_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [{ text: "ถัดไป", enabled: true }] },
    { type: "xmlTapAny", selectors: [{ text: "ถัดไป", enabled: true }] },
    { type: "xmlTapAncestorOfAny", selectors: [{ text: "ถัดไป", enabled: true }] },
  ],
};

function findScreenBounds(nodes) {
  const root = nodes.find((node) => node.resourceId === "android:id/content" && node.boundsRect);
  if (root) return root.boundsRect;
  return nodes.reduce((acc, node) => {
    if (!node.boundsRect) return acc;
    const b = node.boundsRect;
    return {
      left: Math.min(acc.left, b.left), top: Math.min(acc.top, b.top),
      right: Math.max(acc.right, b.right), bottom: Math.max(acc.bottom, b.bottom),
    };
  }, { left: 0, top: 0, right: 0, bottom: 0 });
}

// Backup for TAP_UPLOAD_ACTION when neither desc nor resourceId match (e.g. a future TikTok
// build renames upload_hot_area) — confirmed live via a screen scan that the Upload button is
// the sole TikTok-package clickable node sitting in the bottom-left icon strip (x-ratio < 0.3,
// y-ratio > 0.85) of the create screen. Position-based against the live screen's own bounds
// (android:id/content, the standard Android root content view) — no resourceId/text/desc, so
// it works across screen sizes the same way tapRatio does but adapts to this screen's own
// live layout instead of a value recorded from one device.
function findUploadButtonByPosition(nodes) {
  const screen = findScreenBounds(nodes);
  const width = screen.right - screen.left || 1;
  const height = screen.bottom - screen.top || 1;
  return nodes.find((node) => {
    if (node.packageName !== TIKTOK_PKG || !node.clickable || !node.enabled || !node.boundsRect) return false;
    const b = node.boundsRect;
    const cx = (b.left + b.right) / 2 - screen.left;
    const cy = (b.top + b.bottom) / 2 - screen.top;
    return cx / width < 0.3 && cy / height > 0.85;
  }) || null;
}

function findFirstMediaTile(nodes) {
  // Class alone identifies the grid — re-confirmed on a live picker dump that this screen
  // contains exactly one android.widget.GridView, so no resource-id is needed to disambiguate.
  const grid = nodes.find((node) => node.className === "android.widget.GridView" && node.boundsRect);
  if (!grid) return null;
  const inGrid = (node) => {
    const b = node.boundsRect;
    const g = grid.boundsRect;
    return b && b.left >= g.left && b.right <= g.right && b.top >= g.top && b.bottom <= g.bottom;
  };
  const strict = nodes.find((node) => (
    node.packageName === TIKTOK_PKG && node.className === "android.widget.FrameLayout"
    && node.clickable && node.enabled && inGrid(node)
  ));
  if (strict) return strict;
  return nodes.find((node) => (
    node.packageName === TIKTOK_PKG && ["android.widget.ImageView", "android.view.View"].includes(node.className)
    && node.clickable && node.enabled && inGrid(node)
  )) || null;
}

const UPLOAD_SCREEN_SELECTORS = [
  { className: "android.widget.FrameLayout", descContains: "อัปโหลด", enabled: true },
  { resourceId: `${TIKTOK_PKG}:id/upload_hot_area`, enabled: true },
];

async function waitForUploadScreen(deviceId, { timeoutMs = 20_000, intervalMs = 1_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Clear any permission dialog sitting on top before looking for the screen behind it.
    await dismissTikTokPopupIfPresent(deviceId).catch(() => {});
    if (await xmlWaitAny(deviceId, UPLOAD_SCREEN_SELECTORS, { timeoutMs: intervalMs })) return true;
    if (Date.now() >= deadline) return false;
  }
}

export async function postMediaFlow(deviceId, { log = () => {} } = {}) {
  log("Post: กด Create");
  if (!(await runMappedAction(deviceId, TAP_CREATE_ACTION))) throw new Error("post-media: tapCreate failed");
  await sleep(2_000);
  // Verifies the tap actually navigated before trying to tap Upload — and, crucially,
  // dismisses popups WHILE waiting. Android raises TikTok's camera-permission dialog a beat
  // after Create is tapped; a plain xmlWaitAny just polls for the upload controls and never
  // clears that dialog, so the wait always expired behind it ("upload screen did not appear
  // after tapCreate") even though the screen underneath was fine. Only runMappedAction used
  // to dismiss popups, and this step doesn't go through it.
  if (!(await waitForUploadScreen(deviceId))) {
    throw new Error("post-media: upload screen did not appear after tapCreate");
  }
  log("Post: กด Upload");
  if (!(await runMappedAction(deviceId, TAP_UPLOAD_ACTION))) {
    const backupBtn = findUploadButtonByPosition(extractNodes(await dumpXml(deviceId)));
    if (!backupBtn) throw new Error("post-media: tapUpload failed");
    const b = backupBtn.boundsRect;
    await tap(deviceId, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
  }
  await sleep(2_000);
  log("Post: เลือกไฟล์ล่าสุดในคลัง");
  const xml = await dumpXml(deviceId);
  const nodes = extractNodes(xml);
  const tile = findFirstMediaTile(nodes);
  if (!tile) throw new Error("post-media: could not find any media tile in TikTok's picker");
  const { boundsRect } = tile;
  await tap(deviceId, (boundsRect.left + boundsRect.right) / 2, (boundsRect.top + boundsRect.bottom) / 2);
  await sleep(1_500);
  log("Post: ถัดไป (1/2)");
  if (!(await runMappedAction(deviceId, NEXT_ACTION))) throw new Error("post-media: first Next tap failed");
  await sleep(1_500);
  log("Post: ถัดไป (2/2)");
  if (!(await runMappedAction(deviceId, NEXT_ACTION))) throw new Error("post-media: second Next tap failed");
  await sleep(1_500);
}
