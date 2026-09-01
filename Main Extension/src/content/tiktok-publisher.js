(() => {
  if (globalThis.__blueViralTikTokPublisher) return;
  globalThis.__blueViralTikTokPublisher = true;

  const MESSAGE_TYPE = "blueviral.tiktok.publish";
  const PAGE_LOCK_ATTRIBUTE = "data-blue-viral-tiktok-publish-lock";
  const SELECTORS = {
    file: 'input[type="file"]',
    caption: '.public-DraftEditor-content, div[contenteditable="true"][data-e2e*="caption" i]',
    post: 'button[data-testid="post_video_button"], button[data-e2e="post_video_button"]',
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  };
  const enabled = (element) => Boolean(
    element
    && visible(element)
    && !element.disabled
    && element.getAttribute("aria-disabled") !== "true"
  );
  const text = (element) => String(element?.innerText || element?.textContent || "").trim();

  async function waitFor(getter, timeoutMs, message) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = getter();
      if (value) return value;
      await sleep(350);
    }
    throw new Error(message);
  }

  function setNativeValue(input, value) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function normalizeHashtags(values) {
    const seen = new Set();
    const tags = [];
    for (const raw of values || []) {
      const value = String(raw || "").replace(/^#/, "").trim();
      const key = value.toLocaleLowerCase();
      if (!value || seen.has(key)) continue;
      seen.add(key);
      tags.push(`#${value}`);
      if (tags.length >= 5) break;
    }
    return tags;
  }

  // TikTok's DraftJS caption editor runs a hashtag plugin that re-scans "#" tokens after a
  // programmatic edit and REPLAYS the trailing hashtag run a beat later (asynchronously). The
  // body carries no "#", so only the tag run comes back doubled - a five-tag caption lands as
  // "…#a #b#a #b" while TikTok's own character counter still reports the single-copy length.
  // Matching is separator-agnostic on purpose: the replayed copy is usually jammed straight
  // onto the last tag with no space, and DraftJS can leave NBSP/zero-width glue between tokens.
  const TAG_GLUE = /[\s\u00a0\u200b-\u200d\ufeff]/;

  // The "#a #b …" run of the caption. composeCaption now puts it at the FRONT precisely so the
  // text does not end in a hashtag - the plugin replays the run it finds at the end, and prose
  // gives it nothing to copy. The trailing form is still matched as a fallback: a caller can
  // hand over a caption that was written the old way, or a body that happens to end in a tag.
  function hashtagRun(value) {
    const full = String(value || "");
    const leading = full.match(/^(#[^\s#]+(?:\s+#[^\s#]+)*)(?:\s|$)/);
    if (leading) return leading[1];
    const trailing = full.match(/(?:^|\s)(#[^\s#]+(?:\s+#[^\s#]+)*)\s*$/);
    return trailing ? trailing[1] : "";
  }

  // Read the editor as one string plus a map back to its text nodes, so a replayed run can be
  // located by character offset and removed with a DOM Range. `probe` folds NBSP to a space and
  // drops zero-width glue - DraftJS re-renders spacing as it likes, and the replayed copy is
  // usually jammed onto the last tag - while `map` keeps every probe index pointing at the real
  // offset it came from.
  function readEditorText(editor) {
    const nodes = [];
    let raw = "";
    let probe = "";
    const map = [];
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: raw.length });
      for (const character of node.data) {
        if (/[\s\u00a0]/.test(character)) {
          probe += " ";
          map.push(raw.length);
        } else if (!/[\u200b-\u200d\ufeff]/.test(character)) {
          probe += character;
          map.push(raw.length);
        }
        raw += character;
      }
    }
    return { nodes, raw, probe, map };
  }

  // Character span of the extra copies of `run`, in raw offsets, or null when the editor holds
  // a single clean copy. Both layouts are covered: a copy jammed straight onto the first run
  // (what a trailing tag list gets), and a copy appended after the body (what a LEADING tag
  // list would get). Deleting starts right after the last kept character so the glue the
  // replay was jammed on goes with it.
  function replayedRunSpan({ raw, probe, map }, run) {
    if (!run) return null;
    const start = probe.indexOf(run);
    if (start === -1) return null;
    let cursor = start + run.length;
    let end = cursor;
    for (;;) {
      let next = cursor;
      while (next < probe.length && TAG_GLUE.test(probe[next])) next += 1;
      if (probe.slice(next, next + run.length) !== run) break;
      cursor = next + run.length;
      end = cursor;
    }
    if (end > start + run.length) {
      const from = map[start + run.length - 1] + 1;
      const to = end >= probe.length ? raw.length : map[end];
      return to > from ? { from, to } : null;
    }
    // A second copy sitting at the very end, past the body.
    const last = probe.lastIndexOf(run);
    if (last <= start) return null;
    let after = last + run.length;
    while (after < probe.length && TAG_GLUE.test(probe[after])) after += 1;
    if (after < probe.length) return null;
    let before = last;
    while (before > 0 && TAG_GLUE.test(probe[before - 1])) before -= 1;
    if (before <= start + run.length) return null;
    return { from: map[before - 1] + 1, to: raw.length };
  }

  // Delete ONLY the replayed characters. The caption TikTok already accepted is left alone:
  // re-selecting and retyping it is what re-arms the hashtag plugin for another replay.
  function removeReplayedRun(editor, run) {
    const reading = readEditorText(editor);
    const span = replayedRunSpan(reading, run);
    if (!span) return false;
    const locate = (offset) => {
      for (let index = reading.nodes.length - 1; index >= 0; index -= 1) {
        const entry = reading.nodes[index];
        if (offset >= entry.start) {
          return { node: entry.node, offset: Math.min(offset - entry.start, entry.node.data.length) };
        }
      }
      return null;
    };
    const from = locate(span.from);
    const to = locate(span.to);
    if (!from || !to) return false;
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    editor.focus();
    document.execCommand("delete", false);
    return true;
  }

  function composeCaption(caption, hashtags) {
    const originalBody = String(caption || "").trim();
    const embeddedTags = originalBody.match(/#[^\s#]+/g) || [];
    // Keep hashtags in one canonical place. AI/user captions may already contain tags;
    // remove those tokens from the body, merge them with the dedicated list, deduplicate,
    // and let normalizeHashtags enforce the hard five-tag maximum.
    const body = originalBody
      .replace(/#[^\s#]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const tags = normalizeHashtags([...(hashtags || []), ...embeddedTags]);
    const hashtagText = tags.join(" ");
    const bodyLimit = Math.max(0, 2_200 - hashtagText.length - (body && hashtagText ? 1 : 0));
    return [body.slice(0, bodyLimit).trim(), hashtagText].filter(Boolean).join(" ");
  }

  async function fetchMedia(mediaUrl) {
    let blob = null;
    try {
      const response = await fetch(mediaUrl, { cache: "no-store", credentials: "omit" });
      if (response.ok) blob = await response.blob();
    } catch {
      // A TikTok HTTPS page cannot reliably fetch a loopback HTTP asset because Chrome's
      // Local/Private Network Access checks run in the page origin. Fall through to the
      // Extension service worker, whose localhost host permission is the correct fetch scope.
    }
    if (!blob) {
      const payload = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: "blueviral.fetchTikTokMedia", url: mediaUrl }, (result) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          resolve(result);
        });
      });
      if (!payload?.ok || typeof payload.base64 !== "string") {
        throw new Error(payload?.error || "โหลดวิดีโอผ่าน Extension ไม่สำเร็จ");
      }
      const binary = atob(payload.base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      blob = new Blob([bytes], { type: payload.contentType || "video/mp4" });
    }
    if (!blob.size) throw new Error("ไฟล์วิดีโอว่างเปล่า");
    const pathName = new URL(mediaUrl).pathname;
    const extension = /\.(webm|mov|m4v)$/i.exec(pathName)?.[1]?.toLowerCase() || "mp4";
    return new File([blob], `blue-viral-${Date.now()}.${extension}`, {
      type: blob.type || (extension === "mp4" ? "video/mp4" : "video/*"),
    });
  }

  function attachFile(input, file) {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function waitForUploadAccepted() {
    return waitFor(() => {
      const post = document.querySelector(SELECTORS.post);
      const caption = document.querySelector(SELECTORS.caption);
      const preview = document.querySelector('video[src], [data-e2e*="upload" i] video');
      return post || caption || preview;
    }, 120_000, "TikTok ยังไม่รับไฟล์วิดีโอภายในเวลาที่กำหนด");
  }

  async function fillCaption(value) {
    if (!value) return;
    const editor = await waitFor(
      () => document.querySelector(SELECTORS.caption),
      30_000,
      "ไม่พบช่องแคปชัน TikTok",
    );
    editor.focus();
    const normalized = (input) => String(input || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const expected = normalized(value);
    const current = () => normalized(text(editor));
    // A retried command must be idempotent. If TikTok already holds the exact caption,
    // do not type it again.
    if (current() === expected) return expected;

    // Scope the selection to the caption editor. A document-wide selectAll could leave
    // TikTok's previous/default caption in its controlled editor and append our text.
    const selectEditorContents = () => {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    editor.focus();
    selectEditorContents();
    // The caption is pasted ONCE and never retyped. Selecting the editor contents and
    // inserting replaces everything in a single native edit, and execCommand("insertText")
    // already emits the native beforeinput/input sequence TikTok listens for - never dispatch
    // an extra InputEvent, its plugin reads that as another paste.
    if (!document.execCommand("insertText", false, value)) {
      throw new Error("TikTok ไม่ยอมรับการกรอกแคปชัน");
    }
    // The plugin replays the trailing "#..." run a beat later. Clearing the box and pasting
    // the caption again only re-arms it for another replay - that is how five tags kept
    // reaching TikTok as ten - so watch the editor and delete just the replayed characters.
    const run = hashtagRun(value);
    let stable = 0;
    for (let poll = 0; poll < 20; poll += 1) {
      await sleep(300);
      if (run) removeReplayedRun(editor, run);
      if (current() !== expected) {
        stable = 0;
        continue;
      }
      stable += 1;
      // Four quiet polls (~1.2s) after the text matches: long enough for a late replay to
      // show up before the caption is handed to the Post step.
      if (stable >= 4) return expected;
    }
    throw new Error("TikTok วางแคปชันเกินหรือเปลี่ยนข้อความ ระบบจึงหยุดก่อนโพสต์");
  }

  function isOn(control) {
    if (!control) return false;
    if (control.matches?.('input[type="checkbox"]')) return Boolean(control.checked);
    return control.getAttribute("aria-checked") === "true"
      || control.getAttribute("data-state") === "checked"
      || /checked|active|selected|on/i.test(String(control.className || ""));
  }

  function findText(re) {
    return [...document.querySelectorAll("label,span,p,strong,div")]
      .filter((element) => visible(element) && element.children.length <= 3)
      .find((element) => re.test(text(element)));
  }

  function switchIn(container) {
    if (!container) return null;
    return container.matches?.('[role="switch"],input[type="checkbox"],[aria-checked]')
      ? container
      : container.querySelector('[role="switch"],input[type="checkbox"],[aria-checked]');
  }

  async function enableSwitch(control, label) {
    if (!control) throw new Error(`ไม่พบตัวเลือก ${label} ใน TikTok Studio`);
    if (!isOn(control)) {
      control.click();
      await sleep(500);
    }
    if (!isOn(control)) throw new Error(`เปิด ${label} ใน TikTok Studio ไม่สำเร็จ`);
  }

  async function tickDisclosureBox(re, label) {
    const labelNode = findText(re);
    if (!labelNode) throw new Error(`ไม่พบตัวเลือก ${label} ใน TikTok Studio`);
    const row = labelNode.closest("label") || labelNode.closest('[class*="title-line" i]') || labelNode.parentElement;
    let control = row?.querySelector('input[type="checkbox"],[role="checkbox"],[aria-checked]') || null;
    if (!control && row?.previousElementSibling?.matches?.('input[type="checkbox"],[role="checkbox"],[aria-checked]')) {
      control = row.previousElementSibling;
    }
    if (!control) {
      labelNode.click();
      await sleep(400);
      control = row?.querySelector('input[type="checkbox"],[role="checkbox"],[aria-checked]') || null;
    } else if (!isOn(control)) {
      control.click();
      await sleep(400);
    }
    if (!isOn(control)) throw new Error(`เลือก ${label} ใน TikTok Studio ไม่สำเร็จ`);
  }

  async function revealAdvancedSettings() {
    if (document.querySelector('div[data-e2e="aigc_container"],div[data-e2e="disclose_content_container"]')) return;
    const advanced = document.querySelector('div[data-e2e="advanced_settings_container"]');
    const more = advanced?.querySelector(".more-btn")
      || findText(/show more|more options|แสดงเพิ่มเติม|ตัวเลือกเพิ่มเติม/i);
    if (more) {
      (more.closest('button,[role="button"]') || more).click();
      await sleep(700);
    }
  }

  async function applyDisclosure(settings = {}) {
    const aiLabel = Boolean(settings.aiLabel);
    const disclose = Boolean(settings.disclose);
    const yourBrand = Boolean(settings.yourBrand);
    const brandedContent = Boolean(settings.brandedContent);
    if (!aiLabel && !disclose) return [];
    await revealAdvancedSettings();
    const applied = [];
    if (disclose) {
      const disclosureContainer = document.querySelector('div[data-e2e="disclose_content_container"]')
        || findText(/disclose (?:post )?content|เผยแพร่เนื้อหาโพสต์|เปิดเผยเนื้อหา/i)?.parentElement;
      await enableSwitch(switchIn(disclosureContainer), "Content disclosure");
      await sleep(450);
      if (!yourBrand && !brandedContent) throw new Error("Content disclosure ต้องเลือก Your brand หรือ Branded content อย่างน้อยหนึ่งรายการ");
      if (yourBrand) await tickDisclosureBox(/^\s*your brand\s*$|^\s*แบรนด์ของคุณ\s*$/i, "Your brand");
      if (brandedContent) await tickDisclosureBox(/^\s*branded content\s*$|เนื้อหาที่กล่าวถึงแบรนด์|ได้รับการสนับสนุน/i, "Branded content");
      applied.push("disclosure");
    }
    if (aiLabel) {
      const aiContainer = document.querySelector('div[data-e2e="aigc_container"]')
        || findText(/^\s*ai-generated content\s*$|สร้าง.{0,8}ai/i)?.parentElement;
      await enableSwitch(switchIn(aiContainer), "AI-generated content");
      applied.push("ai-label");
    }
    return applied;
  }

  async function waitForEnabledPost(timeoutMs = 90_000) {
    return waitFor(
      () => {
        const button = document.querySelector(SELECTORS.post);
        return enabled(button) ? button : null;
      },
      timeoutMs,
      "ปุ่ม Post ของ TikTok ยังไม่พร้อม",
    );
  }

  async function confirmPostIfShown() {
    const known = /^(post now|post anyway|post|โพสต์เลย|โพสต์ตอนนี้|โพสต์ทันที|โพสต์)$/i;
    const cancel = /^(cancel|back|edit|ยกเลิก|กลับ|แก้ไข)$/i;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const dialog = [...document.querySelectorAll('[role="dialog"], [class*="TUXModal" i]')].find(visible);
      if (!dialog) {
        await sleep(300);
        continue;
      }
      const buttons = [...dialog.querySelectorAll('button,[role="button"]')].filter(enabled);
      const match = buttons.find((button) => known.test(text(button)))
        || buttons.filter((button) => !cancel.test(text(button))).at(-1);
      if (!match) return false;
      match.click();
      return true;
    }
    return false;
  }

  async function verifyPublished() {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (!/\/upload\b/i.test(location.pathname)) return true;
      if (!document.querySelector(SELECTORS.post)) return true;
      const success = [...document.querySelectorAll('[role="alert"], [class*="toast" i]')]
        .some((element) => /published|posted|โพสต์.*สำเร็จ|เผยแพร่.*สำเร็จ/i.test(text(element)));
      if (success) return true;
      await sleep(500);
    }
    return false;
  }

  function localDateTimeParts(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error("เวลาตั้งโพสต์ไม่ถูกต้อง");
    const pad = (part) => String(part).padStart(2, "0");
    return {
      date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
      datetime: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`,
    };
  }

  async function schedulePost(scheduleAt) {
    const parts = localDateTimeParts(scheduleAt);
    const toggle = [...document.querySelectorAll('button,label,[role="button"],[role="switch"]')]
      .find((element) => visible(element) && /schedule|ตั้งเวลา/i.test(text(element)));
    if (!toggle) throw new Error("ไม่พบตัวเลือกตั้งเวลาใน TikTok Studio");
    toggle.click();
    await sleep(700);

    const datetime = document.querySelector('input[type="datetime-local"]');
    const date = document.querySelector('input[type="date"]');
    const time = document.querySelector('input[type="time"]');
    if (datetime) setNativeValue(datetime, parts.datetime);
    else if (date && time) {
      setNativeValue(date, parts.date);
      setNativeValue(time, parts.time);
    } else {
      throw new Error("TikTok เปลี่ยนช่องเลือกวันเวลา กรุณาตั้งเวลาในหน้าอัปโหลดด้วยตนเอง");
    }
    await sleep(500);
    const scheduleButton = [...document.querySelectorAll('button,[role="button"]')]
      .filter(enabled)
      .find((element) => /^(schedule|ตั้งเวลาโพสต์|ตั้งเวลา)$/i.test(text(element)));
    if (!scheduleButton) throw new Error("ปุ่มยืนยันตั้งเวลาของ TikTok ยังไม่พร้อม");
    scheduleButton.click();
    await confirmPostIfShown();
    return true;
  }

  async function publish(input) {
    const finalize = ["prepare", "post", "schedule"].includes(input.finalize)
      ? input.finalize
      : "prepare";
    const file = await fetchMedia(input.mediaUrl);
    const fileInput = await waitFor(
      () => document.querySelector(SELECTORS.file),
      30_000,
      "ไม่พบช่องอัปโหลดไฟล์ TikTok",
    );
    attachFile(fileInput, file);
    await waitForUploadAccepted();
    // TikTok gets exactly the caption the Queue card shows - prose then its hashtags. The
    // DraftJS plugin's replay of the trailing "#" run is undone inside fillCaption instead of
    // being avoided by dropping the tags.
    const submittedCaption = composeCaption(input.caption, input.hashtags);
    await fillCaption(submittedCaption);
    const steps = ["upload", "caption"];
    const disclosure = await applyDisclosure(input.settings || {});
    if (disclosure.length) steps.push(...disclosure);

    if (finalize === "prepare") {
      return { ok: true, prepared: true, posted: false, scheduled: false, steps, submittedCaption, note: "upload prepared — review and finish" };
    }
    if (finalize === "schedule") {
      await schedulePost(input.scheduleAt);
      return { ok: true, prepared: true, posted: false, scheduled: true, steps: [...steps, "schedule"], submittedCaption, note: "scheduled" };
    }

    const postButton = await waitForEnabledPost();
    // The button enabling is not the same as TikTok being ready: clicking the instant it goes
    // live posted too early. Hold 3s, then confirm it is still enabled before committing.
    await sleep(3_000);
    if (!enabled(postButton)) await waitForEnabledPost();
    postButton.click();
    await confirmPostIfShown();
    const posted = await verifyPublished();
    if (!posted) throw new Error("กด Post แล้ว แต่ยังยืนยันไม่ได้ว่า TikTok เผยแพร่สำเร็จ");
    return { ok: true, prepared: true, posted: true, scheduled: false, steps: [...steps, "post"], submittedCaption, note: "posted to TikTok" };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== MESSAGE_TYPE) return;
    // Manifest injection and fallback executeScript can overlap while the page starts.
    // A DOM lock is visible to every isolated listener, so only one can fill this page.
    const pageRoot = document.documentElement;
    if (pageRoot?.hasAttribute(PAGE_LOCK_ATTRIBUTE)) return;
    const lockToken = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    pageRoot?.setAttribute(PAGE_LOCK_ATTRIBUTE, lockToken);
    publish(message)
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "TikTok Web publish failed",
      }))
      .finally(() => {
        if (pageRoot?.getAttribute(PAGE_LOCK_ATTRIBUTE) === lockToken) {
          pageRoot.removeAttribute(PAGE_LOCK_ATTRIBUTE);
        }
      });
    return true;
  });
})();
