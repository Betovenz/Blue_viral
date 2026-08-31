(() => {
  if (globalThis.__blueViralTikTokPublisher) return;
  globalThis.__blueViralTikTokPublisher = true;

  const MESSAGE_TYPE = "blueviral.tiktok.publish";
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

  function composeCaption(caption, hashtags) {
    const body = String(caption || "").trim();
    const bodyTags = new Set((body.match(/#[^\s#]+/g) || []).map((tag) => tag.slice(1).toLocaleLowerCase()));
    const tags = normalizeHashtags(hashtags).filter((tag) => !bodyTags.has(tag.slice(1).toLocaleLowerCase()));
    return [body, tags.join(" ")].filter(Boolean).join(" ").slice(0, 2_200);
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
    document.execCommand("selectAll", false);
    document.execCommand("insertText", false, value);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    await sleep(600);
    const current = text(editor);
    if (value && !current.includes(value.slice(0, Math.min(12, value.length)))) {
      throw new Error("TikTok ไม่ยอมรับแคปชัน กรุณาตรวจหน้าอัปโหลดแล้วกรอกด้วยตนเอง");
    }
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
    await fillCaption(composeCaption(input.caption, input.hashtags));
    const steps = ["upload", "caption"];
    const disclosure = await applyDisclosure(input.settings || {});
    if (disclosure.length) steps.push(...disclosure);

    if (finalize === "prepare") {
      return { ok: true, prepared: true, posted: false, scheduled: false, steps, note: "upload prepared — review and finish" };
    }
    if (finalize === "schedule") {
      await schedulePost(input.scheduleAt);
      return { ok: true, prepared: true, posted: false, scheduled: true, steps: [...steps, "schedule"], note: "scheduled" };
    }

    const postButton = await waitForEnabledPost();
    postButton.click();
    await confirmPostIfShown();
    const posted = await verifyPublished();
    if (!posted) throw new Error("กด Post แล้ว แต่ยังยืนยันไม่ได้ว่า TikTok เผยแพร่สำเร็จ");
    return { ok: true, prepared: true, posted: true, scheduled: false, steps: [...steps, "post"], note: "posted to TikTok" };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== MESSAGE_TYPE) return;
    publish(message)
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "TikTok Web publish failed",
      }));
    return true;
  });
})();
