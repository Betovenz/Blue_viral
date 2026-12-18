import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { after, before } from "node:test";
import { isDurationWithinTolerance, isPlayableDuration, mergeSceneVideos, mp4DurationSeconds } from "../bridge/flow-engine.mjs";

const mediaCoreJs = "C:/Users/Blue/Documents/AutoGT Pro/lib/media-core/media-core.js";
const mediaCoreWasm = "C:/Users/Blue/Documents/AutoGT Pro/lib/media-core/media-core.wasm";
let tempDir;
const fixtures = {};

async function fixtureCore() {
  const mod = await import(pathToFileURL(mediaCoreJs).href);
  const payload = Buffer.from(JSON.stringify({ wasmURL: mediaCoreWasm, workerURL: "" })).toString("base64");
  return mod.default({ mainScriptUrlOrBlob: `${mediaCoreJs}#${payload}` });
}

function generateFixture(core, name, duration, color, withAudio) {
  const output = `/${name}.mp4`;
  const args = ["-f", "lavfi", "-i", `color=c=${color}:s=90x160:r=10:d=${duration}`];
  if (withAudio) args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=44100:duration=${duration}`);
  args.push("-t", String(duration), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (withAudio) args.push("-c:a", "aac", "-shortest"); else args.push("-an");
  args.push("-movflags", "+faststart", output);
  core.setTimeout?.(180_000);
  core.exec(...args);
  const code = core.ret;
  core.reset();
  if (code !== 0) throw new Error(`fixture ffmpeg failed (${code})`);
  const localFile = path.join(tempDir, `${name}.mp4`);
  fs.writeFileSync(localFile, Buffer.from(core.FS.readFile(output)));
  core.FS.unlink(output);
  return localFile;
}

before(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "blue-viral-merge-"));
  const core = await fixtureCore();
  fixtures.abraA = generateFixture(core, "abra-a", 10, "red", true);
  fixtures.abraB = generateFixture(core, "abra-b", 10, "blue", false);
  fixtures.veoA = generateFixture(core, "veo-a", 8, "green", true);
  fixtures.veoB = generateFixture(core, "veo-b", 8, "yellow", false);
});

after(async () => { if (tempDir) await rm(tempDir, { recursive: true, force: true }); });

test("merges two ordered Abra 10s fixtures into a playable ~20s H.264/AAC MP4 and synthesizes silence", { timeout: 360_000 }, async () => {
  const result = await mergeSceneVideos([
    { localFile: fixtures.abraA, durationSeconds: 10, sceneNumber: 2 },
    { localFile: fixtures.abraB, durationSeconds: 10, sceneNumber: 1 },
  ], "merge-abra", tempDir, "http://127.0.0.1:8787", { videoModel: "abra_r2v_10s", sceneDurationSeconds: 10 });
  assert.deepEqual(result.sceneOrder, [2, 1]);
  assert.equal(result.synthesizedSilentAudio, true);
  assert.equal(result.videoCodec, "h264");
  assert.equal(result.audioCodec, "aac");
  assert.ok(fs.existsSync(result.localFile));
  assert.ok(Math.abs(mp4DurationSeconds(fs.readFileSync(result.localFile)) - 20) <= 1.6);
});

test("merges two Veo 8s fixtures into a playable ~16s MP4", { timeout: 360_000 }, async () => {
  const result = await mergeSceneVideos([
    { localFile: fixtures.veoA, durationSeconds: 8, sceneNumber: 1 },
    { localFile: fixtures.veoB, durationSeconds: 8, sceneNumber: 2 },
  ], "merge-veo", tempDir, "http://127.0.0.1:8787", { videoModel: "veo_3_1_r2v_lite", sceneDurationSeconds: 8 });
  assert.deepEqual(result.sceneOrder, [1, 2]);
  assert.equal(result.videoCodec, "h264");
  assert.equal(result.audioCodec, "aac");
  assert.ok(Math.abs(mp4DurationSeconds(fs.readFileSync(result.localFile)) - 16) <= 1.28);
});

test("missing clip fails closed and produces no Completed output", async () => {
  await assert.rejects(() => mergeSceneVideos([
    { localFile: fixtures.veoA, durationSeconds: 8 },
    { localFile: path.join(tempDir, "missing.mp4"), durationSeconds: 8 },
  ], "merge-missing", tempDir, "http://127.0.0.1:8787", { videoModel: "veo_3_1_r2v_lite", sceneDurationSeconds: 8 }), /All generated scene clips are required/);
});

test("normal fractional provider duration is playable and model tolerance is informational", () => {
  assert.equal(isPlayableDuration(10.006), true);
  assert.equal(isDurationWithinTolerance(10.006, 10), true);
  assert.equal(isPlayableDuration(8), true);
  assert.equal(isDurationWithinTolerance(8, 10), false);
  assert.equal(isPlayableDuration(0), false);
  assert.equal(isPlayableDuration(Number.NaN), false);
});

test("merges different valid playable durations without enforcing model-duration equality", { timeout: 360_000 }, async () => {
  const result = await mergeSceneVideos([
    { localFile: fixtures.abraA, durationSeconds: 10, sceneNumber: 1 },
    { localFile: fixtures.veoA, durationSeconds: 8, sceneNumber: 2 },
  ], "merge-valid-different", tempDir, "http://127.0.0.1:8787", { videoModel: "abra_r2v_10s", sceneDurationSeconds: 10 });
  assert.deepEqual(result.sceneOrder, [1, 2]);
  assert.ok(Math.abs(result.durationSeconds - 18) <= 1.6);
  assert.ok(Math.abs(result.expectedDurationSeconds - 18) <= 1.6);
});

test("corrupt or zero-duration clip fails before a merged output is accepted", async () => {
  const corrupt = path.join(tempDir, "corrupt.mp4");
  fs.writeFileSync(corrupt, Buffer.from("not a playable mp4"));
  await assert.rejects(() => mergeSceneVideos([
    { localFile: fixtures.abraA, durationSeconds: 10, sceneNumber: 1 },
    { localFile: corrupt, durationSeconds: 10, sceneNumber: 2 },
  ], "merge-corrupt", tempDir, "http://127.0.0.1:8787", { videoModel: "abra_r2v_10s", sceneDurationSeconds: 10 }), /supported Flow video|MP4|duration/i);
  assert.equal(fs.existsSync(path.join(tempDir, "merge-corrupt-final.mp4")), false);
});
