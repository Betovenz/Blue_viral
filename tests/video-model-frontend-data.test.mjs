import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  LEGACY_VIDEO_MODEL,
  NEW_PROJECT_VIDEO_MODEL,
  VIDEO_MODEL_DURATIONS,
  resolveVideoConfig,
} from "../lib/pipeline/video-models.js";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("new projects default to Abra R2V 10s while missing legacy data infers Veo 8s", () => {
  assert.equal(NEW_PROJECT_VIDEO_MODEL, "abra_r2v_10s");
  assert.deepEqual(
    resolveVideoConfig({}, { missingModel: NEW_PROJECT_VIDEO_MODEL }),
    { videoModel: "abra_r2v_10s", durationSeconds: 10 },
  );
  assert.equal(LEGACY_VIDEO_MODEL, "veo_3_1_r2v_lite");
  assert.deepEqual(
    resolveVideoConfig({}, { missingModel: LEGACY_VIDEO_MODEL }),
    { videoModel: "veo_3_1_r2v_lite", durationSeconds: 8 },
  );
});

test("switching models derives scene and total durations from the selected model", () => {
  assert.equal(VIDEO_MODEL_DURATIONS.abra_r2v_4s, 4);
  assert.equal(VIDEO_MODEL_DURATIONS.abra_r2v_6s, 6);
  assert.equal(VIDEO_MODEL_DURATIONS.abra_r2v_8s, 8);
  assert.equal(VIDEO_MODEL_DURATIONS.abra_r2v_10s, 10);
  assert.equal(VIDEO_MODEL_DURATIONS.veo_3_1_r2v_lite, 8);
  assert.equal(3 * VIDEO_MODEL_DURATIONS.abra_r2v_10s, 30);
  assert.equal(3 * VIDEO_MODEL_DURATIONS.veo_3_1_r2v_lite, 24);
  assert.throws(
    () => resolveVideoConfig({ videoModel: "abra_r2v_10s", durationSeconds: 8 }),
    (error) => error?.code === "VIDEO_MODEL_DURATION_MISMATCH",
  );
});

test("Create Project defaults to Flow, offers all Omni Flash durations, and exposes Grok Imagine 10s mode", async () => {
  const source = await read("app/create-project/create-project-client.tsx");
  assert.match(source, /videoModel: NEW_PROJECT_VIDEO_MODEL/);
  assert.match(source, /key: "abra_r2v_4s", seconds: 4, credits: 7/);
  assert.match(source, /key: "abra_r2v_6s", seconds: 6, credits: 10/);
  assert.match(source, /key: "abra_r2v_8s", seconds: 8, credits: 12/);
  assert.match(source, /key: "abra_r2v_10s", seconds: 10, credits: 15/);
  assert.match(source, /veo_3_1_r2v_lite_low_priority/);
  assert.doesNotMatch(source, /veo_3_1_r2v_lite/);
  assert.match(source, /Grok Imagine · 10s/);
  assert.match(source, /onClick=\{\(\) => update\("provider", "grok"\)\}/);
  assert.match(source, /<GrokLogo \/>Grok/);
  assert.match(source, /const totalSeconds = effectiveSceneCount \* sceneDurationSec/);
});

test("project and draft persistence retain model selection and safely migrate the old Abra key", async () => {
  const [projects, serialization, route, schema, migration, keyMigration] = await Promise.all([
    read("lib/data/projects.ts"),
    read("lib/data/serialization.ts"),
    read("app/api/projects/[id]/route.ts"),
    read("db/schema.ts"),
    read("drizzle/0001_video_model_duration.sql"),
    read("drizzle/0003_robust_norrin_radd.sql"),
  ]);
  assert.match(projects, /video_model, scene_duration_sec/);
  assert.match(projects, /JSON\.stringify\(setup\)/);
  assert.match(projects, /current\.videoModel = resolvedVideo\?\.videoModel \?\? null/);
  assert.match(projects, /UPDATE projects SET video_model = \?, scene_duration_sec = \?/);
  assert.match(serialization, /missingModel: LEGACY_VIDEO_MODEL/);
  assert.match(route, /project: await getProject\(id\)/);
  assert.match(schema, /videoModel: text\("video_model"\)\.default\("veo_3_1_r2v_lite"\)/);
  assert.match(migration, /ADD `video_model` text DEFAULT 'veo_3_1_r2v_lite'/);
  assert.match(migration, /ADD `scene_duration_sec` integer DEFAULT 8/);
  assert.match(keyMigration, /UPDATE `projects`[\s\S]*abra_t2v_10s[\s\S]*abra_r2v_10s/);
  assert.match(keyMigration, /UPDATE `drafts`[\s\S]*json_set/);
  assert.match(keyMigration, /UPDATE `queue_items`[\s\S]*runtime\.videoModel/);
  assert.match(keyMigration, /UPDATE `results`[\s\S]*metadata_json/);
});

test("queue snapshot freezes Flow or Grok model and duration settings", async () => {
  const [queue, serialization, dashboard, dashboardSummary] = await Promise.all([
    read("lib/data/queue.ts"),
    read("lib/data/serialization.ts"),
    read("app/dashboard-client.tsx"),
    read("lib/data/dashboard-video-summary.mjs"),
  ]);
  assert.match(queue, /QUEUE_PROVIDERS = \["google-flow", "grok"\]/);
  assert.match(queue, /grok_imagine_10s/);
  assert.match(queue, /schemaVersion: 6/);
  assert.match(queue, /project: \{ \.\.\.project, \.\.\.snapshotSettings, sceneCount, cinematicMood, customMood \}/);
  assert.match(serialization, /snapshot: \{ \.\.\.snapshot, videoModel: settings\.videoModel, sceneDurationSec: settings\.sceneDurationSec, project \}/);
  assert.match(dashboard, /resolveDashboardVideoSummary\(item, project\)/);
  assert.match(dashboardSummary, /snapshot\.videoModel/);
  assert.match(dashboardSummary, /Veo 3\.1 I2V Lite 8s · Legacy/);
  assert.match(dashboardSummary, /totalDurationSec/);
  assert.match(dashboardSummary, /Grok Imagine · Image → Video 10s/);
});
