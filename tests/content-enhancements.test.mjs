import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AUTOPLAY_CAREERS, randomAutoplayCareer } from "../lib/data/career-library.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("Dashboard Auto Play has more than 1,500 unique careers", () => {
  assert.ok(AUTOPLAY_CAREERS.length > 1_500);
  assert.equal(new Set(AUTOPLAY_CAREERS).size, AUTOPLAY_CAREERS.length);
  assert.equal(randomAutoplayCareer(() => 0), AUTOPLAY_CAREERS[0]);
  assert.equal(randomAutoplayCareer(() => 0.999999), AUTOPLAY_CAREERS.at(-1));
});

test("Auto Play mood selection defaults to random and reaches the API", async () => {
  const [dashboard, route] = await Promise.all([
    read("app/dashboard-client.tsx"),
    read("app/api/autoplay/route.ts"),
  ]);
  assert.match(dashboard, /useState\("random"\)/);
  assert.match(dashboard, /<option value="random">สุ่มอารมณ์<\/option>/);
  assert.match(dashboard, /cinematicMood: autoPlayMood/);
  assert.match(route, /requestedMood === "random" \? sample\(autoplayMoods\) : requestedMood/);
  assert.match(route, /randomAutoplayCareer\(\)/);
});

test("ADB textboxes auto-populate and the default hashtag preview uses the full rotating pool", async () => {
  const [client, settings, postFlow] = await Promise.all([
    read("app/tiktok-adb/tiktok-adb-client.tsx"),
    read("app/tiktok-adb/device-settings-store.ts"),
    read("bridge/adb-automation/flows/post-flow.mjs"),
  ]);
  assert.match(client, /initialHashtags = savedHashtags \|\| sampleLines\(DEFAULT_F1_HASHTAG_LINES, 5\)/);
  assert.match(client, /initialSearches = savedSearches \|\| sampleLines\(DEFAULT_F2_SEARCH_LINES, 2\)/);
  assert.match(client, /initialComments = savedComments \|\| sampleLines\(DEFAULT_POST_COMMENT_LINES, 5\)/);
  assert.match(settings, /useDefaultHashtagPool: true/);
  assert.match(client, /deviceSettings\.useDefaultHashtagPool \? DEFAULT_F1_HASHTAG_LINES\.join/);
  assert.match(postFlow, /const hashtags = pickLines\(cfg\.captionPool, 5\)/);
});
