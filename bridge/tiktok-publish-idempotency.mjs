import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const baseDir = path.resolve(process.env.BLUE_VIRAL_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral"));
const jobsDir = path.join(baseDir, "tiktok-web-publish-jobs");
const RUNNING_TTL_MS = 15 * 60 * 1000;

function jobKey(jobId) {
  const normalized = String(jobId || "").trim();
  if (!normalized) throw new Error("TikTok jobId is required");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function pathsFor(jobId) {
  const key = jobKey(jobId);
  return {
    key,
    running: path.join(jobsDir, `${key}.running.json`),
    completed: path.join(jobsDir, `${key}.completed.json`),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonExclusive(file, value) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value)}\n`, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function claimTikTokPublishJob(jobId) {
  fs.mkdirSync(jobsDir, { recursive: true });
  const files = pathsFor(jobId);
  const completed = readJson(files.completed);
  if (completed?.result) return { status: "completed", result: completed.result, files };

  const claim = {
    jobId: String(jobId).trim(),
    pid: process.pid,
    instanceId: String(process.env.BLUE_VIRAL_INSTANCE_ID || "unknown"),
    claimedAt: new Date().toISOString(),
  };
  try {
    writeJsonExclusive(files.running, claim);
    return { status: "claimed", files };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const active = readJson(files.running);
    const claimedAt = Date.parse(String(active?.claimedAt || ""));
    if (Number.isFinite(claimedAt) && Date.now() - claimedAt <= RUNNING_TTL_MS) {
      return { status: "running", files };
    }
    // A crashed Bridge can leave a stale running marker. Replace only markers older
    // than the maximum publish timeout so a legitimate upload can never be doubled.
    try { fs.unlinkSync(files.running); } catch { /* Another process may have replaced it. */ }
    try {
      writeJsonExclusive(files.running, claim);
      return { status: "claimed", files };
    } catch (retryError) {
      if (retryError?.code === "EEXIST") return { status: "running", files };
      throw retryError;
    }
  }
}

export function completeTikTokPublishJob(claim, result) {
  // Persist the result before removing the running marker. If persistence fails,
  // keeping the marker is safer than allowing a retry to publish the same clip.
  writeJsonAtomic(claim.files.completed, {
    completedAt: new Date().toISOString(),
    result,
  });
  try { fs.unlinkSync(claim.files.running); } catch { /* Already cleaned up. */ }
}

export function failTikTokPublishJob(claim) {
  if (claim?.status !== "claimed") return;
  try { fs.unlinkSync(claim.files.running); } catch { /* Already cleaned up. */ }
}
