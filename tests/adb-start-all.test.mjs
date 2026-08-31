import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = () => readFile(new URL("../app/tiktok-adb/tiktok-adb-client.tsx", import.meta.url), "utf8");

test("ADB Start All dispatches every online device independently of checkbox selection", async () => {
  const client = await source();
  const startAll = client.slice(client.indexOf("async function startAll()"), client.indexOf("function stopAll()"));

  assert.match(startAll, /devices\.filter\(\(device\) => device\.state === "device"\)/);
  assert.match(startAll, /runAllDevices\(targets\.map/);
  assert.doesNotMatch(startAll, /for \(const device of selectedDevices\)/);
  assert.doesNotMatch(startAll, /setTimeout\(resolve, 3_500\)/);
  assert.match(startAll, /Start ไม่สำเร็จ — \$\{result\.deviceId\}/);
});

test("Select All makes the visible F1 F2 and Warmup settings one shared configuration", async () => {
  const client = await source();
  const selectAll = client.slice(client.indexOf("function selectAllDevices()"), client.indexOf("function clearDeviceSelection()"));
  const payload = client.slice(client.indexOf("function buildRunPayload"), client.indexOf("async function start(serial"));

  assert.match(client, /const allDevicesSelected = devices\.length > 0 && selectedDevices\.length === devices\.length/);
  assert.match(selectAll, /for \(const serial of knownDeviceSerials\)/);
  assert.match(selectAll, /const sourceSerial = currentDeviceSerial \|\| knownDeviceSerials\[0\]/);
  assert.match(selectAll, /writeDeviceSettings\(serial, sharedSettings\)/);
  assert.match(selectAll, /writeDeviceText\("caption", serial, sharedHashtags\)/);
  assert.match(selectAll, /writeDeviceText\("search", serial, sharedSearches\)/);
  assert.match(payload, /useVisibleValues \|\| allDevicesSelected \|\| serial === currentDeviceSerial/);
});
