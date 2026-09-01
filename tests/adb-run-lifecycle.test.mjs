import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { rewriteLocalBridgeMediaUrl } from "../bridge/adb-automation/media-source.mjs";
import { MAX_VISIBLE_LOG_LINES, prependRollingLogLines, selectFreshDeviceLogs } from "../app/tiktok-adb/log-buffer.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("ADB media URLs persisted on an old Bridge port are rebound to the active Bridge", () => {
  assert.equal(
    rewriteLocalBridgeMediaUrl(
      "http://127.0.0.1:22222/media/final/example.mp4",
      "http://127.0.0.1:22223",
    ),
    "http://127.0.0.1:22223/media/final/example.mp4",
  );
  assert.equal(
    rewriteLocalBridgeMediaUrl("https://cdn.example/video.mp4", "http://127.0.0.1:22223"),
    "https://cdn.example/video.mp4",
  );
});

test("ADB terminal runs unlock Start immediately and the UI reconciles backend status", async () => {
  const [runService, client, bridge] = await Promise.all([
    source("../bridge/adb-automation/run-service.mjs"),
    source("../app/tiktok-adb/tiktok-adb-client.tsx"),
    source("../bridge/adb-bridge.mjs"),
  ]);
  assert.ok(runService.indexOf("activeRuns.delete(deviceId)") < runService.indexOf("void closeUi2Driver(deviceId)"));
  assert.match(client, /import \{[^}]*fetchDeviceStatus[^}]*\} from "\.\/adb-post-api"/);
  assert.match(client, /Promise\.all\(\[fetchDeviceLogs\(serial\), fetchDeviceStatus\(serial\)\]\)/);
  assert.match(client, /if \(!status\.running\)/);
  assert.match(client, /window\.setInterval\(poll, 1_000\)/);
  assert.match(bridge, /if \(isDeviceRunning\(deviceId\)\) \{[\s\S]*?requestDeviceStop\(deviceId\)/);
});

test("ADB restarts the current Flow after TikTok still fails to open", async () => {
  const [runService, postFlow] = await Promise.all([
    source("../bridge/adb-automation/run-service.mjs"),
    source("../bridge/adb-automation/flows/post-flow.mjs"),
  ]);
  assert.match(runService, /TIKTOK_FLOW_START_ATTEMPTS = 2/);
  assert.match(runService, /await forceStopTikTok\(deviceId\)/);
  assert.match(runService, /force-stop แล้วเริ่ม Flow ใหม่/);
  assert.match(runService, /prepareTikTokFlow\(deviceId, "F1", log\)/);
  assert.match(runService, /prepareTikTokFlow\(deviceId, "F2", log\)/);
  assert.match(postFlow, /for \(let attempt = 1; attempt <= 2; attempt \+= 1\)/);
  assert.match(postFlow, /await forceStopTikTok\(deviceId\)/);
  assert.match(postFlow, /Post: เปิด TikTok ไม่สำเร็จ — force-stop แล้วเริ่ม Flow ใหม่/);
});

test("ADB logs keep polling after the Bridge ring buffer reaches its cap", () => {
  const before = Array.from({ length: 500 }, (_, index) => ({
    at: new Date(index).toISOString(),
    message: `line-${index}`,
  }));
  const cursor = `${before.at(-1).at}\u0000${before.at(-1).message}`;
  const after = before.slice(1).concat({
    at: new Date(500).toISOString(),
    message: "line-500",
  });

  const selected = selectFreshDeviceLogs(after, cursor);
  assert.deepEqual(selected.fresh.map((line) => line.message), ["line-500"]);
});

test("ADB UI log is newest-first and continuously replaces the oldest of 500 lines", () => {
  const existing = Array.from({ length: MAX_VISIBLE_LOG_LINES }, (_, index) => `old-${499 - index}`);
  const next = prependRollingLogLines(existing, ["new-500", "new-501"]);

  assert.equal(next.length, 500);
  assert.deepEqual(next.slice(0, 3), ["new-501", "new-500", "old-499"]);
  assert.equal(next.at(-1), "old-2");
  assert.ok(!next.includes("old-0"));
  assert.ok(!next.includes("old-1"));
});
