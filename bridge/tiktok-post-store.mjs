import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const baseDir = path.resolve(process.env.BLUE_VIRAL_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral"));
const accountsFile = path.resolve(process.env.BLUE_VIRAL_TIKTOK_ACCOUNTS_FILE
  || path.join(baseDir, "tiktok-accounts.json"));
const logsFile = path.resolve(process.env.BLUE_VIRAL_TIKTOK_LOGS_FILE
  || path.join(baseDir, "tiktok-post-logs.json"));
const MAX_LOG_ROWS = 500;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function safeText(value, length = 160) {
  return String(value || "").trim().slice(0, length);
}

export function normalizeTikTokAccount(value = {}) {
  const installId = safeText(value.installId, 128);
  if (!installId) return null;
  const uniqueId = safeText(value.uniqueId, 128).replace(/^@/, "");
  return {
    installId,
    profileLabel: safeText(value.profileLabel, 80) || `Chrome ${installId.slice(-4)}`,
    uniqueId,
    nickname: safeText(value.nickname, 120) || uniqueId || `TikTok ${installId.slice(-4)}`,
    avatar: safeText(value.avatar, 2_000),
    loginState: ["signed_in", "signed_out", "unknown", "offline"].includes(value.loginState)
      ? value.loginState
      : "unknown",
    connected: Boolean(value.connected),
    scannedAt: safeText(value.scannedAt, 40) || new Date().toISOString(),
  };
}

export function listTikTokAccounts() {
  const rows = readJson(accountsFile, []);
  return (Array.isArray(rows) ? rows : [])
    .map(normalizeTikTokAccount)
    .filter(Boolean)
    .sort((left, right) => String(right.scannedAt).localeCompare(String(left.scannedAt)));
}

export function saveTikTokAccounts(values = []) {
  const byInstallId = new Map(listTikTokAccounts().map((row) => [row.installId, row]));
  for (const value of values) {
    const next = normalizeTikTokAccount(value);
    if (!next) continue;
    const prior = byInstallId.get(next.installId);
    // A scan that reaches the profile but cannot read the identity off the page (wrong tab,
    // page still rehydrating) returns empty uniqueId/avatar. Merging that as-is wiped the
    // handle and avatar the card was already showing and, worse, made the Queue's
    // "locked to @handle" guard fail against its own account. Keep what we already knew.
    byInstallId.set(next.installId, {
      ...prior,
      ...next,
      uniqueId: next.uniqueId || prior?.uniqueId || "",
      nickname: next.uniqueId ? next.nickname : (prior?.uniqueId ? prior.nickname : next.nickname),
      avatar: next.avatar || prior?.avatar || "",
    });
  }
  const rows = [...byInstallId.values()].slice(0, 24);
  writeJson(accountsFile, rows);
  return rows;
}

export function deleteTikTokAccount(value = {}) {
  const installId = safeText(value.installId, 128);
  if (!installId) throw new Error("TikTok account installId is required");
  const current = listTikTokAccounts();
  const next = current.filter((row) => row.installId !== installId);
  writeJson(accountsFile, next);
  return { removed: current.length - next.length, installId };
}

export function addTikTokPostLog(level, stage, message, metadata = {}) {
  const rows = readJson(logsFile, []);
  const entry = {
    id: `tiktok-log-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    at: new Date().toISOString(),
    level: ["info", "warn", "error"].includes(level) ? level : "info",
    stage: safeText(stage, 80),
    message: safeText(message, 500),
    metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? Object.fromEntries(Object.entries(metadata).map(([key, value]) => [safeText(key, 80), safeText(value, 500)]))
      : {},
  };
  const next = [entry, ...(Array.isArray(rows) ? rows : [])].slice(0, MAX_LOG_ROWS);
  writeJson(logsFile, next);
  return entry;
}

export function listTikTokPostLogs(limit = 200) {
  const rows = readJson(logsFile, []);
  const safeLimit = Math.max(1, Math.min(MAX_LOG_ROWS, Number(limit) || 200));
  return (Array.isArray(rows) ? rows : []).slice(0, safeLimit);
}
