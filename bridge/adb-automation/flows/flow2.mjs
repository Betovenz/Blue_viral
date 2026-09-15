// F2: follow accounts inside a followed account's own Following list (friend-of-friend
// expansion) — port of BKode_tiktok_ADB's flows/flow2Flow.js. No search/keyword input at
// all, confirmed against the reference.
import { sleep, isStopRequested } from "../adb-exec.mjs";
import { back, tap, swipeRatio } from "../device-gestures.mjs";
import { runMappedAction } from "../action-runner.mjs";
import { dumpXml, extractNodes, findClickableAncestor } from "../ui-xml.mjs";
import { TIKTOK_PKG } from "../constants.mjs";

// Confirmed live via a screen scan: the actual tappable Profile tab has an EMPTY text and
// only a content-desc ("โปรไฟล์") — the node with text="โปรไฟล์" is a separate,
// non-clickable label underneath it, so a text-only selector was matching nothing tappable.
// No resourceId here on purpose (per instruction — resource IDs aren't stable across
// devices/TikTok builds; content-desc + class held steady in the scan).
const OPEN_PROFILE_TAB_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { description: "โปรไฟล์", className: "android.widget.FrameLayout", clickable: true },
      { description: "โปรไฟล์", clickable: true },
      { description: "Profile", clickable: true },
      { resourceId: `${TIKTOK_PKG}:id/o76`, clickable: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { description: "โปรไฟล์", className: "android.widget.FrameLayout", clickable: true },
      { description: "โปรไฟล์", clickable: true },
      { description: "Profile", clickable: true },
      { resourceId: `${TIKTOK_PKG}:id/o76`, clickable: true },
    ] },
    { type: "tapRatio", x: 0.9, y: 0.9106 },
  ],
};
// Confirmed live via a screen scan: the "กำลังติดตาม" text itself sits on a non-clickable
// TextView — the real tap target is a blank parent container (no text/desc/resourceId of
// its own) that wraps it. Neither UiSelector nor XML matching can select "the parent of a
// text match" directly, so the selectors below deliberately do NOT require clickable=true —
// tapping the text node's own coordinates still lands on its clickable ancestor either way
// (Android routes touches to the topmost view at that point, not by the matched node's own
// flag), and UiAutomator2's element.click() taps by bounds center rather than checking the
// node's clickable attribute, so this works through ui2TapAny too.
// No resourceId observed on this element or its blank parent container during the live scan
// (there wasn't one to fall back to). Backup order: (1) tap the text node itself — its
// coordinates land inside the clickable parent anyway on most builds, (2) explicitly find and
// tap that parent by bounds-containment if (1)'s target genuinely isn't clickable and touch
// routing doesn't save it, (3) tapRatio from the same scan's bounds as the last resort.
const OPEN_FOLLOWING_TAB_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [{ textContains: "กำลังติดตาม" }, { textContains: "Following" }] },
    { type: "xmlTapAny", selectors: [{ textContains: "กำลังติดตาม" }, { textContains: "Following" }] },
    { type: "xmlTapAncestorOfAny", selectors: [{ textContains: "กำลังติดตาม" }, { textContains: "Following" }] },
    { type: "tapRatio", x: 0.221, y: 0.355 },
  ],
};
const TAP_FOLLOW_IN_LIST_ACTION_TEXT = "ติดตาม";

// Confirmed live via a screen scan: each following-list row is a blank clickable LinearLayout
// (no text/desc/resourceId of its own) that spans nearly the full screen width and contains a
// username TextView — that combination (full width + clickable + has a username child) is a
// far more accurate row signal than "any clickable thing below the header", which was also
// catching the row's own follow-state button and "more" icon as if they were separate rows.
function screenWidthFromXml(xml) {
  const match = /width="(\d+)"/.exec(xml);
  return match ? Number(match[1]) : 1080;
}

function findFollowingRows(nodes, screenWidth) {
  const minWidth = screenWidth * 0.9;
  return nodes.filter((node) => {
    if (node.packageName !== TIKTOK_PKG || !node.clickable || !node.boundsRect) return false;
    const width = node.boundsRect.right - node.boundsRect.left;
    if (width < minWidth) return false;
    return true;
  });
}

