// Sponsored-clip detection on the For You feed. An ad carries TikTok's "สนับสนุน" (Sponsored)
// button in the bottom-left caption block - confirmed on a live scan (a Shopee ad: Button
// text "สนับสนุน", plus "ติดตั้งเลย"/"ดาวน์โหลด" CTAs). The "profile" behind that clip is a
// brand page, so F1 must not open it or follow it; the right move is to swipe straight past.
//
// Text-only selectors on purpose: the button's resource id (i76 on this build) is obfuscated
// and changes between TikTok builds, the label does not.
import { ui2ExistsAny } from "./ui2.mjs";
import { swipeRatio } from "./device-gestures.mjs";
import { sleep, isStopRequested } from "./adb-exec.mjs";

const SPONSORED_SELECTORS = [
  { text: "สนับสนุน", className: "android.widget.Button" },
  { text: "Sponsored", className: "android.widget.Button" },
];

// How many ads in a row we are willing to skip before giving the clip back to the caller. A
// feed occasionally serves several ads back to back; unbounded skipping would look like a hang.
const MAX_CONSECUTIVE_ADS = 5;

export async function isSponsoredClip(deviceId) {
  // Short timeout: this runs on every clip, and a real clip simply has no such button.
  return ui2ExistsAny(deviceId, SPONSORED_SELECTORS, { timeoutMs: 700 });
}

/**
 * Swipes past sponsored clips until a normal clip is on screen (or the cap is hit).
 * @returns number of ads skipped
 */
export async function skipSponsoredClips(deviceId, { log = () => {}, settleMs = 900 } = {}) {
  let skipped = 0;
  while (skipped < MAX_CONSECUTIVE_ADS) {
    if (isStopRequested(deviceId)) break;
    if (!(await isSponsoredClip(deviceId))) break;
    skipped += 1;
    log(`Feed: เจอคลิปโฆษณา (สนับสนุน) — เลื่อนหนี (${skipped})`);
    await swipeRatio(deviceId, 0.5, 0.78, 0.5, 0.24, 300).catch(() => {});
    await sleep(settleMs);
  }
  return skipped;
}
