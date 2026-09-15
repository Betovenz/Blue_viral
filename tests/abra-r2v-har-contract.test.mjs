import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

test("redacted HAR fixture maps Storyboard lineage to the Abra R2V endpoint", () => {
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/flow-abra-r2v-redacted.json", import.meta.url), "utf8"));
  const request = fixture.request.body.requests[0];
  assert.equal(fixture.request.path, "/v1/video:batchAsyncGenerateVideoReferenceImages");
  assert.equal(request.videoModelKey, "abra_r2v_10s");
  assert.equal(request.aspectRatio, "VIDEO_ASPECT_RATIO_PORTRAIT");
  assert.deepEqual(request.referenceImages, [{
    mediaId: "fixture-storyboard-media-id",
    imageUsageType: "IMAGE_USAGE_TYPE_ASSET",
  }]);
  assert.equal(fixture.request.body.useV2ModelConfig, true);
  assert.equal(fixture.pollPath, "/v1/video:batchCheckAsyncVideoGenerationStatus");
  assert.equal(fixture.response.videoGenerationMode, "VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO");
});

test("runtime Abra path has no T2V/Start Image fallback", () => {
  const adapter = fs.readFileSync(new URL("../bridge/flow-direct-adapter.py", import.meta.url), "utf8");
  const engine = fs.readFileSync(new URL("../bridge/flow-engine.mjs", import.meta.url), "utf8");
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  const r2v = adapter.slice(adapter.indexOf("async def start_abra_reference_video"), adapter.indexOf("async def poll_abra_reference_video"));
  assert.match(r2v, /video:batchAsyncGenerateVideoReferenceImages/);
  assert.match(r2v, /"referenceImages": \[\{/);
  assert.match(r2v, /"imageUsageType": "IMAGE_USAGE_TYPE_ASSET"/);
  assert.doesNotMatch(r2v, /batchAsyncGenerateVideoStartImage|batchAsyncGenerateVideoText/);
  // Video generation moved off the REST adapter onto Flow's batchexecute RPC, minted and posted
  // inside the Flow page (tests/flow-batchexecute.test.mjs). The engine no longer names the REST
  // video operations at all; the adapter keeps them only for the image path's shared client.
  assert.doesNotMatch(engine, /operation:\s*"start_reference_video"|operation:\s*"poll_reference_video"/);
  assert.match(engine, /extensionCommand\("flowVideoSubmit"/);
  assert.match(runner, /VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO/);
  assert.match(runner, /sceneVideo\.referenceImageIds\?\.includes\(image\.mediaId\)/);
});

test("packaged Flow media runtime exposes the transport/session/poll primitives used by R2V", () => {
  const probe = path.resolve(import.meta.dirname, "flow-media-runtime-contract-probe.py");
  const localPython = path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", "Python311", "python.exe");
  const candidates = [
    ...(fs.existsSync(localPython) ? [[localPython, [probe]]] : []),
    ["py", ["-3.11", probe]],
    ["python", [probe]],
  ];
  let completed;
  for (const [command, args] of candidates) {
    const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
    if (!result.error && result.status === 0) { completed = result; break; }
  }
  assert.ok(completed, "Python 3.11 must inspect the packaged Flow media runtime");
  const runtime = JSON.parse(completed.stdout);
  assert.equal(runtime.imageEndpoint, true);
  assert.equal(runtime.imageInputs, true);
  assert.equal(runtime.imageModelName, true);
  assert.equal(runtime.hasHttpTransport, true);
  assert.equal(runtime.hasVideoPoll, true);
  assert.equal(runtime.hasClientContext, true);
  assert.equal(runtime.clientContextThreePositional, true);
  assert.equal(runtime.clientContextTierKeywordOnly, true);
  assert.match(runtime.clientContextSignature, /\*, tier/);
  assert.equal(runtime.hasPortraitAspect, true);
});
