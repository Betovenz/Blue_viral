// Types the caption into TikTok's caption field — port of BKode_tiktok_ADB's
// flows/postCaptionFlow.js. Types the whole caption (hashtags included) as one plain-text
// blob via UnicodeIME — no hashtag-suggestion-chip tapping, matching the reference exactly
// (confirmed: no such logic exists there either).
import { sleep } from "../adb-exec.mjs";
import { runMappedAction } from "../action-runner.mjs";
import { inputTextByAppiumUnicodeIme } from "../text-input.mjs";
import { deleteText } from "../device-gestures.mjs";
import { ui2Find } from "../ui2.mjs";
import { dumpXml, extractNodes } from "../ui-xml.mjs";

// The caption box is anchored on TikTok's own hint text, not on "the only EditText on the
// screen". Same defect class as the comment box had in loop.mjs: a screen that also carries a
// search/other input makes "any EditText" ambiguous, and the caption would be typed into the
// wrong field with nothing in the log to say so. No fixed coordinates and no obfuscated
// per-build id (h00) — the hint string is language-level and present on every device.
const CAPTION_HINT = "เพิ่มคำอธิบาย";

const TAP_CAPTION_INPUT_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { textContains: CAPTION_HINT, className: "android.widget.EditText", enabled: true },
      { className: "android.widget.EditText", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { textContains: CAPTION_HINT, className: "android.widget.EditText", enabled: true },
      { className: "android.widget.EditText", clickable: true, enabled: true },
    ] },
  ],
};

function captionFieldValue(nodes) {
  const field = nodes.find((node) => node.className === "android.widget.EditText");
  return field ? (field.text || "") : null;
}

// Reference (postCaptionFlow.js's verifyCaptionFilled) polls for up to ~5s instead of
// checking once — the IME text doesn't always land in the dumped XML the instant typing
// finishes, and a single-shot check was throwing false negatives on a live device.
async function verifyCaptionFilled(deviceId, text, { timeoutMs = 5_000, intervalMs = 500 } = {}) {
  const firstLine = text.split("\n")[0].slice(0, 20);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = captionFieldValue(extractNodes(await dumpXml(deviceId)));
    if (value && !value.startsWith(CAPTION_HINT) && (!firstLine || value.includes(firstLine))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

// Same method as pasteSearchKeyword (setup.mjs) / typeCommentText (loop.mjs): find the
// caption box by class only (android.widget.EditText — no resource-id, no fixed position),
// click it, set the value directly through Appium's element.setValue() — simpler and more
// robust than the UnicodeIME route (setValue also replaces any residue itself, so no explicit
// clear step is needed on this path). Falls back to the resourceId/tapRatio tap chain +
// UnicodeIME only if the EditText can't be found this way at all.
// Returns which method actually ran ("setValue" | "unicodeime") — verify-failure diagnostics
// downstream need to know this, since a silent setValue no-op (no exception, but TikTok's
// custom EditText ignores the programmatic setText) looks identical to success from here.
async function typeCaptionText(deviceId, text) {
  const input = await ui2Find(deviceId, { textContains: CAPTION_HINT, className: "android.widget.EditText" }, { timeoutMs: 4_000 })
    || await ui2Find(deviceId, { className: "android.widget.EditText" }, { timeoutMs: 6_000 });
  if (input) {
    try {
      await input.click();
      await sleep(500);
      await input.setValue(text);
      await sleep(500);
      return "setValue";
    } catch { /* fall through to UnicodeIME */ }
  }
  await runMappedAction(deviceId, TAP_CAPTION_INPUT_ACTION);
  await sleep(500);
  // UnicodeIME's `input text` only inserts at the cursor — clear any residue first.
  await deleteText(deviceId, 80).catch(() => {});
  await inputTextByAppiumUnicodeIme(deviceId, text, { restoreIme: true, afterInputDelayMs: 1_500 });
  return "unicodeime";
}

export async function postCaptionFlow(deviceId, captionText, { log = () => {} } = {}) {
  const text = String(captionText || "").trim();
  if (!text) { log("Post: ไม่มีข้อความแคปชั่น — ข้าม"); return; }
  log("Post: พิมพ์แคปชั่น");
  const method = await typeCaptionText(deviceId, text);
  if (!(await verifyCaptionFilled(deviceId, text))) {
    const nodes = extractNodes(await dumpXml(deviceId).catch(() => ""));
    const editTexts = nodes.filter((n) => n.className === "android.widget.EditText");
    const actual = (editTexts[0]?.text || "(no EditText found)").slice(0, 60);
    log(`Post: DEBUG — method=${method}, EditText count=${editTexts.length}, actual text="${actual}"`);
    throw new Error(`post-caption: caption still empty after ${method} input`);
  }
}
