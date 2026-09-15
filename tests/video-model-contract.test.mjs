import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  NEW_PROJECT_VIDEO_MODEL,
  VIDEO_MODELS,
  assertStoryboardVideoCompatibility,
  resolveVideoConfig,
} from "../lib/pipeline/video-models.js";
import { assertFlowImageModel, FLOW_IMAGE_CREDIT_COST, FLOW_IMAGE_MODEL } from "../lib/pipeline/flow-image-model.js";

test("all Google Flow Character and Storyboard images are free NARWHAL generations", () => {
  assert.equal(FLOW_IMAGE_MODEL, "NARWHAL");
  assert.equal(FLOW_IMAGE_CREDIT_COST, 0);
  assert.equal(assertFlowImageModel(), "NARWHAL");
  assert.equal(assertFlowImageModel("NARWHAL"), "NARWHAL");
  assert.throws(() => assertFlowImageModel("IMAGEN_3"), /requires NARWHAL/);
});

test("new projects default to Abra R2V 10s while missing persisted model migrates as legacy Veo 8s", () => {
  assert.equal(NEW_PROJECT_VIDEO_MODEL, VIDEO_MODELS.ABRA_10S);
  assert.deepEqual(resolveVideoConfig({}, { missingModel: NEW_PROJECT_VIDEO_MODEL }), {
    videoModel: "abra_r2v_10s", durationSeconds: 10,
  });
  assert.deepEqual(resolveVideoConfig({}), {
    videoModel: "veo_3_1_i2v_lite", durationSeconds: 8,
  });
});

test("video model allowlist and fixed duration mismatch fail closed", () => {
  assert.deepEqual(resolveVideoConfig({ videoModel: "abra_r2v_10s", sceneDurationSec: 10 }), {
    videoModel: "abra_r2v_10s", durationSeconds: 10,
  });
  assert.deepEqual(resolveVideoConfig({ videoModel: "abra_t2v_10s", sceneDurationSec: 10 }), {
    videoModel: "abra_r2v_10s", durationSeconds: 10,
  });
  assert.throws(() => resolveVideoConfig({ videoModel: "abra_r2v_10s", durationSeconds: 8 }), { code: "VIDEO_MODEL_DURATION_MISMATCH" });
  assert.throws(() => resolveVideoConfig({ videoModel: "unknown-model" }), { code: "VIDEO_MODEL_INVALID" });
});

test("Abra R2V accepts the required Storyboard reference and preserves ten seconds", () => {
  assert.deepEqual(assertStoryboardVideoCompatibility({ videoModel: "abra_r2v_10s", durationSeconds: 10 }), {
    videoModel: "abra_r2v_10s", durationSeconds: 10,
  });
  assert.deepEqual(assertStoryboardVideoCompatibility({ videoModel: "abra_t2v_10s", durationSeconds: 10 }), {
    videoModel: "abra_r2v_10s", durationSeconds: 10,
  });
  assert.deepEqual(assertStoryboardVideoCompatibility({ videoModel: "veo_3_1_i2v_lite", durationSeconds: 8 }), {
    videoModel: "veo_3_1_i2v_lite", durationSeconds: 8,
  });
});

test("every invalid model contract leaves the queue unclaimed", () => {
  const queueSource = fs.readFileSync(new URL("../lib/data/queue.ts", import.meta.url), "utf8");
  const gateIndex = queueSource.indexOf("assertStoryboardVideoCompatibility(candidateContract)");
  const claimIndex = queueSource.indexOf("SET status = 'processing'");
  assert.ok(gateIndex >= 0 && claimIndex > gateIndex, "model gate must execute before the atomic claim SQL");
  for (const contract of [
    { videoModel: "abra_r2v_10s", durationSeconds: 8 },
    { videoModel: "unknown-model", durationSeconds: 8 },
  ]) {
    const queue = { status: "queued" };
    try {
      const resolved = resolveVideoConfig(contract);
      assertStoryboardVideoCompatibility(resolved);
      queue.status = "processing";
    } catch {}
    assert.equal(queue.status, "queued");
  }
});

