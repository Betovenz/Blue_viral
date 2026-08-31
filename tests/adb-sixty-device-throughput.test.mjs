import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appiumPortCapacity, makeAppiumPortSlot } from "../bridge/adb-automation/appium-manager.mjs";
import { cleanupLocalTempFile, resolveAndDownloadMedia } from "../bridge/adb-automation/media-source.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("60 devices use a 30-server Appium pool and collision-free device ports", () => {
  const capacity = appiumPortCapacity();
  const slots = Array.from({ length: 60 }, (_, slot) => makeAppiumPortSlot(slot, `phone-${slot}`));
  assert.ok(capacity.serverPoolSize >= 30);
  assert.equal(new Set(slots.map((entry) => entry.appiumPort)).size, 30);
  assert.equal(new Set(slots.map((entry) => entry.systemPort)).size, 60);
  assert.equal(new Set(slots.map((entry) => entry.mjpegPort)).size, 60);
});

test("60 consumers download one shared result video only once", async (t) => {
  let resultRequests = 0;
  let videoRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/api/results") {
      resultRequests += 1;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        ok: true,
        data: { results: [{ id: "shared-video", status: "completed", outputUrl: `${baseUrl}/video.mp4` }] },
      }));
      return;
    }
    if (req.url === "/video.mp4") {
      videoRequests += 1;
      res.setHeader("content-type", "video/mp4");
      res.end(Buffer.from("shared-video-fixture"));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const batches = await Promise.all(Array.from(
    { length: 60 },
    () => resolveAndDownloadMedia(["shared-video"], baseUrl),
  ));
  assert.equal(resultRequests, 1);
  assert.equal(videoRequests, 1);
  assert.equal(new Set(batches.map((batch) => batch[0].localFilePath)).size, 1);
  await Promise.all(batches.map(([media]) => cleanupLocalTempFile(media.localFilePath, media.cacheKey)));
});

test("Start All prewarms one cohort and UI2 avoids per-selector health checks", async () => {
  const [bridge, runService, ui2] = await Promise.all([
    source("../bridge/adb-bridge.mjs"),
    source("../bridge/adb-automation/run-service.mjs"),
    source("../bridge/adb-automation/ui2.mjs"),
  ]);
  assert.match(bridge, /createRunCohort\(startableIds\)/);
  assert.match(bridge, /prewarmAppiumForDevices\(startableIds\)/);
  assert.match(runService, /cohort\.prepare\(deviceId, \(\) => getUi2Driver\(deviceId\)/);
  assert.match(ui2, /SESSION_HEALTH_TTL_MS/);
  assert.match(ui2, /MAX_CONCURRENT_SESSION_CREATIONS/);
  assert.match(ui2, /connectionByDevice/);
});

test("live Appium sessions never contend with a raw uiautomator dump", async () => {
  const xml = await source("../bridge/adb-automation/ui-xml.mjs");
  const dump = xml.slice(xml.indexOf("export async function dumpXml"), xml.indexOf("export function extractNodes"));
  assert.ok(dump.indexOf("const driver = peekUi2Driver") < dump.indexOf("await adb(deviceId"));
  assert.match(dump, /if \(driver\) \{[\s\S]*driver\.getPageSource\(\)/);
  assert.match(dump, /return "";[\s\S]*await adb\(deviceId/);
});
