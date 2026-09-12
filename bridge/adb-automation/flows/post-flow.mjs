// Top-level "post one video" orchestrator — port of BKode_tiktok_ADB's flows/postFlow.js's
// pipeline order: pick-media -> cleanup -> vpn -> push-media -> open-tiktok -> post-media ->
// caption -> publish -> post-cleanup. Blue Viral's pick-media step is a download from
// Results (media-source.mjs) instead of a local-folder scan.
import { home } from "../device-gestures.mjs";
import { sleep } from "../adb-exec.mjs";
import { cleanupDevice } from "./cleanup.mjs";
import { rotateVpn } from "./vpn.mjs";
import { forceStopTikTok, openTikTok } from "../tiktok-app.mjs";
import { postMediaFlow } from "./post-media.mjs";
import { postCaptionFlow } from "./post-caption.mjs";
import { postPublishFlow } from "./post-publish.mjs";
import { pushMediaToDevice, cleanupPushedMedia } from "../media-push.mjs";
import { cleanupLocalTempFile } from "../media-source.mjs";
import { appendPostHistory } from "../../adb-post-store.mjs";

// Per explicit user request: pick up to 5 random hashtag lines per post (not just one), never
// more than 5 even if the pool has fewer/more lines — shuffle-and-slice instead of picking one
// index at a time, so the 5 picks don't repeat within the same post.
function pickLines(pool, count) {
  const lines = String(pool || "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return [];
  const shuffled = [...lines].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, lines.length));
}

// media: { id, title, localFilePath } from resolveAndDownloadMedia(). cfg: mapped
// DeviceSettings (see ../../config-map.mjs) — only postCaptionText / postReturnWaitMs /
// remoteDir are read here.
// Marks the Result as posted in the app, exactly as the TikTok Web page does after its own
// successful publish (PATCH /api/results?id=...). Without this an ADB post left the Result
// looking un-posted everywhere outside the ADB page's own history file, so Results kept
// offering it and distribution kept handing it out.
//
// Best-effort on purpose: the video IS already on TikTok by the time this runs, so a failure
// to record that must not turn a successful post into a failed one.
async function markResultPosted(appBaseUrl, resultId, log) {
  if (!appBaseUrl || !resultId) return;
  try {
    const response = await fetch(`${appBaseUrl.replace(/\/$/, "")}/api/results?id=${encodeURIComponent(resultId)}`, {
      method: "PATCH",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) log(`Post: บันทึกสถานะ "โพสต์แล้ว" ไม่สำเร็จ (HTTP ${response.status})`);
  } catch (error) {
    log(`Post: บันทึกสถานะ "โพสต์แล้ว" ไม่สำเร็จ — ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function postFlow(deviceId, media, cfg = {}, { log = () => {} } = {}) {
  let remotePath;
  try {
    log(`Post: เริ่มโพสต์ "${media.title}"`);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await cleanupDevice(deviceId);
      // Reference (postFlow.js) rotates VPN between cleanup and push-media for every post, not
      // just F1/F2 rounds — rotateVpn() already skips gracefully if Windscribe isn't installed.
      await rotateVpn(deviceId, { log }).catch(() => {});
      if (!remotePath) {
        log("Post: ผลัก (push) ไฟล์ไปที่เครื่อง");
        remotePath = await pushMediaToDevice(deviceId, media.localFilePath, cfg.postRemoteDir);
      }
      log("Post: เปิด TikTok");
      const opened = await openTikTok(deviceId, {
        onRecovery: (message) => log(`Post: ${message}`),
      });
      if (!opened) {
        await forceStopTikTok(deviceId);
        if (attempt < 2) {
          log("Post: เปิด TikTok ไม่สำเร็จ — force-stop แล้วเริ่ม Flow ใหม่ (2/2)");
          continue;
        }
        throw new Error("post-flow: TikTok did not open after restarting the flow");
      }
      // Reference waits an extra settle delay (delayLong, ~1.3-1.5s) after TikTok comes to the
      // foreground before tapping anything — the UI isn't fully laid out the instant the window
      // reports foregrounded.
      await sleep(Math.max(500, Number(cfg.delayLong) || 1_500));
      await postMediaFlow(deviceId, { log });
      const hashtags = pickLines(cfg.captionPool, 5);
      if (hashtags.length) log(`Post: แฮชแท็ก (${hashtags.length}/5) = ${hashtags.join(" ")}`);
      await postCaptionFlow(deviceId, hashtags.join(" "), { log });
      await postPublishFlow(deviceId, { waitAfterTapMs: cfg.postPublishWaitAfterTapMs, log });
      log(`Post: โพสต์ "${media.title}" สำเร็จ`);
      // Records this file as "posted" for this device, so a later "กระจายงาน" run excludes it
      // via the used-media history — the seam that mechanism was built for, now real.
      if (media.id) appendPostHistory({ deviceId, fileName: media.id, status: "success" });
      await markResultPosted(cfg.appBaseUrl, media.id, log);
      return { status: "success", title: media.title };
    }
    throw new Error("post-flow: TikTok flow restart exhausted");
  } catch (error) {
    log(`Post: ล้มเหลว — ${error instanceof Error ? error.message : String(error)}`);
    // appendPostHistory is synchronous (plain fs writes) — guard with try/catch, not .catch().
    if (media.id) { try { appendPostHistory({ deviceId, fileName: media.id, status: "failed" }); } catch { /* best-effort */ } }
    throw error;
  } finally {
    await cleanupPushedMedia(deviceId, remotePath);
    await cleanupLocalTempFile(media.localFilePath, media.cacheKey);
    await home(deviceId).catch(() => {});
  }
}
