import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isValidDeviceId, makeAdbDeviceId, resolveAdbTarget } from "../bridge/adb-automation/adb-target.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("ADB device ids preserve the server port without changing default-port ids", () => {
  assert.equal(makeAdbDeviceId(5037, "USB-ABC"), "USB-ABC");
  assert.equal(makeAdbDeviceId(5038, "USB-ABC"), "adb:5038:USB-ABC");
  assert.deepEqual(resolveAdbTarget("adb:5038:192.168.1.5:5555"), {
    deviceId: "adb:5038:192.168.1.5:5555",
    serial: "192.168.1.5:5555",
    adbServerPort: 5038,
  });
  assert.equal(isValidDeviceId("adb:5038:USB-ABC"), true);
  assert.equal(isValidDeviceId("adb:99999:USB-ABC"), false);
});

test("Bridge scans multiple ADB servers and routes every command to the owning port", async () => {
  const [bridge, adbExec, ui2] = await Promise.all([
    source("../bridge/adb-bridge.mjs"),
    source("../bridge/adb-automation/adb-exec.mjs"),
    source("../bridge/adb-automation/ui2.mjs"),
  ]);
  assert.match(bridge, /SUPPORTED_ADB_SERVER_PORTS = \[5_037, 5_038\]/);
  assert.doesNotMatch(bridge, /BLUE_VIRAL_ADB_SCAN_PORT/);
  assert.doesNotMatch(bridge, /discoverWindowsAdbProcessPorts/);
  assert.match(bridge, /discoverAdbServerPorts/);
  assert.match(bridge, /scanDevicesAcrossPorts/);
  assert.match(bridge, /"-P", String\(adbServerPort\), "devices", "-l"/);
  assert.match(adbExec, /"-P", String\(target\.adbServerPort\), "-s", target\.serial/);
  assert.match(ui2, /"appium:adbPort": target\.adbServerPort/);
  assert.match(ui2, /"appium:udid": target\.serial/);
});

test("scrcpy launcher supports a bare command and selects a bundled executable in development", async () => {
  const [bridge, launcher] = await Promise.all([
    source("../bridge/adb-bridge.mjs"),
    source("../bridge/launch-scrcpy.vbs"),
  ]);
  assert.match(bridge, /function resolveScrcpyCommand\(\)/);
  assert.match(bridge, /\.portable-build", "stage", "app", "scrcpy", "scrcpy\.exe"/);
  assert.match(launcher, /Set processEnvironment = shell\.Environment\("PROCESS"\)/);
  assert.match(launcher, /If Len\(workingDirectory\) > 0 Then/);
  assert.match(launcher, /fileSystem\.FolderExists\(workingDirectory\)/);
});

test("Device Manager uses a larger authorized area and a minimal detected ADB table", async () => {
  const [client, css, registry, localAdbBridge, postClient] = await Promise.all([
    source("../app/device-manager/device-manager-client.tsx"),
    source("../app/device-manager/device-manager.module.css"),
    source("../app/device-manager/device-registry-store.ts"),
    source("../lib/client/local-adb-bridge.ts"),
    source("../app/tiktok-adb/tiktok-adb-client.tsx"),
  ]);
  assert.match(client, /อุปกรณ์ที่อนุญาตให้ใช้งาน/);
  assert.match(client, /ADB ที่ตรวจพบ/);
  assert.match(client, /UDID \/ Serial/);
  assert.match(client, /ADB Port/);
  assert.match(client, /localAdbBridgeFetch\("\/devices"/);
  assert.doesNotMatch(client, /127\.0\.0\.1:23480/);
  assert.match(client, /<Pencil/);
  assert.match(client, /moveAuthorizedDevice/);
  assert.match(client, /String\(device\.orderNumber \|\| 1\)\.padStart\(2, "0"\)/);
  assert.doesNotMatch(client, /เรียงชื่อเป็นตัวเลข/);
  assert.doesNotMatch(client, /<th>ชื่อ/);
  assert.match(css, /grid-template-rows:\s*minmax\(330px, 1\.75fr\)\s+minmax\(185px, \.75fr\)/);
  assert.match(registry, /authorized: boolean/);
  assert.match(registry, /shownOnPost: boolean/);
  assert.match(registry, /orderNumber: number \| null/);
  assert.match(localAdbBridge, /ADB_BRIDGE_PORT_START = 23_480/);
  assert.match(localAdbBridge, /health\.service === "blue-viral-adb"/);
  assert.doesNotMatch(localAdbBridge, /localBridgeFetch/);
  assert.match(postClient, /readDeviceRegistry\(left\.serial\)\.orderNumber/);
});
