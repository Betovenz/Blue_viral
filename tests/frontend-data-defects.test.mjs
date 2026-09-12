import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { friendlyResultError, resultPresentation } from "../lib/client/result-status.mjs";
import { resolveDashboardVideoSummary } from "../lib/data/dashboard-video-summary.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("terminal backend truth never renders as processing", () => {
  const failed = resultPresentation({ status: "failed", queueStatus: "failed", errorMessage: "Action is not allowed" });
  assert.equal(failed.tone, "failed");
  assert.equal(failed.playable, false);
  assert.doesNotMatch(failed.label, /processing/i);
  assert.match(failed.detail, /Extension/);

  const stopped = resultPresentation({ status: "stopped", queueStatus: "stopped" });
  assert.equal(stopped.tone, "failed");
  assert.equal(stopped.playable, false);

  const missingOutput = resultPresentation({ status: "completed", outputUrl: null });
  assert.equal(missingOutput.tone, "unavailable");
  assert.equal(missingOutput.playable, false);
  assert.match(friendlyResultError("https://example.test/video?token=secret"), /redacted/);
  assert.doesNotMatch(friendlyResultError(`data:image/png;base64,${"A".repeat(200)}`), /A{100}/);
});

test("queue actions use persisted status and protected data operations", async () => {
  const [dashboard, queueData, retryRoute, execution] = await Promise.all([
    source("../app/dashboard-client.tsx"),
    source("../lib/data/queue.ts"),
    source("../app/api/queue/retry/route.ts"),
    source("../lib/data/execution.ts"),
  ]);
  assert.match(dashboard, /\/api\/runner\/stop/);
  assert.match(dashboard, /processingItems\.length > 0 &&/);
  assert.match(dashboard, /retryableQueue\.length > 0/);
  assert.match(dashboard, /\/api\/queue\/retry/);
  assert.match(dashboard, /draggable=\{canReorder\}/);
  assert.match(dashboard, /aria-expanded=\{menuOpen === item\.id\}/);
  assert.match(dashboard, /method:\s*"PATCH"/);
  assert.match(dashboard, /method:\s*"DELETE"/);
  assert.match(queueData, /WHERE status IN \('failed',\s*'stopped'\)/);
  assert.match(queueData, /QUEUE_ITEM_PROCESSING/);
  assert.match(retryRoute, /retryQueueItems/);
  assert.match(execution, /LEFT JOIN queue_items/);
  assert.match(execution, /q\.status IN \('failed', 'stopped'\)/);
  assert.match(execution, /UPDATE results[\s\S]*status='failed'/);
});

test("Dashboard derives two scenes and twenty seconds from the canonical queue snapshot", () => {
  const project = {
    videoModel: "abra_r2v_10s",
    sceneDurationSec: 10,
    sceneCount: 1,
    scenes: [{ id: "stale-scene" }],
    draft: { content: { sceneCount: 1 } },
  };
  const item = {
    provider: "google-flow",
    snapshot: {
      videoModel: "abra_r2v_10s",
      sceneDurationSec: 10,
      sceneCount: 2,
      project: { videoModel: "abra_r2v_10s", sceneDurationSec: 10, sceneCount: 2 },
      scenes: [{ id: "scene-1" }],
    },
  };
  assert.deepEqual(resolveDashboardVideoSummary(item, project), {
    label: "Omni Flash 10s",
    durationSec: 10,
    sceneCount: 2,
    totalDurationSec: 20,
  });
});

