// F1's inner follow/comment loop — port of BKode_tiktok_ADB's flows/loopFlow.js's doLoop,
// step for step, with the reference's real resource IDs.
import { sleep, sleepWithStop, isStopRequested } from "../adb-exec.mjs";
import { tap } from "../device-gestures.mjs";
import { runMappedAction } from "../action-runner.mjs";
import { inputTextByAppiumUnicodeIme } from "../text-input.mjs";
import { ui2Exists, ui2ExistsAny, ui2Find } from "../ui2.mjs";
import { dumpXml, extractNodes, findBestNode } from "../ui-xml.mjs";
import { TIKTOK_PKG } from "../constants.mjs";
import { skipSponsoredClips } from "../feed-ad.mjs";

// Every chain identifies its target ONLY by the app's own text / content-desc + class.
// No coordinates (screens differ in size, and a "tapRatio" step reports success whatever it
// actually hits — a missed element silently became a random tap) and no obfuscated per-build
// resource ids (ff8/eea/cz_/czo/cxl differ between devices and builds). The one id kept
// anywhere here is user_avatar, which is a real semantic name rather than a build hash.
const OPEN_PROFILE_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { descContains: "โปรไฟล์", className: "android.widget.ImageView", clickable: true, enabled: true },
      { resourceId: `${TIKTOK_PKG}:id/user_avatar`, clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { descContains: "โปรไฟล์", className: "android.widget.ImageView", clickable: true, enabled: true },
      { resourceId: `${TIKTOK_PKG}:id/user_avatar`, clickable: true, enabled: true },
    ] },
  ],
};

// Was y1: 0.78 (near the bottom nav/comment-bar zone) — per report, swipes starting there
// weren't reliably registering as a feed swipe. Starting from screen center instead.
const NEXT_CLIP_ACTION = { type: "swipeRatio", x1: 0.5, y1: 0.5, x2: 0.5, y2: 0.15, ms: 450 };

const PROFILE_FOLLOW_TEXT_SELECTOR = { text: "ติดตาม", className: "android.widget.TextView", enabled: true };
const PROFILE_NO_FOLLOW_TEXTS = ["ข้อความ", "กำลังติดตาม", "เพื่อน"];

const TAP_PROFILE_FOLLOW_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [PROFILE_FOLLOW_TEXT_SELECTOR] },
    { type: "xmlTapAny", selectors: [PROFILE_FOLLOW_TEXT_SELECTOR] },
    // The label is a TextView inside a clickable-but-textless container on some builds —
    // tap the nearest clickable ancestor rather than guessing a coordinate.
    { type: "xmlTapAncestorOfAny", selectors: [PROFILE_FOLLOW_TEXT_SELECTOR] },
  ],
};

// The comment box is identified by TikTok's own hint text, not by "the first EditText on
// screen". That looser selector was a real defect: a video page can carry a search field too
// (and a search-results page definitely does), so the comment was typed into the SEARCH box
// and the follow-up "send" tap then hit the search button — the flow ran a search instead of
// posting, with nothing in the log to say so. Verified live: the comment field's hint is
// "เพิ่มความคิดเห็น..." and the rail's comment button's desc contains "เพิ่มความคิดเห็น" too,
// both language-level strings present on every device.
const COMMENT_HINT = "เพิ่มความคิดเห็น";
// The composer toolbar's own icons. These carry real, translated content-descs on every build
// seen so far, which makes them a stable anchor for locating Send - Send itself never has one.
const COMPOSER_TOOLBAR_DESCS = ["สติกเกอร์", "เอ่ยถึงบางคน"];

const COMMENT_INPUT_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { textContains: COMMENT_HINT, className: "android.widget.EditText", enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { textContains: COMMENT_HINT, className: "android.widget.EditText", enabled: true },
    ] },
    // Rail comment button ("อ่านหรือเพิ่มความคิดเห็น N ความคิดเห็น") opens the same sheet.
    { type: "ui2TapAny", selectors: [
      { descContains: COMMENT_HINT, clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { descContains: COMMENT_HINT, clickable: true, enabled: true },
    ] },
  ],
};

