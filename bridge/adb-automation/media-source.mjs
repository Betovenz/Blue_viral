// Resolves a selectedMediaOrder entry (a project title, per the existing "กระจายงาน"/Settings
// modal media library — see app/tiktok-adb/settings-modal.tsx) to a real downloadable file
// by matching it against Blue Viral's own /api/results, then downloads it to a local temp
// file. The reference reads local files from a fixed folder; Blue Viral's media lives
// remotely (Flow-generated output URLs), so this is genuinely new — everything downstream
// (ADB push, TikTok picker, caption, publish) is otherwise unchanged from the reference.

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const BRIDGE_PORT_START = 22222;
const BRIDGE_PORT_END = 22322;
let activeBridgeBaseUrlPromise = null;
const resultsCache = new Map();
const RESULTS_CACHE_TTL_MS = 5_000;

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

function isLocalBridgeMediaUrl(value) {
  try {
    const url = new URL(value);
    return isLoopbackHost(url.hostname) && url.pathname.startsWith("/media/");
  } catch {
    return false;
  }
}

export function rewriteLocalBridgeMediaUrl(value, activeBridgeBaseUrl) {
  if (!isLocalBridgeMediaUrl(value)) return value;
  const source = new URL(value);
  const active = new URL(activeBridgeBaseUrl);
  source.protocol = active.protocol;
  source.hostname = active.hostname;
  source.port = active.port;
  return source.toString();
}

async function discoverActiveBridgeBaseUrl() {
  activeBridgeBaseUrlPromise ||= Promise.all(Array.from(
    { length: BRIDGE_PORT_END - BRIDGE_PORT_START + 1 },
    (_, index) => BRIDGE_PORT_START + index,
  ).map(async (port) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        cache: "no-store",
        signal: AbortSignal.timeout(1_000),
      });
      if (!response.ok) return null;
      const health = await response.json();
      return health?.service === "blue-viral" && health?.status === "ok"
        ? `http://127.0.0.1:${port}`
        : null;
    } catch {
      return null;
    }
  })).then((matches) => {
    const match = matches.find(Boolean);
    if (!match) throw new Error("ไม่พบ Local Bridge ที่กำลังทำงานสำหรับดาวน์โหลดไฟล์โพสต์");
    return match;
  }).catch((error) => {
    activeBridgeBaseUrlPromise = null;
    throw error;
  });
  return activeBridgeBaseUrlPromise;
}

