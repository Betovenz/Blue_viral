import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { appiumPortCapacity, makeAppiumPortSlot } from "../bridge/adb-automation/appium-manager.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("Appium port manager reserves unique per-device ports for more than 100 devices", () => {
  const capacity = appiumPortCapacity();
  assert.ok(capacity.maxDevices >= 128);
  const slots = Array.from({ length: 200 }, (_, slot) => makeAppiumPortSlot(slot, `device-${slot}`));
  assert.equal(new Set(slots.map((entry) => entry.systemPort)).size, 200);
  assert.equal(new Set(slots.map((entry) => entry.mjpegPort)).size, 200);
  assert.ok(new Set(slots.map((entry) => entry.appiumPort)).size <= capacity.serverPoolSize);
  assert.ok(slots.every((entry) => entry.systemPort !== entry.mjpegPort));
});

test("Start All uses one Bridge batch request with an explicit high-capacity boundary", async () => {
  const [api, bridge, client] = await Promise.all([
    source("../app/tiktok-adb/adb-post-api.ts"),
    source("../bridge/adb-bridge.mjs"),
    source("../app/tiktok-adb/tiktok-adb-client.tsx"),
  ]);
  assert.match(api, /fetch\(`\$\{ADB_BRIDGE_URL\}\/run-all`/);
  assert.match(bridge, /url\.pathname === "\/run-all"/);
  assert.match(bridge, /reserveAppiumPorts\(eligibleIds\)/);
  assert.match(client, /runAllDevices\(targets\.map/);
});

test("TikTok launcher retries and supports Samsung focus diagnostics", async () => {
  const launcher = await source("../bridge/adb-automation/tiktok-app.mjs");
  assert.match(launcher, /mFocusedApp/);
  assert.match(launcher, /mResumedActivity/);
  assert.match(launcher, /resolve-activity/);
  assert.match(launcher, /nextLaunchAt = Date\.now\(\) \+ 10_000/);
});
