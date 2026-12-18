import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  resolveResultVideoSettings,
  resultVideoModelLabel,
} from "../lib/data/result-video-settings.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("Flow result metadata resolves Abra with its model-derived scene duration", () => {
  assert.deepEqual(resolveResultVideoSettings({
    provider: "google-flow",
    metadata: { videoModel: "abra_r2v_10s", durationSeconds: 20 },
    projectVideoModel: "veo_3_1_r2v_lite",
  }), { videoModel: "abra_r2v_10s", sceneDurationSec: 10 });
  assert.equal(resultVideoModelLabel("abra_r2v_10s"), "Omni Flash 10s");
  assert.deepEqual(resolveResultVideoSettings({
    provider: "google-flow",
    metadata: { videoModel: "abra_t2v_10s" },
  }), { videoModel: "abra_r2v_10s", sceneDurationSec: 10 });
});

test("queue snapshot resolves Veo before a conflicting project fallback", () => {
  assert.deepEqual(resolveResultVideoSettings({
    provider: "google-flow",
    queueSnapshot: { videoModel: "veo_3_1_r2v_lite", sceneDurationSec: 8 },
    projectVideoModel: "abra_r2v_10s",
  }), { videoModel: "veo_3_1_r2v_lite", sceneDurationSec: 8 });
  assert.equal(resultVideoModelLabel("veo_3_1_r2v_lite"), "Veo 3.1 I2V Lite 8s");
});

test("legacy Flow result without model resolves to Veo 8s", () => {
  assert.deepEqual(resolveResultVideoSettings({ provider: "google-flow" }), {
    videoModel: "veo_3_1_r2v_lite",
    sceneDurationSec: 8,
  });
});

test("Results API and card expose resolved model and actual duration", async () => {
  const [dataSource, clientSource] = await Promise.all([
    read("lib/data/execution.ts"),
    read("app/results/results-client.tsx"),
  ]);
  assert.match(dataSource, /q\.snapshot_json AS queueSnapshotJson/);
  assert.match(dataSource, /p\.video_model AS projectVideoModel/);
  // gender joined the row so distribution can pair a clip with a device tagged for the same
  // gender; the point this pins is unchanged - the row is still assembled from publicRow plus
  // the resolved settings, not hand-picked field by field.
  assert.match(dataSource, /return \{ \.\.\.publicRow, \.\.\.settings, gender, durationSeconds, sceneCount, metadata \}/);
  assert.match(dataSource, /selectTopLevelResults\(serialized\)/);
  assert.match(dataSource, /metadata\.actualDurationSeconds/);
  assert.match(clientSource, /resultVideoModelLabel\(item\.videoModel, item\.provider\)/);
  assert.match(clientSource, /formatDuration\(item\.durationSeconds\)/);
  assert.doesNotMatch(clientSource, /item\.durationSeconds \|\| 8/);
});

test("local dev and production start automatically apply committed D1 migrations", async () => {
  const [pkg, readme, wrangler, migration] = await Promise.all([
    read("package.json"),
    read("README.md"),
    read("wrangler.jsonc"),
    read("drizzle/0003_robust_norrin_radd.sql"),
  ]);
  const scripts = JSON.parse(pkg).scripts;
  assert.match(scripts.dev, /^npm run db:migrate:local && /);
  assert.match(scripts.start, /^npm run db:migrate:local && /);
  assert.equal(scripts["db:migrate:local"], "wrangler d1 migrations apply site-creator-d1 --local");
  assert.match(readme, /0003_robust_norrin_radd\.sql/);
  assert.match(wrangler, /"migrations_dir": "drizzle"/);
  assert.match(migration, /UPDATE `projects`/);
});