// Send is the one control with no dependable identity of its own: on this build its
// content-desc is an UNRESOLVED string reference ("@2131823346", not real text), so
// descContains:"ส่ง" doesn't match it. That leaves the layout-based finder below as the
// primary mechanism; this selector chain stays only for builds that do expose real text.
// Timeout is short on purpose — on an open composer it either matches at once or never, and
// waiting the default 4s per selector just delayed the finder that actually works.
const SEND_COMMENT_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", options: { timeoutMs: 1_200 }, selectors: [
      { className: "android.widget.Button", descContains: "ส่ง", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { className: "android.widget.Button", descContains: "ส่ง", clickable: true, enabled: true },
    ] },
  ],
};

// Locates Send by live layout — no resource-id, no guessed coordinate. TikTok shows the
// composer in TWO different shapes, confirmed by dumping the real screen on this device, and
// the send control sits in a different place in each:
//
//   A) Sheet open (keyboard/emoji panel up): edit box mid-screen (y≈1113), and a toolbar row
//      BELOW it (y≈1305) holding gallery/sticker/mention at the left edge and Send at the right.
//   B) Inline bar: edit box at the bottom (y≈1976) with Send BESIDE it on the same row (y≈1992).
//
// Three traps here, all hit for real before this version:
//   1. The collapsed bar stays in the tree underneath the open sheet and comes FIRST in
//      document order — anchoring on it made "below" mean "off the bottom of the screen".
//   2. "Rightmost node below the box" is not Send: the right-side action rail (like/comment/
//      share) runs full height at x→1080, further right than Send's x→1048.
//   3. Handling only shape A silently failed on every clip that showed shape B.
// Row membership is a FRACTION of the anchor icon's own height, not a pixel count. A fixed
// 15px was measured on a 1080x2400 phone; on the 720x1600 tablet in the fleet the same layout
// is scaled to 0.67, so 15px silently became an ~22px-equivalent test there - tighter than
// intended and liable to drop a genuine row member on a device that rounds differently.
// Row membership is decided by TWO independent structural tests, because either one alone has
// been observed letting the right-hand action rail in - and the rail reaches the screen edge,
// so it beats Send at "rightmost" and the tap lands on the comment-count/share stack instead.
//
//   1. Top alignment, and it has to be TIGHT. The composer toolbar's controls share one parent
//      and report the IDENTICAL top (measured on two devices: every icon and Send at top=916
//      here, at top=1305 on the other). The rail sits 8px lower at top=924 - so the old 15px
//      constant, and the 0.25 ratio that replaced it, both swept it in. A tolerance only has to
//      absorb per-build rounding, not 8px of real offset.
//   2. Height similarity. Toolbar icons are 72px and Send is 64px (0.89x); the rail's nodes are
//      89px and 120px (1.24x, 1.67x). A control that is half again as tall as the icon row is
//      not a member of that row.
//
// Both are ratios of the anchor's own height, so they hold at any screen size.
const ROW_TOP_TOLERANCE_RATIO = 0.08;
const ROW_TOP_TOLERANCE_MIN_PX = 3;
const ROW_HEIGHT_MIN_RATIO = 0.65;
const ROW_HEIGHT_MAX_RATIO = 1.2;

