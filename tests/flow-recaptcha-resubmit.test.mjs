import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const engine = await readFile(new URL("../bridge/flow-engine.mjs", import.meta.url), "utf8");

function loadMatcher(source) {
  const body = source.match(/function isRecaptchaRejection[\s\S]*?\n}/);
  assert.ok(body, "isRecaptchaRejection must exist");
  return eval(`(${body[0].replace("function isRecaptchaRejection", "function f")})`);
}

test("a reCAPTCHA rejection is recognised, other 403s are not", () => {
  const isRecaptchaRejection = loadMatcher(engine);
  // The exact body Flow returned on 2 of 10 parallel video submits.
  assert.equal(isRecaptchaRejection('HTTP 403: {\n "error": {\n "code": 403,\n "message": "reCAPTCHA evaluation failed"'), true);
  assert.equal(isRecaptchaRejection("reCAPTCHA assessment failed"), true);
  // A bare 403 can mean a revoked session or a blocked project, where resubmitting could
  // double-bill - those must NOT take the safe-resubmit path.
  assert.equal(isRecaptchaRejection("HTTP 403: permission denied for project"), false);
  assert.equal(isRecaptchaRejection("HTTP 401: unauthorized"), false);
  assert.equal(isRecaptchaRejection("HTTP 429 rate limit"), false);
  assert.equal(isRecaptchaRejection("Direct Flow attempt outcome is unconfirmed"), false);
  assert.equal(isRecaptchaRejection(""), false);
  // Not a status code, just a number that contains 403.
  assert.equal(isRecaptchaRejection("recaptcha token 14030 expired"), false);
});

test("the reCAPTCHA branch is checked before the resubmit-blocked guard", () => {
  // Ordering is the whole fix: directAttemptStarted is already true when Flow answers 403 at the
  // captcha gate, so if the guard came first it would report "resubmit is blocked" and the
  // refresh-and-retry written for this case would be unreachable.
  const recaptchaAt = engine.indexOf("} else if (isRecaptchaRejection(message)) {");
  const blockedAt = engine.indexOf("Direct Flow attempt outcome is unconfirmed");
  assert.ok(recaptchaAt > 0 && blockedAt > 0);
  assert.ok(recaptchaAt < blockedAt, "isRecaptchaRejection must be evaluated first");
  // An accepted checkpoint means a generation already exists; that must still win over this.
  const acceptedAt = engine.indexOf("Accepted Flow generation must be reconciled before resubmit");
  assert.ok(acceptedAt > 0 && acceptedAt < recaptchaAt, "accepted-checkpoint guard stays ahead");
});

test("a definitive video failure resubmits with a different seed", () => {
  // Flow's audio-generation failure comes back as a definitive MEDIA_GENERATION_STATUS_FAILED.
  // Resubmitting the identical prompt + start image + seed reproduces it every time, so the
  // in-room retries and then whole fresh rooms were all spent on the same refused request.
  // Anchor on the branch CONDITION, not on any mention of the status - a comment elsewhere
  // that names it would otherwise slice from the wrong place.
  const branchStart = engine.indexOf("if (acceptedCheckpoint && /MEDIA_GENERATION_STATUS_FAILED/");
  assert.ok(branchStart > 0, "the definitive-failure branch must exist");
  const branch = engine.slice(branchStart);
  const rotate = branch.indexOf('if (mediaType === "video") resubmitSeed =');
  const rerun = branch.indexOf("raw = await execute();");
  assert.ok(rotate > 0, "the video seed must be rotated before the resubmit");
  assert.ok(rotate < rerun, "the new seed must be set BEFORE re-executing");
  // Images keep the runner's pinned seed.
  assert.ok(!/if \(mediaType === "image"\) resubmitSeed/.test(engine));
  // And the payload has to actually read the override.
  assert.match(engine, /seed: resubmitSeed \?\? \(Number\.isInteger/);
});

test("the audio failure preference is overridable rather than hard-coded", async () => {
  const adapter = await readFile(new URL("../bridge/flow-direct-adapter.py", import.meta.url), "utf8");
  assert.match(adapter, /BLUE_VIRAL_FLOW_AUDIO_FAILURE_PREFERENCE/);
  assert.match(adapter, /"audioFailurePreference": AUDIO_FAILURE_PREFERENCE/);
  // The default must not change silently: an invalid enum would fail every video request.
  assert.match(adapter, /or "BLOCK_SILENCED_VIDEOS"/);
});