export async function fetchResults(appBaseUrl) {
  const cached = resultsCache.get(appBaseUrl);
  if (cached && Date.now() - cached.createdAt < RESULTS_CACHE_TTL_MS) return cached.promise;
  const promise = (async () => {
    let res;
    try {
      res = await fetch(`${appBaseUrl}/api/results`, { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      throw new Error(`โหลด Results จาก ${appBaseUrl} ไม่สำเร็จ (${error?.cause?.code || error?.message || "fetch failed"})`);
    }
    const payload = await res.json();
    if (!res.ok || !payload.ok) throw new Error("Could not load Results from the app");
    return payload.data?.results || [];
  })();
  resultsCache.set(appBaseUrl, { createdAt: Date.now(), promise });
  promise.catch(() => {
    if (resultsCache.get(appBaseUrl)?.promise === promise) resultsCache.delete(appBaseUrl);
  });
  return promise;
}

const tempDir = path.join(os.tmpdir(), "blue-viral-adb-media");
const downloadCache = new Map();
const CACHE_RETENTION_MS = 15 * 60_000;

async function downloadToTemp(url, suggestedName) {
  const resolvedUrl = isLocalBridgeMediaUrl(url)
    ? rewriteLocalBridgeMediaUrl(url, await discoverActiveBridgeBaseUrl())
    : url;
  const ext = path.extname(new URL(resolvedUrl).pathname) || ".mp4";
  const cacheKey = crypto.createHash("sha256").update(resolvedUrl).digest("hex");
  let entry = downloadCache.get(cacheKey);
  if (entry) {
    entry.refCount += 1;
    if (entry.deleteTimer) clearTimeout(entry.deleteTimer);
    entry.deleteTimer = null;
    await entry.promise;
    return { localFilePath: entry.localFilePath, cacheKey };
  }

  const safeName = suggestedName.replace(/[^\w.-]+/g, "_").slice(0, 80) || "video";
  const localFilePath = path.join(tempDir, `${safeName}_${cacheKey.slice(0, 16)}${ext}`);
  const promise = (async () => {
    await fsPromises.mkdir(tempDir, { recursive: true });
    const existing = await fsPromises.stat(localFilePath).catch(() => null);
    if (existing?.size > 0) return;
    let res;
    try {
      res = await fetch(resolvedUrl, { signal: AbortSignal.timeout(120_000) });
    } catch (error) {
      throw new Error(`ดาวน์โหลดไฟล์โพสต์ไม่สำเร็จ (${error?.cause?.code || error?.message || "fetch failed"}): ${resolvedUrl}`);
    }
    if (!res.ok) throw new Error(`Download failed (${res.status}): ${resolvedUrl}`);
    const temporary = `${localFilePath}.${process.pid}.${Date.now()}.part`;
    try {
      await fsPromises.writeFile(temporary, Buffer.from(await res.arrayBuffer()));
      await fsPromises.rename(temporary, localFilePath);
    } finally {
      await fsPromises.unlink(temporary).catch(() => {});
    }
  })();
  entry = { localFilePath, refCount: 1, promise, deleteTimer: null };
  downloadCache.set(cacheKey, entry);
  try {
    await promise;
    return { localFilePath, cacheKey };
  } catch (error) {
    if (downloadCache.get(cacheKey) === entry) downloadCache.delete(cacheKey);
    throw error;
  }
}

// Returns [{ title, localFilePath }] for every selectedMediaOrder entry that resolved to a
// completed result; entries that no longer match anything are silently skipped (a project
// may have been deleted since it was selected) and logged by the caller.
//
// Matched by result id, NOT project title — project titles collide routinely (multiple Auto
// Play runs reusing the same career/story-type combo produce the exact same title), which
// used to resolve to an arbitrary one of several matching rows, sometimes a stale/deleted
// one. id is the real unique key the app's own results table already provides.
export async function resolveAndDownloadMedia(selectedMediaOrder, appBaseUrl) {
  if (!Array.isArray(selectedMediaOrder) || !selectedMediaOrder.length) return [];
  const results = await fetchResults(appBaseUrl);
  const byId = new Map(
    results.filter((row) => row.status === "completed" && row.outputUrl).map((row) => [row.id, row]),
  );
  const resolved = [];
  try {
    for (const id of selectedMediaOrder) {
      const row = byId.get(id);
      if (!row) continue;
      const title = row.projectTitle || id;
      const mediaFile = await downloadToTemp(row.outputUrl, title);
      resolved.push({ id, title, ...mediaFile });
    }
    return resolved;
  } catch (error) {
    await Promise.all(resolved.map((media) => cleanupLocalTempFile(media.localFilePath, media.cacheKey)));
    throw error;
  }
}

export async function cleanupLocalTempFile(localFilePath, cacheKey) {
  if (!localFilePath) return;
  const entry = cacheKey ? downloadCache.get(cacheKey) : null;
  if (entry && entry.localFilePath === localFilePath) {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0 || entry.deleteTimer) return;
    entry.deleteTimer = setTimeout(async () => {
      if (entry.refCount > 0 || downloadCache.get(cacheKey) !== entry) return;
      downloadCache.delete(cacheKey);
      await fsPromises.unlink(localFilePath).catch(() => {});
    }, CACHE_RETENTION_MS);
    entry.deleteTimer.unref?.();
    return;
  }
  await fsPromises.unlink(localFilePath).catch(() => {});
}

export function tempDirForCleanupSweep() {
  return fs.existsSync(tempDir) ? tempDir : null;
}