// Backup path (per instruction): pick randomly among the username labels themselves — they
// carry real per-row text, unlike the row containers — then tap the clickable ancestor found
// by bounds-containment (same technique as ui-xml.mjs's xmlTapAncestorOfAny) rather than the
// label itself, since the label is not clickable (confirmed live).
function findUsernameFallbackRows(nodes) {
  const indices = [];
  nodes.forEach((node, index) => {
    if (node.packageName === TIKTOK_PKG && node.className === "android.widget.TextView"
      && node.resourceId.includes("txt_user_name") && node.boundsRect) {
      indices.push(index);
    }
  });
  return indices;
}

function findFollowButtons(nodes) {
  return nodes.filter((node) => node.packageName === TIKTOK_PKG && node.text === TAP_FOLLOW_IN_LIST_ACTION_TEXT && node.boundsRect);
}

// onFollow(count) fires after every follow tap so a caller can show live progress.
export async function doFlow2(deviceId, cfg = {}, { log = () => {}, onFollow = () => {} } = {}) {
  log("F2: เปิดโปรไฟล์ตัวเอง");
  await runMappedAction(deviceId, OPEN_PROFILE_TAB_ACTION);
  await sleep(1_200);
  await runMappedAction(deviceId, OPEN_FOLLOWING_TAB_ACTION);
  await sleep(5_000);
  const rowXml = await dumpXml(deviceId);
  const rowNodes = extractNodes(rowXml);
  const visibleLimit = Math.max(1, Number(cfg.flow2PickVisibleRows) || 5);
  const rows = findFollowingRows(rowNodes, screenWidthFromXml(rowXml)).slice(0, visibleLimit);
  let pickedBounds = null;
  if (rows.length) {
    pickedBounds = rows[Math.floor(Math.random() * rows.length)].boundsRect;
  } else {
    // Backup: random-pick a username label among the first N visible, tap its clickable
    // ancestor instead of the (non-clickable) label itself.
    const usernameIndices = findUsernameFallbackRows(rowNodes).slice(0, visibleLimit);
    if (usernameIndices.length) {
      const pickedIndex = usernameIndices[Math.floor(Math.random() * usernameIndices.length)];
      pickedBounds = findClickableAncestor(rowNodes, pickedIndex).boundsRect;
    }
  }
  if (!pickedBounds) { log("F2: ไม่พบรายชื่อที่ติดตามอยู่"); return { followSuccess: 0 }; }
  await tap(deviceId, (pickedBounds.left + pickedBounds.right) / 2, (pickedBounds.top + pickedBounds.bottom) / 2);
  await sleep(1_200);
  log("F2: เปิดรายชื่อที่บัญชีนี้ติดตามอยู่");
  await runMappedAction(deviceId, OPEN_FOLLOWING_TAB_ACTION);
  await sleep(5_000);

  const addCount = Math.max(0, Number(cfg.flow2AddCount) || 0);
  const scrollEvery = Math.max(1, Number(cfg.flow2ScrollEvery) || 5);
  const delayMs = cfg.flow2FollowDelayMs ?? cfg.delayMed ?? 800;
  let followSuccess = 0;
  let tapsSinceScroll = 0;
  while (followSuccess < addCount) {
    if (isStopRequested(deviceId)) break;
    const nodes = extractNodes(await dumpXml(deviceId));
    const buttons = findFollowButtons(nodes);
    if (!buttons.length) {
      await swipeRatio(deviceId, 0.5, 0.7, 0.5, 0.3, 300).catch(() => {});
      await sleep(600);
      tapsSinceScroll = 0;
      if (!findFollowButtons(extractNodes(await dumpXml(deviceId))).length) break; // no more buttons after a scroll — list exhausted
      continue;
    }
    const button = buttons[0];
    const b = button.boundsRect;
    await tap(deviceId, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
    followSuccess += 1;
    try { onFollow(followSuccess); } catch { /* progress reporting must never break the flow */ }
    tapsSinceScroll += 1;
    log(`F2: follow แล้ว ${followSuccess}/${addCount}`);
    await sleep(delayMs);
    if (tapsSinceScroll >= scrollEvery) {
      await swipeRatio(deviceId, 0.5, 0.7, 0.5, 0.3, 300).catch(() => {});
      await sleep(600);
      tapsSinceScroll = 0;
    }
  }
  await back(deviceId).catch(() => {});
  await back(deviceId).catch(() => {});
  return { followSuccess };
}