test("Dashboard light theme keeps action labels readable without changing the dark sidebar", async () => {
  const css = await source("../app/dashboard-v2.css");
  assert.match(css, /:root\[data-theme="light"\] \.bv2-dashboard\{/);
  assert.match(css, /\.bv2-create-btn\{[^}]*color:#fff/);
  assert.match(css, /\.bv2-queue-actions button\{[^}]*color:var\(--text\)/);
  assert.match(css, /\.bv2-queue-actions \.bv2-autoplay\{[^}]*color:#fff/);
  assert.match(css, /\.bv2-dashboard \.bv2-queue-actions button\.primary:disabled,[\s\S]*color:#fff/);
  assert.match(css, /\.bv2-result-media>small\{[^}]*color:#fff/);
  assert.doesNotMatch(css, /:root\[data-theme="light"\] \.sidebar/);
});

test("Light theme applies the shared readable palette to every app page", async () => {
  const css = await source("../app/globals.css");
  assert.match(css, /:root\[data-theme="light"\]\{[^}]*--bg:#e6ecf5[^}]*--text:#16243a[^}]*--blue:#1769e8/);
  assert.match(css, /:root\[data-theme="light"\] \.app-shell>main\{/);
  assert.match(css, /\.operations-page,[\s\S]*\.characters-real-page,[\s\S]*\.results-page,[\s\S]*\.cp-page\{min-height:100%/);
  assert.match(css, /\.app-shell>main \.primary,[\s\S]*color:#fff/);
  assert.match(css, /\.app-shell>main input,[\s\S]*\.app-shell>main textarea,[\s\S]*\.app-shell>main select\{/);
  assert.match(css, /\.sidebar\{--bg:#020c18/);
});

test("Results API selects final gallery rows and client renders only the returned collection", async () => {
  const [execution, client] = await Promise.all([
    source("../lib/data/execution.ts"),
    source("../app/results/results-client.tsx"),
  ]);
  assert.match(execution, /selectTopLevelResults\(serialized\)/);
  assert.match(execution, /metadata\.actualDurationSeconds/);
  assert.match(client, /results\.map\(\(item\)/);
  assert.doesNotMatch(client, /sceneId\s*!==\s*null/);
});

test("operational navigation keeps placeholder routes inert and TikTok Web requires an explicit confirmed run", async () => {
  const [ui, operations, css, devices, web, webClient, adb, history, settings] = await Promise.all([
    source("../app/ui.tsx"),
    source("../app/operations-page.tsx"),
    source("../app/operations.css"),
    source("../app/device-manager/page.tsx"),
    source("../app/tiktok-web/page.tsx"),
    source("../app/tiktok-web/tiktok-web-client.tsx"),
    source("../app/tiktok-adb/page.tsx"),
    source("../app/history/page.tsx"),
    source("../app/settings/page.tsx"),
  ]);
  assert.doesNotMatch(ui, /href:\s*"#"|href="#"/);
  for (const route of ["device-manager", "tiktok-web", "tiktok-adb", "history", "settings"]) {
    assert.match(ui, new RegExp(`href: "\\/${route}"`));
  }
  assert.match(operations, /disabled aria-disabled="true"/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(css, /button:disabled/);
  // Device Manager, History and Settings are real pages now - they were placeholders when this
  // test was written. What still matters is that they render their own client and are NOT the
  // inert OperationsPage stub.
  assert.match(devices, /DeviceManagerClient/);
  assert.doesNotMatch(devices, /OperationsPage/);
  assert.doesNotMatch(history, /OperationsPage/);
  assert.doesNotMatch(settings, /OperationsPage/);
  assert.match(web, /TikTokWebClient/);
  // The browser's window.confirm was replaced by an in-app dialog (it is themable, and a native
  // confirm cannot be styled or stacked above the account picker). The contract that matters is
  // unchanged: the run only starts from an explicit confirmation.
  assert.match(webClient, /const \[confirmDialog, setConfirmDialog\] = useState/);
  assert.match(webClient, /const action = confirmDialog\.onConfirm; setConfirmDialog\(null\); action\(\)/);
  assert.doesNotMatch(webClient, /window\.confirm\(/);
  // The default publish mode is "post" now, not "prepare"; "prepare" remains one of the modes.
  assert.match(webClient, /useState<PublishMode>\("post"\)/);
  assert.match(webClient, /type PublishMode = "prepare" \| "post" \| "schedule"/);
  assert.match(webClient, /localBridgeFetch\("\/api\/tiktok\/post-web\/publish"/);
  assert.match(webClient, /finalize:\s*job\.finalize/);
  assert.match(webClient, /\/api\/tiktok\/accounts/);
  assert.match(webClient, /account:\s*selectedAccount \? \{ \.\.\.selectedAccount \} : null/);
  assert.match(webClient, /pending\.some\(\(job\) => !job\.account\?\.installId\) && !selectedReady/);
  assert.match(webClient, /const runnable = pending\.map/);
  assert.doesNotMatch(webClient, /disabled=\{!selectedReady\}[^>]*><ListPlus/);
  assert.match(webClient, /basketDisabled:\s*true/);
  assert.match(webClient, /AI คิด Caption/);
  assert.match(webClient, /สุ่มจากระบบ/);
  assert.match(webClient, /Open Logs/);
  // The content-disclosure toggles are set on the TikTok page itself, so those two labels moved
  // out of the web client and into the Extension's publisher content script. Assert them where
  // they actually live, or this only proves a string is absent from a file it never belonged in.
  const publisher = await source("../Main Extension/src/content/tiktok-publisher.js");
  assert.match(publisher, /"AI-generated content"/);
  assert.match(publisher, /"Branded content"/);
  // Adding a Final now goes through quickAddResult, which carries the chosen publish mode and
  // marks the row as just-added; the direct addResult(result, Date.now()) call site is gone.
  assert.match(webClient, /function quickAddResult\(result: ResultRow, finalizeOverride: PublishMode\)/);
  assert.match(webClient, /void addResult\(result, Date\.now\(\), finalizeOverride\)/);
  assert.match(webClient, /enqueueClips\(uploaded, queuedAt\)/);
  assert.doesNotMatch(webClient, /เลือก Final ด้านบน หรืออัปโหลดไฟล์วิดีโอ/);
  assert.doesNotMatch(webClient, /function addToQueue/);
  // TikTok ADB is a real page now - it genuinely posts through the ADB bridge - so the old
  // "this will not really post" placeholder copy is gone. The route still only renders its
  // client and holds no fetching of its own.
  assert.match(adb, /TikTokAdbClient/);
  assert.doesNotMatch(adb, /OperationsPage/);
  assert.doesNotMatch(adb, /fetch\(|method:\s*["']POST["']/);
});
