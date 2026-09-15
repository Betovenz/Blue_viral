import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { advanceStepRetry, MAX_RETRIES_PER_STEP } from "../lib/pipeline/retry-policy.mjs";

test(`retry boundary is 0..${MAX_RETRIES_PER_STEP} and never one more`, () => {
  assert.equal(MAX_RETRIES_PER_STEP, 10);
  let runtime = {};
  for (let expected = 1; expected <= MAX_RETRIES_PER_STEP; expected += 1) {
    runtime = advanceStepRetry(runtime, "scene.1.video", `t${expected}`);
    assert.equal(runtime.retryCounts["scene.1.video"], expected);
  }
  assert.throws(() => advanceStepRetry(runtime, "scene.1.video", "t_over"), {
    code: "RETRY_LIMIT_REACHED",
    message: `Retry limit reached (${MAX_RETRIES_PER_STEP}/${MAX_RETRIES_PER_STEP})`,
  });
});

test("retry counts survive restart JSON and remain isolated by exact logical step", () => {
  const first = advanceStepRetry({}, "scene.1.storyboard", "t1");
  const restarted = JSON.parse(JSON.stringify(first));
  const second = advanceStepRetry(restarted, "scene.2.storyboard", "t2");
  assert.deepEqual(second.retryCounts, {
    "scene.1.storyboard": 1,
    "scene.2.storyboard": 1,
  });
});

test("accepted image and R2V checkpoints are polled before any resubmit and merge reuses clips", () => {
  const engine = fs.readFileSync(new URL("../bridge/flow-engine.mjs", import.meta.url), "utf8");
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  const execution = fs.readFileSync(new URL("../lib/data/execution.ts", import.meta.url), "utf8");
  const queue = fs.readFileSync(new URL("../lib/data/queue.ts", import.meta.url), "utf8");
  // Video: an accepted submit is only ever polled (pollVideoInFlowPage), never resubmitted -
  // the checkpoint check precedes the flowVideoSubmit command.
  assert.ok(engine.indexOf("if (!acceptedCheckpoint) {") < engine.indexOf('extensionCommand("flowVideoSubmit"'));
  assert.match(engine, /return pollVideoInFlowPage\(acceptedCheckpoint\);/);
  // Image: an accepted checkpoint is polled (pollImageInFlow) before any new generateImage submit.
  assert.ok(engine.indexOf("if (acceptedCheckpoint) return pollImageInFlow(session, acceptedCheckpoint);") < engine.indexOf("const accepted = await generateImage({"));
  assert.match(engine, /pollImageResult\(\{ cookieHeader: session\.cookieHeader, checkpoint, signal: context\.signal \}\)/);
  assert.match(engine, /acceptedCheckpoint\.mediaUrl/);
  assert.match(runner, /type:\s*"scene\.video\.accepted"/);
  assert.match(runner, /acceptedCheckpoint:\s*scene\.recovery\?\.pendingMediaName/);
  assert.match(execution, /pendingMediaName/);
  assert.match(engine, /for \(let attempt = 0; attempt <= 3; attempt \+= 1\)/);
  assert.match(engine, /provider resubmit is blocked/);
  assert.match(runner, /type:\s*"character\.accepted"/);
  assert.match(runner, /type:\s*"scene\.image\.accepted"/);
  assert.match(runner, /acceptedCheckpoint:\s*acceptedImageCheckpoint/);
  assert.match(runner, /const STORYBOARD_GENERATION_ATTEMPTS = 3/);
  assert.match(runner, /generateStoryboardMedia/);
  assert.match(runner, /type:\s*"scene\.image\.retrying"/);
  assert.match(runner, /FLOW_STORYBOARD_NO_RESULT/);
  assert.match(engine, /allowUncheckpointedImageResubmit/);
  assert.match(engine, /storyboardResubmitAllowed = true/);
  // Retry retains accepted provider state so an acknowledged image/video is
  // reconciled rather than submitted and billed a second time.
  assert.match(queue, /RUNTIME_RETRY_RESET_KEYS/);
  assert.doesNotMatch(queue, /DELETE FROM results WHERE queue_item_id=\? AND status != 'completed'/);
  assert.match(runner, /let sceneVideo = recoveredVideo/);
  assert.match(runner, /mergeSceneVideos\(clips/);
  assert.match(runner, /plan\.runtime\?\.finalMerge/);
  assert.match(runner, /recoveredFinalFile/);
  assert.match(runner, /type:\s*"queue\.merge\.completed"/);
  assert.match(execution, /finalMerge/);
  assert.match(queue, /AND updated_at=\?/);
});

test("failure checkpoints cover the shared Character, Storyboards, video polls/downloads, and local merge", () => {
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  assert.match(runner, /context\.currentStep = "character\.generate"/);
  assert.match(runner, /context\.currentStep = `scene\.\$\{scene\.sceneNumber\}\.storyboard`/);
  assert.match(runner, /context\.currentStep = `scene\.\$\{scene\.sceneNumber\}\.video`/);
  assert.match(runner, /context\.currentStep = "final\.merge"/);
  assert.match(runner, /scene\.recovery\?\.imageMediaId/);
  assert.match(runner, /scene\.recovery\?\.videoMediaId/);
  assert.match(runner, /characterRecovery\.characterGeneratedMediaId/);
  assert.match(runner, /characterRecovery\.characterAcceptedMediaId/);
});

test("two-scene acceptance is exactly three images, two videos and one ordered merge", () => {
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  const queue = fs.readFileSync(new URL("../lib/data/queue.ts", import.meta.url), "utf8");
  assert.match(runner, /imageArtifactIds\.size !== plan\.scenes\.length \+ 1/);
  assert.doesNotMatch(runner, /characterArtifactIds/);
  assert.match(runner, /clips\.length !== plan\.scenes\.length/);
  assert.match(runner, /mergeSceneVideos\(clips/);
  assert.match(queue, /characterSeed:\s*identitySeed/);
  assert.match(queue, /sharedCharacterWorkflowVersion:\s*provider === "grok" \? null : 3/);
  assert.match(queue, /storyboardSeed:\s*\(identitySeed \+ 10_000 \+ sceneNumber\)/);
  assert.match(queue, /videoSeed:\s*\(identitySeed \+ 20_000 \+ sceneNumber\)/);
});
