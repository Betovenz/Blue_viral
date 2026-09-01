import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("TikTok publish jobs block simultaneous and completed duplicates", async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), "blue-viral-tiktok-job-"));
  process.env.BLUE_VIRAL_STATE_DIR = state;
  try {
    const store = await import(`../bridge/tiktok-publish-idempotency.mjs?test=${Date.now()}`);
    const first = store.claimTikTokPublishJob("job-one");
    const simultaneous = store.claimTikTokPublishJob("job-one");
    assert.equal(first.status, "claimed");
    assert.equal(simultaneous.status, "running");

    store.completeTikTokPublishJob(first, { posted: true, steps: ["post"] });
    const completed = store.claimTikTokPublishJob("job-one");
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.result, { posted: true, steps: ["post"] });

    const failed = store.claimTikTokPublishJob("job-two");
    store.failTikTokPublishJob(failed);
    assert.equal(store.claimTikTokPublishJob("job-two").status, "claimed");
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
