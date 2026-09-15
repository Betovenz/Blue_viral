// Taps the final Post button and waits — port of BKode_tiktok_ADB's flows/postPublishFlow.js.
// Success confirmation is a fixed wait after the tap (matching the reference exactly — it
// does NOT watch for a success toast either, just sleeps postPublishWaitAfterTapMs then
// assumes done).
import { sleep, isStopRequested } from "../adb-exec.mjs";
import { runMappedAction } from "../action-runner.mjs";

// Identified by the app's own Thai label only — no fixed coordinate (screens differ in size,
// and a tapRatio step reports success whatever it hits) and no obfuscated per-build id (st6).
const TAP_POST_ACTION = {
  type: "firstSuccess",
  actions: [
    { type: "ui2TapAny", selectors: [
      { text: "โพสต์", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAny", selectors: [
      { text: "โพสต์", className: "android.widget.Button", clickable: true, enabled: true },
    ] },
    { type: "xmlTapAncestorOfAny", selectors: [{ text: "โพสต์", enabled: true }] },
  ],
};

// No Back press between the caption and the Post button. The reference sent one to close the
// keyboard, but on the devices in use Back leaves the caption screen instead, and the Post
// button is then not there to tap. The caption step ends with the field verified; the Post
// button is reachable straight from that state, keyboard or not.
export async function postPublishFlow(deviceId, { waitAfterTapMs = 10_000, log = () => {} } = {}) {
  await sleep(500);
  log("Post: กดโพสต์");
  if (!(await runMappedAction(deviceId, TAP_POST_ACTION))) throw new Error("post-publish: could not find the Post button");
  const deadline = Date.now() + waitAfterTapMs;
  while (Date.now() < deadline) {
    if (isStopRequested(deviceId)) return false;
    await sleep(500);
  }
  log("Post: ส่งโพสต์แล้ว");
  return true;
}