function findSendButtonByPosition(nodes, typedText = "") {
  const editTexts = nodes.filter((n) => n.className === "android.widget.EditText" && n.boundsRect);
  if (!editTexts.length) return null;
  // FOCUSED first, text second. Matching on the typed text first looks safer but is not: while
  // the composer is open the collapsed bar underneath it mirrors the same draft text, and it
  // comes first in document order, so "first EditText containing the text" resolved to the
  // COLLAPSED bar. Everything downstream is measured relative to that box, so the search for the
  // toolbar then happened below the wrong element and found the collapsed bar's own send button
  // (y=1415) instead of the open composer's (y=916). The box that is actually receiving input is
  // the focused one; the typed text only breaks ties when no box reports focus.
  const typedMatches = typedText ? editTexts.filter((n) => (n.text || "").includes(typedText)) : [];
  const editText = editTexts.find((n) => n.focused === "true")
    || typedMatches.find((n) => n.clickable)
    || typedMatches[0]
    || editTexts.find((n) => n.clickable)
    || editTexts[0];

  // The real width of THIS screen. The 1080 floor this used to carry assumed a 1080px-wide
  // phone: on the 720x1600 device in the fleet every ratio below was then measured against a
  // screen 1.5x wider than the real one, so "left >= 50% of width" became "left >= 75%" and a
  // Send button sitting at 67% across was rejected as not-the-send-row.
  const screenWidth = Math.max(...nodes.map((n) => n.boundsRect?.right || 0), 1);
  const box = editText.boundsRect;
  const centerOfNode = (n) => (n.boundsRect.top + n.boundsRect.bottom) / 2;
  const usable = nodes.filter((n) => (
    n !== editText && n.packageName === TIKTOK_PKG && n.clickable && n.enabled && n.boundsRect
  ));

  // Shape A is tried FIRST, and that order matters. Shape B's "centre-aligned with the box"
  // test is not exclusive: in shape A the right-hand rail sits alongside the composer box and
  // a rail element can land inside the tolerance (measured live — it picked the rail's g26
  // FrameLayout at y=1171-1288 instead of Send at y=1305). The presence of a real toolbar row
  // below the box is what actually identifies shape A, so check for that before considering
  // anything beside the box.
  const below = usable
    .filter((n) => n.boundsRect.top >= box.bottom - 10)
    .sort((a, b) => a.boundsRect.top - b.boundsRect.top);

  // Preferred anchor: the composer toolbar's OWN icons, identified by the real content-desc
  // they carry on every build (unlike Send itself, whose desc is an unresolved "@2131823346").
  // This is an identity, not a position, so it holds on any screen size and any brand.
  //
  // Anchoring geometrically instead - "topmost node below the box that reaches the left edge" -
  // is what broke here: with the emoji panel open the comment LIST renders below the composer
  // too, and its first row (avatar + username, left edge, top=893) sits ABOVE the toolbar
  // (top=916). That row won "topmost", the row then collapsed to just itself, and the rightmost
  // control in it was the username at x=127 - far left of the half-width gate - so the finder
  // returned null and the send was skipped even though Send was on screen the whole time.
  const toolbarAnchors = below.filter((n) => COMPOSER_TOOLBAR_DESCS.includes(String(n["content-desc"] || "").trim()));
  const anchor = toolbarAnchors.length
    ? toolbarAnchors.reduce((best, n) => (n.boundsRect.left < best.boundsRect.left ? n : best))
    // Fallback for a build that stops exposing those descs: the old geometric guess, but
    // restricted to the band just under the box so a comment row further down can't win.
    : below.find((n) => (
      n.boundsRect.left < screenWidth * 0.2
      && n.boundsRect.top <= box.bottom + (box.bottom - box.top)
    ));
  if (anchor) {
    // Row membership = top-aligned with the anchor. The toolbar's icons share one parent and
    // report the SAME top (measured live: gallery/sticker/mention and Send all at top=1305),
    // whereas the right-hand rail's items are offset (1329, 1288...). Matching on the anchor's
    // vertical SPAN instead was too loose — a rail node 24px lower still had its centre inside
    // that span and, reaching further right, won "rightmost" (it tapped rail g26/efg, not Send).
    const anchorHeight = anchor.boundsRect.bottom - anchor.boundsRect.top;
    const rowTolerance = Math.max(ROW_TOP_TOLERANCE_MIN_PX, anchorHeight * ROW_TOP_TOLERANCE_RATIO);
    const row = below.filter((n) => {
      if (Math.abs(n.boundsRect.top - anchor.boundsRect.top) > rowTolerance) return false;
      const ratio = (n.boundsRect.bottom - n.boundsRect.top) / (anchorHeight || 1);
      return ratio >= ROW_HEIGHT_MIN_RATIO && ratio <= ROW_HEIGHT_MAX_RATIO;
    });
    const rightmost = row.reduce((best, n) => (n.boundsRect.right > best.boundsRect.right ? n : best), anchor);
    // A toolbar with no trailing control isn't the send row (nothing to press).
    if (rightmost.boundsRect.left >= screenWidth * 0.5) return rightmost;
  }

  // Shape B — no toolbar below, so Send sits beside the box on the same row.
  const boxCenter = (box.top + box.bottom) / 2;
  const centreTolerance = (box.bottom - box.top) * 0.4;
  const contains = (n) => (
    n.boundsRect.left <= box.left && n.boundsRect.right >= box.right
    && n.boundsRect.top <= box.top && n.boundsRect.bottom >= box.bottom
  );
  const beside = usable.filter((n) => (
    !contains(n)
    && Math.abs(centerOfNode(n) - boxCenter) <= centreTolerance
    && n.boundsRect.left >= screenWidth * 0.5
  ));
  if (beside.length) return beside.reduce((best, n) => (n.boundsRect.right > best.boundsRect.right ? n : best));
  return null;
}

