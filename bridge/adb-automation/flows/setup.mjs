// F1 setup: search a keyword, filter by "this week", open one of the result clips — port of
// BKode_tiktok_ADB's flows/setupFlow.js's doSetup, step for step. TikTok is already opened by
// the caller (run-service.mjs's runF1Once), matching the reference's skipOpenApp=true path.
import { sleep, isStopRequested } from "../adb-exec.mjs";
import { enter, tap } from "../device-gestures.mjs";
import { runMappedAction } from "../action-runner.mjs";
import { inputTextByAppiumUnicodeIme } from "../text-input.mjs";
import { ui2Find } from "../ui2.mjs";
import { dumpXml, extractNodes } from "../ui-xml.mjs";
import { TIKTOK_PKG } from "../constants.mjs";

// Every chain identifies its target ONLY by the app's own text / content-desc + class.
// Deliberately no coordinates and no obfuscated resource ids:
//   - coordinates don't survive different screen sizes, and a "tapRatio" step always reports
//     success no matter what it actually hit, so a missed element became a random tap on
//     whatever sat at that spot (this is what pressed Share) AND hid the failure from the log;
//   - obfuscated ids (jro/ugv/dlx/euj...) are per-build and differ between devices — the same
//     search icon was "jro" on one screen and "jz0" on another.
// When a target genuinely isn't on screen the chain now returns false and the step reports a
// real failure instead of tapping something arbitrary.
const SETUP_OPEN_SEARCH_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { description: "ค้นหา", className: "android.widget.ImageView", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { description: "ค้นหา", className: "android.widget.ImageView", clickable: true, enabled: true },
    ] },
  ],
};

const SETUP_OPEN_MORE_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { description: "เพิ่มเติม", className: "android.widget.ImageView", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { description: "เพิ่มเติม", className: "android.widget.ImageView", clickable: true, enabled: true },
    ] },
  ],
};

const SETUP_OPEN_FILTER_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { descContains: "ฟิลเตอร์", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { descContains: "ฟิลเตอร์", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
  ],
};

const SETUP_CHOOSE_THIS_WEEK_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { text: "สัปดาห์นี้", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { text: "สัปดาห์นี้", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
  ],
};

const SETUP_APPLY_FILTER_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { text: "นำไปใช้", className: "android.widget.Button", clickable: true, enabled: true },
      { description: "นำไปใช้", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { text: "นำไปใช้", className: "android.widget.Button", clickable: true, enabled: true },
      { description: "นำไปใช้", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
  ],
};

// The 4 result-clip tiles on the search-results grid carry no text/content-desc of their
// own (confirmed live) — there is no identity-based way to tell them apart. Same approach
// as a battle-tested field script (f1.js's Step9) for this exact "several identical
// elements" situation: group same-class candidates, rank by their actual on-screen quadrant
// (left/right, top/bottom) rather than a remembered index, and open a random-ranked one each
// time so F1 doesn't always open the same clip. This still reads live bounds (there is no
// way to pick "one of several identical tiles" without looking at where they are), but never
// hardcodes a coordinate or relies on a resource-id.
function scoreByQuadrant(centerX, centerY, screenWidth, screenHeight) {
  let score = 0;
  score += centerX < screenWidth / 2 ? 2 : 1;
  score += centerY < screenHeight / 2 ? 7 : 4;
  return score;
}

async function findResultClipCandidates(deviceId) {
  const xml = await dumpXml(deviceId).catch(() => "");
  const nodes = extractNodes(xml);
  const widthMatch = /width="(\d+)"/.exec(xml);
  const heightMatch = /height="(\d+)"/.exec(xml);
  const screenWidth = widthMatch ? Number(widthMatch[1]) : 1080;
  const screenHeight = heightMatch ? Number(heightMatch[1]) : 2400;

  const byClass = new Map();
  for (const node of nodes) {
    if (!node.clickable || !node.enabled || !node.boundsRect) continue;
    if (node.packageName !== TIKTOK_PKG) continue;
    if (node.text || node["content-desc"]) continue; // only truly identity-less candidates
    const list = byClass.get(node.className) || [];
    list.push(node);
    byClass.set(node.className, list);
  }

  const candidates = [];
  for (const list of byClass.values()) {
    if (list.length < 2) continue; // not a "several identical elements" case
    for (const node of list) {
      const { left, top, right, bottom } = node.boundsRect;
      const centerX = (left + right) / 2;
      const centerY = (top + bottom) / 2;
      // Result tiles sit in the middle band of the screen, not the top search bar or the
      // bottom nav — filters out unrelated duplicate-class noise elsewhere on the page.
      if (top < screenHeight * 0.15 || bottom > screenHeight * 0.9) continue;
      candidates.push({ node, centerX, centerY, score: scoreByQuadrant(centerX, centerY, screenWidth, screenHeight) });
    }
  }
  return candidates;
}

