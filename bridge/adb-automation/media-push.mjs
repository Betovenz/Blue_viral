// Pushes a local video file onto the device and makes sure MediaStore has indexed it before
// TikTok's upload picker opens — port of BKode_tiktok_ADB's services/postMediaService.js's
// pushMediaToDevice. Pure ADB, no Appium — this is exactly why postMediaFlow.js can just
// grab "the first/most-recent tile" in TikTok's gallery grid afterward.

import path from "node:path";
import { adb, sleep } from "./adb-exec.mjs";
import { DEFAULT_REMOTE_MEDIA_DIR } from "./constants.mjs";

async function ensureRemoteDir(deviceId, remoteDir) {
  await adb(deviceId, ["shell", "mkdir", "-p", remoteDir]);
}

async function waitForRemoteVisible(deviceId, remotePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await adb(deviceId, ["shell", "ls", "-l", remotePath]);
      if (stdout.trim()) return true;
    } catch { /* not there yet */ }
    await sleep(400);
  }
  return false;
}

async function scanMedia(deviceId, remotePath) {
  await adb(deviceId, ["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${remotePath}`]).catch(() => {});
  await adb(deviceId, ["shell", "cmd", "media", "scan", remotePath]).catch(() => {});
  await adb(deviceId, ["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_MOUNTED", "-d", "file:///sdcard"]).catch(() => {});
}

// localFilePath: an already-downloaded local file (see media-source.mjs). Returns the
// remote path pushed, for later cleanup by cleanupPushedMedia().
export async function pushMediaToDevice(deviceId, localFilePath, remoteDir = DEFAULT_REMOTE_MEDIA_DIR) {
  await ensureRemoteDir(deviceId, remoteDir);
  const safeDeviceId = String(deviceId).replace(/[^\w.-]+/g, "_");
  const remoteName = `tt_${safeDeviceId}_${Date.now()}${path.extname(localFilePath) || ".mp4"}`;
  const remotePath = `${remoteDir.replace(/\/$/, "")}/${remoteName}`;
  await adb(deviceId, ["push", localFilePath, remotePath], { timeoutMs: 120_000 });
  await adb(deviceId, ["shell", "touch", remotePath]);
  const visible = await waitForRemoteVisible(deviceId, remotePath, 6_000);
  if (!visible) throw new Error(`Push finished but remote file not found: ${remotePath}`);
  await scanMedia(deviceId, remotePath);
  // Let MediaStore indexing settle before TikTok's picker opens — matches the reference's
  // own wait exactly; shortening this is what makes the "grab the newest tile" trick flaky.
  await sleep(12_000);
  return remotePath;
}

export async function cleanupPushedMedia(deviceId, remotePath) {
  if (!remotePath) return;
  await adb(deviceId, ["shell", "rm", "-f", remotePath]).catch(() => {});
  await adb(deviceId, [
    "shell", "content", "delete", "--uri", "content://media/external/video/media", "--where", `_data='${remotePath}'`,
  ]).catch(() => {});
  await adb(deviceId, [
    "shell", "content", "delete", "--uri", "content://media/external/file", "--where", `_data='${remotePath}'`,
  ]).catch(() => {});
}