// Remembers the last comment used per device so the same line can't land on two clips in a
// row. Observed live: a 3-line pool posted "ชอบมากเลยค่ะ" on two consecutive clips, which is
// exactly the repetition pattern a spam filter looks for. Only avoids the immediate previous
// line, so a small pool still works — it just can't stutter.
const lastCommentByDevice = new Map();

function pickLine(pool, deviceId = "") {
  const lines = String(pool || "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const previous = lastCommentByDevice.get(deviceId);
  const choices = lines.length > 1 ? lines.filter((line) => line !== previous) : lines;
  const picked = choices[Math.floor(Math.random() * choices.length)];
  if (deviceId) lastCommentByDevice.set(deviceId, picked);
  return picked;
}

// can-follow | skip (already connected) | unknown — port of getProfileFollowState: UI2 check
// first, XML-dump fallback second, matching the reference's own two-layer approach.
async function getProfileFollowState(deviceId) {
  if (await ui2Exists(deviceId, PROFILE_FOLLOW_TEXT_SELECTOR, { timeoutMs: 1_200 })) return "can-follow";
  const noFollowSelectors = PROFILE_NO_FOLLOW_TEXTS.map((text) => ({ text, className: "android.widget.TextView", enabled: true }));
  if (await ui2ExistsAny(deviceId, noFollowSelectors, { timeoutMs: 800 })) return "skip";

  const nodes = extractNodes(await dumpXml(deviceId).catch(() => ""));
  if (findBestNode(nodes, PROFILE_FOLLOW_TEXT_SELECTOR)) return "can-follow";
  if (noFollowSelectors.some((selector) => findBestNode(nodes, selector))) return "skip";
  return "unknown";
}

async function openProfileFromVideo(deviceId) {
  return runMappedAction(deviceId, OPEN_PROFILE_ACTION);
}

async function returnToVideoFromProfile(deviceId) {
  return runMappedAction(deviceId, { type: "back" });
}

async function goNextClip(deviceId) {
  return runMappedAction(deviceId, NEXT_CLIP_ACTION);
}

async function tapFollowFromProfile(deviceId, log) {
  const state = await getProfileFollowState(deviceId);
  if (state === "skip") { log("F1: ข้ามการ follow — บัญชีนี้ติดตาม/รู้จักอยู่แล้ว"); return false; }
  if (state !== "can-follow") { log("F1: ข้ามการ follow — หาปุ่ม follow ไม่เจอ"); return false; }
  const ok = await runMappedAction(deviceId, TAP_PROFILE_FOLLOW_ACTION);
  if (ok) log("F1: กด follow แล้ว");
  return ok;
}

// Reference checks whether the Send button is still visible after sending — if so the
// composer didn't actually close, so back out of it instead of leaving it open.
async function closeCommentComposerIfOpen(deviceId) {
  const stillVisible = await ui2Exists(deviceId, { className: "android.widget.EditText", clickable: true, enabled: true }, { timeoutMs: 700 });
  if (!stillVisible) return true;
  return runMappedAction(deviceId, { type: "back" });
}

// Confirmed live (F1 log: "คอมเมนต์" logged, setValue() threw nothing, yet the text never
// appeared on screen and the loop moved on 35s later with no failure logged): a bare
// className match can resolve to a DIFFERENT android.widget.EditText than the one just
// opened — TikTok's video-detail screen sits under the comment sheet and can carry other,
// unrelated EditText nodes in the same tree. setValue() against the wrong one still succeeds
// at the protocol level with no visible effect and no thrown error, so it was silently
// passing a "success" that never actually typed anything. focused:true (a real UiSelector
// criterion) targets the one that's actually receiving input right now, with a fallback to
// the old bare-className match for devices/builds where the focused flag isn't reported.
// Timeouts are short on purpose: the composer is already open and settled by the time this
// runs, so the box is either there now or not at all. The old 3s + 15s pair was pure dead
// wait on every miss — measured live at ~30-40s per comment attempt across this and the send
// step, most of it spent waiting on selectors that were never going to match.
async function findFocusedCommentInput(deviceId) {
  const focused = await ui2Find(deviceId, { className: "android.widget.EditText", focused: true }, { timeoutMs: 2_000 });
  if (focused) return focused;
  // Fall back to the comment box by its hint rather than to "any EditText" — the untargeted
  // version could return a search field on screens that have one.
  const byHint = await ui2Find(deviceId, { textContains: COMMENT_HINT, className: "android.widget.EditText" }, { timeoutMs: 2_000 });
  if (byHint) return byHint;
  return ui2Find(deviceId, { className: "android.widget.EditText" }, { timeoutMs: 2_000 });
}

async function typeCommentText(deviceId, text) {
  const input = await findFocusedCommentInput(deviceId);
  if (input) {
    try {
      await input.click();
      await sleep(500);
      await input.setValue(text);
      await sleep(500);
      // Read the text back rather than trusting setValue()'s lack of a thrown error — that's
      // exactly what silently passed here before.
      const landed = await input.getText().catch(() => "");
      if (landed.includes(text)) return true;
    } catch { /* fall through to UnicodeIME */ }
  }
  try {
    await inputTextByAppiumUnicodeIme(deviceId, text, { restoreIme: true });
    const confirmInput = await findFocusedCommentInput(deviceId).catch(() => null);
    const confirmed = confirmInput ? await confirmInput.getText().catch(() => "") : "";
    return confirmed.includes(text);
  } catch {
    return false;
  }
}

async function commentOnVideo(deviceId, commentPool, log) {
  const text = pickLine(commentPool, deviceId);
  if (!text) return true;
  log(`F1: คอมเมนต์ — "${text}"`);
  if (!(await runMappedAction(deviceId, COMMENT_INPUT_ACTION))) return false;
  // Confirmed live: the comment composer slides up from the bottom nav bar (a genuine open
  // animation, not an instant screen swap like search's own EditText), and was still visibly
  // settling at 500ms — the search box has no such animation, so it never needed this margin.
  await sleep(1200);
  if (!(await typeCommentText(deviceId, text))) { log("F1: พิมพ์คอมเมนต์ไม่สำเร็จ — ข้ามการส่ง"); return false; }

  if (!(await runMappedAction(deviceId, SEND_COMMENT_ACTION))) {
    const sendXml = await dumpXml(deviceId).catch(() => "");
    const backupBtn = findSendButtonByPosition(extractNodes(sendXml), text);
    if (process.env.BLUE_VIRAL_SEND_DEBUG && backupBtn) {
      const b = backupBtn.boundsRect;
      log(`F1: [debug] send target -> id="${(backupBtn.resourceId || "").split("/").pop()}" desc="${backupBtn["content-desc"] || ""}" cls=${backupBtn.className} y=${b.top}-${b.bottom} x=${b.left}-${b.right}`);
    }
    if (!backupBtn && process.env.BLUE_VIRAL_SEND_DEBUG) {
      try {
        const { writeFileSync } = await import("node:fs");
        const path = `${process.env.BLUE_VIRAL_SEND_DEBUG}/send-fail-${Date.now()}.xml`;
        writeFileSync(path, sendXml);
        log(`F1: [debug] dumped failing send layout -> ${path}`);
      } catch { /* debug only */ }
    }
    if (!backupBtn) {
      // Report honestly and stop instead of tapping a guessed coordinate: that guess is what
      // used to land on unrelated controls (Share, etc.) on screens where it missed, and it
      // reported success either way so nothing downstream could tell.
      log("F1: หาปุ่มส่งคอมเมนต์ไม่เจอ — ข้ามการส่งคอมเมนต์นี้");
      await closeCommentComposerIfOpen(deviceId);
      return false;
    }
    const b = backupBtn.boundsRect;
    await tap(deviceId, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
  }
  await sleep(700);

  // Confirmed live: a tap "succeeding" here doesn't mean the comment actually sent — verify
  // the text is actually gone from the box before trusting it, same principle as typing.
  const stillThere = await ui2Exists(deviceId, { className: "android.widget.EditText", clickable: true, enabled: true }, { timeoutMs: 700 });
  if (stillThere) {
    const leftover = await findFocusedCommentInput(deviceId).then((el) => el?.getText().catch(() => "")).catch(() => "");
    if (leftover.includes(text)) log("F1: กดส่งคอมเมนต์ไม่สำเร็จ — ข้อความยังค้างอยู่");
  }
  await closeCommentComposerIfOpen(deviceId);
  return !stillThere;
}

// Runs once before the real loop starts — opens the first clip's profile then immediately
// backs out and swipes on, matching the reference's warmupFirstClipProfileSwipe.
async function warmupFirstClipProfileSwipe(deviceId) {
  if (!(await openProfileFromVideo(deviceId))) return false;
  if (!(await returnToVideoFromProfile(deviceId))) return false;
  return goNextClip(deviceId);
}

// onFollow(count) fires after every successful follow so a caller can show live progress
// (the Auto React Dashboard's "F1 12/30") instead of learning the total only at the end.
export async function doLoop(deviceId, cfg = {}, { log = () => {}, onFollow = () => {} } = {}) {
  const totalChecks = Math.max(1, Number(cfg.loops) || 1);
  let checked = 0;
  let followSuccess = 0;

  log(`F1 loop: start (${totalChecks} round(s))`);
  await warmupFirstClipProfileSwipe(deviceId).catch(() => {});

  while (checked < totalChecks) {
    if (isStopRequested(deviceId)) break;
    checked += 1;
    log(`F1 loop: round ${checked}/${totalChecks}`);

    // A sponsored clip's "profile" is a brand page - never open or follow it. Swipe past any
    // ad(s) first so the follow below lands on a real creator.
    await skipSponsoredClips(deviceId, { log });
    if (isStopRequested(deviceId)) break;

    if (!(await openProfileFromVideo(deviceId))) break;

    const followed = await tapFollowFromProfile(deviceId, log);
    if (followed) {
      followSuccess += 1;
      try { onFollow(followSuccess); } catch { /* progress reporting must never break the loop */ }
    }
    if (!(await sleepWithStop(deviceId, cfg.followAfterTapDelayMs ?? 500))) break;

    // Was `if (!(await returnToVideoFromProfile(deviceId))) break;` — a failed "back" tap
    // (e.g. one dropped ADB event) killed the entire loop right after the follow step, so
    // goNextClip below was never reached even though comment/swipe are meant to be
    // best-effort just like commentOnVideo already is. Log it but keep going instead.
    if (!(await returnToVideoFromProfile(deviceId))) log("F1 loop: กด back ไม่สำเร็จ — ยังปัดคลิปถัดไปต่อ");

    await commentOnVideo(deviceId, cfg.f1CommentPool, log).catch(() => {});
    await goNextClip(deviceId);
    await sleep(cfg.delayMed ?? 800);
  }

  log(`F1 loop: done (${followSuccess}/${totalChecks})`);
  return { checked, followSuccess };
}
