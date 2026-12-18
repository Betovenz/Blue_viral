import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  deleteFinalVideoLogs,
  FINAL_VIDEO_LOG_DIRNAME,
  listFinalVideoLogs,
  migrateGeneratedMediaLayout,
  promoteSceneVideoToFinal,
  reconcileFinalVideoLogs,
  recordFinalVideoLog,
} from "../bridge/final-video-log-store.mjs";

function fixture() {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "blue-viral-final-log-"));
  fs.mkdirSync(path.join(mediaDir, "final"), { recursive: true });
  return mediaDir;
}

test("writes one atomic log per validated final and resolves the current Bridge URL", () => {
  const mediaDir = fixture();
  const localFile = path.join(mediaDir, "final", "que_abc-scene-1-video-100.mp4");
  fs.writeFileSync(localFile, Buffer.from("video"));
  const record = recordFinalVideoLog(mediaDir, {
    localFile, queueItemId: "que_abc", projectId: "prj_abc", projectTitle: "Project A",
    provider: "google-flow", durationSeconds: 8, sceneCount: 1, videoModel: "veo_3_1_r2v_lite",
  });
  assert.equal(fs.readdirSync(path.join(mediaDir, FINAL_VIDEO_LOG_DIRNAME)).length, 1);
  const rows = listFinalVideoLogs(mediaDir, "http://127.0.0.1:22229");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, record.id);
  assert.equal(rows[0].outputUrl, "http://127.0.0.1:22229/media/final/que_abc-scene-1-video-100.mp4");
  assert.equal(rows[0].projectTitle, "Project A");
});

test("backfills historical aggregate finals without treating scene clips as finals", () => {
  const mediaDir = fixture();
  fs.writeFileSync(path.join(mediaDir, "final", "que_old-final-123.mp4"), Buffer.from("final"));
  fs.writeFileSync(path.join(mediaDir, "final", "que_old-scene-1-video-122.mp4"), Buffer.from("scene"));
  assert.deepEqual(reconcileFinalVideoLogs(mediaDir), { created: 1, total: 1 });
  assert.deepEqual(reconcileFinalVideoLogs(mediaDir), { created: 0, total: 1 });
  assert.equal(listFinalVideoLogs(mediaDir, "http://127.0.0.1:22223")[0].queueItemId, "que_old");
});

test("deleting a result tombstones its log so it cannot reappear", () => {
  const mediaDir = fixture();
  const localFile = path.join(mediaDir, "final", "que_delete-final-123.mp4");
  fs.writeFileSync(localFile, Buffer.from("final"));
  recordFinalVideoLog(mediaDir, { localFile, queueItemId: "que_delete" });
  assert.equal(deleteFinalVideoLogs(mediaDir, { queueItemId: "que_delete" }).deleted, 1);
  assert.deepEqual(listFinalVideoLogs(mediaDir, "http://127.0.0.1:22223"), []);
});

test("promotes a one-scene Storyboard video into a distinct Final file", () => {
  const mediaDir = fixture();
  const storyboardDir = path.join(mediaDir, "storyboard");
  fs.mkdirSync(storyboardDir, { recursive: true });
  const sceneFile = path.join(storyboardDir, "que_one-scene-1-video-123.mp4");
  fs.writeFileSync(sceneFile, Buffer.from("one-scene-video"));
  const final = promoteSceneVideoToFinal(mediaDir, "http://127.0.0.1:22223", "que_one", { localFile: sceneFile, durationSeconds: 8 });
  assert.equal(fs.existsSync(sceneFile), true, "Storyboard artifact remains in Storyboard");
  assert.equal(path.dirname(final.localFile), path.join(mediaDir, "final"));
  assert.match(path.basename(final.localFile), /^que_one-final-\d+\.mp4$/);
  assert.match(final.localUrl, /\/media\/final\/que_one-final-/);
});

test("migrates legacy scene videos out of Final and rewrites attached Final logs", () => {
  const mediaDir = fixture();
  const legacyScene = path.join(mediaDir, "final", "que_legacy-scene-1-video-123.mp4");
  fs.writeFileSync(legacyScene, Buffer.from("legacy-scene"));
  recordFinalVideoLog(mediaDir, {
    localFile: legacyScene, queueItemId: "que_legacy", projectId: "prj_legacy", projectTitle: "Legacy Final",
    durationSeconds: 8, sceneCount: 1,
  });
  assert.deepEqual(migrateGeneratedMediaLayout(mediaDir), { movedStoryboardVideos: 1, promotedLoggedFinals: 1 });
  assert.equal(fs.existsSync(path.join(mediaDir, "storyboard", path.basename(legacyScene))), true);
  assert.equal(fs.readdirSync(path.join(mediaDir, "final")).some((name) => /-scene-\d+-/.test(name)), false);
  const activeLogs = listFinalVideoLogs(mediaDir, "http://127.0.0.1:22223");
  assert.equal(activeLogs.length, 1);
  assert.equal(activeLogs[0].projectTitle, "Legacy Final");
  assert.match(activeLogs[0].metadata.filename, /^que_legacy-final-/);
});