async function openResultClip(deviceId) {
  const candidates = await findResultClipCandidates(deviceId);
  if (!candidates.length) return false;
  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  const { boundsRect } = picked.node;
  await tap(deviceId, (boundsRect.left + boundsRect.right) / 2, (boundsRect.top + boundsRect.bottom) / 2);
  return true;
}

function pickKeyword(pool) {
  const lines = String(pool || "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  return lines[Math.floor(Math.random() * lines.length)];
}

// Primary method ported from a battle-tested field script (f1.js): find the search box by
// class only (android.widget.EditText — no resource-id, no fixed position), click it, then
// set the value directly through Appium's element.setValue(). This is simpler and more
// robust than the UnicodeIME dance (no IME-switching, no UTF-7 encoding, no shell-escaping
// edge cases like the "&" bug hit earlier) and matches the actual on-device behavior of a
// script known to work. UnicodeIME stays as the fallback if the EditText can't be found this
// way at all.
async function pasteSearchKeyword(deviceId, keyword) {
  if (!keyword) return true;
  const input = await ui2Find(deviceId, { className: "android.widget.EditText" }, { timeoutMs: 5_000 });
  if (input) {
    try {
      await input.click();
      await sleep(500);
      await input.setValue(keyword);
      await sleep(500);
      return true;
    } catch { /* fall through to UnicodeIME */ }
  }
  // Previously unconditionally returned true here even when this throws — the caller's
  // "skip Enter if the paste failed" guard could then never actually trigger, since this
  // function was never reporting real failure back to it.
  try {
    await inputTextByAppiumUnicodeIme(deviceId, keyword, { restoreIme: true });
    return true;
  } catch {
    return false;
  }
}

export async function doSetup(deviceId, cfg = {}, { log = () => {} } = {}) {
  log("F1 Setup: start");
  const keyword = pickKeyword(cfg.f1SearchKeywords);
  if (keyword) log(`F1 Setup: keyword = ${keyword}`);

  if (!(await runMappedAction(deviceId, SETUP_OPEN_SEARCH_ACTION))) { log("F1 Setup: เปิดหน้าค้นหาไม่สำเร็จ"); return false; }
  await sleep(300); // matches reference's "focusSearch" step (a wait, no tap)
  if (isStopRequested(deviceId)) return false;

  log("F1 Setup: วางคำค้นหา");
  if (!(await pasteSearchKeyword(deviceId, keyword))) { log("F1 Setup: วางคำค้นหาไม่สำเร็จ — ข้าม Enter"); return false; }

  log("F1 Setup: กด Enter");
  await enter(deviceId);
  await sleep(1_500); // reference's searchResultsDelayMs default
  if (isStopRequested(deviceId)) return false;

  if (!(await runMappedAction(deviceId, SETUP_OPEN_MORE_ACTION))) { log("F1 Setup: เปิดเมนูเพิ่มเติมไม่สำเร็จ"); return false; }
  if (!(await runMappedAction(deviceId, SETUP_OPEN_FILTER_ACTION))) { log("F1 Setup: เปิดฟิลเตอร์ไม่สำเร็จ"); return false; }
  if (!(await runMappedAction(deviceId, SETUP_CHOOSE_THIS_WEEK_ACTION))) { log("F1 Setup: เลือกสัปดาห์นี้ไม่สำเร็จ"); return false; }
  if (!(await runMappedAction(deviceId, SETUP_APPLY_FILTER_ACTION))) { log("F1 Setup: นำฟิลเตอร์ไปใช้ไม่สำเร็จ"); return false; }
  await sleep(1_500);
  if (isStopRequested(deviceId)) return false;

  if (!(await openResultClip(deviceId))) { log("F1 Setup: เปิดคลิปผลการค้นหาไม่สำเร็จ"); return false; }
  await sleep(1_500);

  log("F1 Setup: ready");
  return true;
}

// Exported for any future caller that needs to re-dump/inspect the current page directly.
export { dumpXml, extractNodes };