test("main queue and release preflight support Google Flow and Grok rows", () => {
  const queue = fs.readFileSync(new URL("../lib/data/queue.ts", import.meta.url), "utf8");
  const queueRoute = fs.readFileSync(new URL("../app/api/queue/route.ts", import.meta.url), "utf8");
  const autoplay = fs.readFileSync(new URL("../app/api/autoplay/route.ts", import.meta.url), "utf8");
  assert.match(queue, /QUEUE_PROVIDERS = \["google-flow", "grok"\]/);
  assert.match(queue, /provider IN \('google-flow','grok'\)/);
  assert.match(queue, /item\.provider !== "google-flow" && item\.provider !== "grok"/);
  assert.match(queueRoute, /payload\.provider === "grok"/);
  assert.match(queueRoute, /PROVIDER_OUT_OF_SCOPE/);
  assert.match(autoplay, /payload\.provider === "grok"/);
});

test("runtime payload, checkpoint identity, aggregate metadata and API validation carry the exact model", () => {
  const engine = fs.readFileSync(new URL("../bridge/flow-engine.mjs", import.meta.url), "utf8");
  const adapter = fs.readFileSync(new URL("../bridge/flow-direct-adapter.py", import.meta.url), "utf8");
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  const queue = fs.readFileSync(new URL("../lib/data/queue.ts", import.meta.url), "utf8");
  const execution = fs.readFileSync(new URL("../lib/data/execution.ts", import.meta.url), "utf8");
  const createRoute = fs.readFileSync(new URL("../app/api/projects/route.ts", import.meta.url), "utf8");
  // The exact selected model is what the Extension submits to Flow (batchexecute) and what the
  // checkpoint records; the retired REST payload's videoModelName is gone with the Python path.
  assert.match(engine, /prompt, mediaId: input\.startImageMediaId, videoModel: video\.videoModel, mode,/);
  assert.match(engine, /videoModel: video\.videoModel,\s*\n\s*videoGenerationMode:/);
  assert.match(adapter, /reference\.video_model_value = lambda _value: requested_video_model/);
  assert.match(runner, /scene\.recovery\?\.videoModel === videoConfig\.videoModel/);
  assert.match(runner, /Number\.isFinite\(Number\(scene\.recovery\?\.durationSeconds\)\)/);
  assert.match(runner, /actualClipDurations\.reduce\(\(sum, duration\) => sum \+ duration, 0\)/);
  assert.doesNotMatch(runner, /Scene video durations do not match the selected model/);
  assert.doesNotMatch(runner, /clips\.length\s*\*\s*8/);
  assert.match(queue, /videoContractVersion:\s*1/);
  assert.match(execution, /videoModel/);
  assert.match(execution, /actualDurationSeconds/);
  assert.match(createRoute, /VIDEO_MODEL_INVALID/);
  assert.match(createRoute, /VIDEO_MODEL_DURATION_MISMATCH/);
});

test("the obsolete T2V key remains only as a backwards-compatibility alias", () => {
  const contract = fs.readFileSync(new URL("../lib/pipeline/video-models.js", import.meta.url), "utf8");
  const createUi = fs.readFileSync(new URL("../app/create-project/create-project-client.tsx", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../drizzle/0003_robust_norrin_radd.sql", import.meta.url), "utf8");
  assert.match(contract, /abra_t2v_10s:\s*VIDEO_MODELS\.ABRA_10S/);
  assert.match(contract, /ABRA_10S:\s*"abra_r2v_10s"/);
  assert.match(createUi, /Omni Flash \$\{variant\.seconds\}s/);
  assert.doesNotMatch(createUi, />Abra T2V 10s/);
  assert.match(migration, /abra_t2v_10s/);
  assert.match(migration, /abra_r2v_10s/);
});
