import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import {
  CharacterFlowError,
  connectFlowAccount,
  flowConnectionStatus,
  publicCharacterFlowError,
  runCharacterGenerate,
  selectFlowAccount,
} from "./character-flow.mjs";
import { isAllowedExtensionOrigin } from "./security.mjs";
import { generateFlowMedia, getFlowCreditStatus, probeFlowSession, cleanError } from "./flow-engine.mjs";
import { projectRunnerStatus, startProjectRunners, stopProjectRunners } from "./project-runner.mjs";
import { createSerializedFlowExtensionCommand } from "./flow-extension-command-queue.mjs";
import { ensureRunnerSessionReady } from "./runner-preflight.mjs";
import { createFlowAccountStatusService } from "./flow-account-status.mjs";
import { grokSessionCredentials, grokSessionStatus, persistGrokSession } from "./provider-session-store.mjs";
import { getPageSettings, overwritePageSettings } from "./page-settings-store.mjs";
import { deleteCharacterLog, getCharacterLog, overwriteCharacterLog } from "./character-log-store.mjs";
import { deleteFinalVideoLogs, listFinalVideoLogs, migrateGeneratedMediaLayout, reconcileFinalVideoLogs } from "./final-video-log-store.mjs";
import { importDeviceRegistry, listDeviceRegistry, removeDeviceRegistryEntry, saveDeviceRegistry } from "./device-registry-store.mjs";
import { assertPromptApiKeyConfigured, deleteApiKey, getApiKeyStatus, saveApiKeys, testApiKey } from "./api-key-store.mjs";
import { generateTikTokCopy } from "./content-assistant.mjs";
import { normalizeTikTokPostCopy } from "../lib/data/tiktok-copy-randomizer.mjs";
import { changePassword as changeAuthPassword, currentUser, destroySession, login as authLogin } from "./auth-store.mjs";
import { announcements as licenseAnnouncements } from "./license-server-client.mjs";
import {
  addTikTokPostLog,
  dedupeTikTokAccounts,
  deleteTikTokAccount,
  listTikTokAccounts,
  listTikTokPostLogs,
  normalizeTikTokAccount,
  replaceTikTokAccounts,
  saveTikTokAccounts,
} from "./tiktok-post-store.mjs";
import {
  claimTikTokPublishJob,
  completeTikTokPublishJob,
  failTikTokPublishJob,
} from "./tiktok-publish-idempotency.mjs";
import { assertStoryboardVideoCompatibility, isCreditFreeFlowVideoModel, resolveVideoConfig } from "../lib/pipeline/video-models.js";
import {
  EXTENSION_PROTOCOL_VERSION,
  EXPECTED_EXTENSION_VERSION,
  MINIMUM_SUPPORTED_EXTENSION_VERSION,
  MINIMUM_SUPPORTED_TIKTOK_EXTENSION_VERSION,
  EXPECTED_TIKTOK_EXTENSION_VERSION,
  MAIN_EXTENSION_ROLE,
  TIKTOK_EXTENSION_ROLE,
  extensionCompatibility,
  extensionProfiles,
  extensionProfilesWithLocation,
  closeReasonCategory,
  markExtensionHeartbeat,
  registerExtension,
  requireExactExtension,
  rememberExtensionProfileBinding,
  resolveExtension,
  touchExtension,
  unregisterExtension,
  waitForExtension,
} from "./extension-registry.mjs";
import { createBrowserProfileWakeManager } from "./browser-profile-wake.mjs";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 22222;
const PORT_SCAN_SPAN = 100;
const QUEUE_RUNNER_BATCH_VERSION = 1;
const requestedPort = Number(process.env.BLUE_VIRAL_BRIDGE_PORT || DEFAULT_PORT);
let activePort = requestedPort;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_TIKTOK_UPLOAD_BYTES = 512 * 1024 * 1024;
const ALLOWED_ACTIONS = new Set([
  "ping", "status", "ensureFlowTab", "harvestLabs", "mintCaptcha", "refreshCaptcha", "connectProvider", "generateGrok", "scanTikTokProfile", "publishTikTok",
  "flowRoomCreate", "flowWebTokens", "flowVideoSubmit", "flowMediaPoll",
]);
const ALLOWED_PROVIDERS = new Set(["google_flow", "grok", "tiktok"]);
const CONFIGURED_APP_PORT = Number(process.env.BLUE_VIRAL_APP_URL?.match(/:(\d+)$/)?.[1] || process.env.PORT || 3000) || 3000;
const CONFIGURED_ADB_BRIDGE_PORT = Number(process.env.BLUE_VIRAL_ADB_BRIDGE_PORT || 23480) || 23480;
const INSTANCE_ID = String(process.env.BLUE_VIRAL_INSTANCE_ID || "development");
const BRIDGE_STARTED_AT = new Date().toISOString();
const WEB_ORIGINS = new Set([
  "http://localhost:3000", "http://127.0.0.1:3000",
  `http://localhost:${CONFIGURED_APP_PORT}`, `http://127.0.0.1:${CONFIGURED_APP_PORT}`,
]);
const DEFAULT_MEDIA_DIR = path.join(os.homedir(), "Documents", "Blue Viral", "Generated Media");
const MEDIA_DIR = path.resolve(process.env.BLUE_VIRAL_MEDIA_DIR || DEFAULT_MEDIA_DIR);
const MEDIA_CATEGORIES = ["character", "storyboard", "final"];

function categorizeLegacyMediaFile(name) {
  if (/-video-\d+\.mp4$/i.test(name) || /-final-\d+\.mp4$/i.test(name)) return "final";
  if (/-storyboard-image-\d+\.jpg$/i.test(name)) return "storyboard";
  if (/-character-image-\d+\.jpg$/i.test(name) || /^character-[0-9a-f-]+\.jpg$/i.test(name)) return "character";
  return null;
}

function moveLegacyMediaFile(source, category) {
  const destinationDir = path.join(MEDIA_DIR, category);
  fs.mkdirSync(destinationDir, { recursive: true });
  let destination = path.join(destinationDir, path.basename(source));
  if (fs.existsSync(destination)) {
    if (fs.statSync(destination).size === fs.statSync(source).size) {
      fs.rmSync(source);
      return;
    }
    const parsed = path.parse(destination);
    destination = path.join(parsed.dir, `${parsed.name}-legacy-${Date.now()}${parsed.ext}`);
  }
  fs.renameSync(source, destination);
}

// Older builds wrote generated media under a project-relative `runtime-results`
// folder before the portable-app rework moved everything to a stable
// Documents location. Migrate any leftovers once at startup so existing
// character/storyboard/final references keep resolving after that rework.
function migrateLegacyMedia() {
  const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const legacyDir = path.join(projectRoot, "runtime-results");
  if (!fs.existsSync(legacyDir)) return;
  for (const category of MEDIA_CATEGORIES) {
    const legacyCategoryDir = path.join(legacyDir, category);
    if (!fs.existsSync(legacyCategoryDir)) continue;
    for (const name of fs.readdirSync(legacyCategoryDir)) {
      const source = path.join(legacyCategoryDir, name);
      if (fs.statSync(source).isFile()) moveLegacyMediaFile(source, category);
    }
  }
  for (const name of fs.readdirSync(legacyDir)) {
    const source = path.join(legacyDir, name);
    if (!fs.statSync(source).isFile()) continue;
    const category = categorizeLegacyMediaFile(name);
    if (category) moveLegacyMediaFile(source, category);
  }
}

migrateLegacyMedia();
const mediaLayoutMigration = migrateGeneratedMediaLayout(MEDIA_DIR);
if (mediaLayoutMigration.movedStoryboardVideos > 0) {
  console.log(`[Blue Viral] Moved ${mediaLayoutMigration.movedStoryboardVideos} scene video(s) into Storyboard media`);
}
const finalVideoLogReconciliation = reconcileFinalVideoLogs(MEDIA_DIR);
if (finalVideoLogReconciliation.created > 0) {
  console.log(`[Blue Viral] Recovered ${finalVideoLogReconciliation.created} historical Final video log(s)`);
}

function isAllowedMediaOrigin(origin) {
  return WEB_ORIGINS.has(origin) || /^https:\/\/(?:[A-Za-z0-9-]+\.)*tiktok\.com$/i.test(origin);
}

let extensionInfo = null;
let lastStatus = null;
const extensionSockets = new Set();
const pending = new Map();
const heartbeatPending = new Map();
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const EXTENSION_RECONNECT_GRACE_MS = 45_000;
let characterGenerationActive = false;

const browserProfileWake = createBrowserProfileWakeManager({
  knownProfiles: extensionProfilesWithLocation,
  waitForExtension,
  rememberBinding: rememberExtensionProfileBinding,
  log(level, stage, message, detail = {}) {
    const safeDetail = { action: detail.action || null, mode: detail.mode || null, profile: detail.profile || null };
    const method = level === "warn" ? "warn" : "log";
    console[method](`[Blue Viral] ${stage}: ${message}`, safeDetail);
  },
});
browserProfileWake.reconcileKnownBindings();

// Forces one queue item to a terminal status via the same event pipeline a
// live runner uses when it finishes. Used for items no in-memory runner in
// this Bridge process can actually track (orphaned by a restart) and so
// have no other way to leave "processing". Retries with backoff and logs
// failures instead of swallowing them silently — the D1 write behind this
// is a multi-table batch UPDATE, and firing several of these at once (one
// per orphaned item) can genuinely collide and fail under real load, which
// previously left some items stuck with no visible reason why.
async function forceQueueItemTerminal(appBaseUrl, queueItemId, type, errorMessage) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${appBaseUrl}/api/queue/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queueItemId, type, error: errorMessage }),
        signal: AbortSignal.timeout(10_000),
      });
      const envelope = await response.json().catch(() => null);
      if (response.ok && envelope?.ok === true) return true;
      throw new Error(envelope?.error?.message || `HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 3) {
        console.warn(`[Blue Viral] Could not force queue item ${queueItemId} to ${type} after 3 attempts:`, error?.message || error);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  return false;
}

// The in-memory `active` map that tracks running queue runners
// (project-runner.mjs) lives only in this process. Restarting the Bridge —
// which happens on every code deploy — always wipes it, but any queue_items
// row that was mid-flight at that moment is left stuck at status='processing'
// forever in the database: nothing else ever marks it done, so Stop (nothing
// left to stop) and Delete (blocked while "processing") both become
// permanently unusable for it. Sweep those orphans back to 'failed' once at
// startup so they're recoverable again — Retry still resumes from the last
// checkpoint as normal, it just needs the item out of "processing" first.
async function reconcileOrphanedProcessingQueueItems() {
  const appBaseUrl = String(process.env.BLUE_VIRAL_APP_URL || "http://localhost:3000").replace(/\/$/, "");
  let queueItems;
  for (let attempt = 0; attempt < 18; attempt += 1) {
    try {
      const response = await fetch(`${appBaseUrl}/api/queue`, { signal: AbortSignal.timeout(5_000) });
      const envelope = await response.json().catch(() => null);
      if (response.ok && envelope?.ok === true) { queueItems = envelope.data?.queueItems; break; }
    } catch {
      // The web app may not be listening yet on Bridge startup; keep retrying.
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  if (!Array.isArray(queueItems)) return;
  const activeIds = new Set(projectRunnerStatus().filter((runner) => runner.state === "processing").map((runner) => runner.queueItemId));
  for (const item of queueItems) {
    if (item?.status !== "processing" || activeIds.has(item.id)) continue;
    const ok = await forceQueueItemTerminal(
      appBaseUrl, item.id, "queue.failed",
      "Bridge restarted while this job was processing; job state could not be recovered. Retry to resume.",
    );
    if (ok) console.log(`[Blue Viral] Reconciled orphaned processing queue item ${item.id}`);
  }
}
void reconcileOrphanedProcessingQueueItems();

async function nextQueueVideoContract() {
  const appBaseUrl = String(process.env.BLUE_VIRAL_APP_URL || "http://localhost:3000").replace(/\/$/, "");
  const response = await fetch(`${appBaseUrl}/api/queue/preflight`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  const envelope = await response.json().catch(() => null);
  if (!response.ok || envelope?.ok !== true) {
    const error = new Error(envelope?.error?.message || `Queue contract preflight failed (HTTP ${response.status})`);
    error.code = envelope?.error?.code || "QUEUE_PREFLIGHT_FAILED";
    error.action = envelope?.error?.code === "QUEUE_EMPTY" ? "add_queue_job" : "review_video_model";
    throw error;
  }
  return envelope.data?.contract || {};
}

function json(response, status, payload, origin = "") {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(WEB_ORIGINS.has(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
  });
  response.end(JSON.stringify(payload));
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error("request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// The web app and this bridge are different origins/ports, so an HttpOnly cookie (what the
// reference uses) doesn't cross cleanly without extra CORS-credentials plumbing — the client
// instead holds the session token itself (like it already does for everything else, e.g.
// device-registry-store.ts's localStorage entries) and sends it as a bearer token.
function bearerToken(request) {
  const header = String(request.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function extensionUnavailableError(role = MAIN_EXTENSION_ROLE) {
  const compatibility = extensionCompatibility(role);
  const expectedVersion = role === TIKTOK_EXTENSION_ROLE
    ? EXPECTED_TIKTOK_EXTENSION_VERSION
    : EXPECTED_EXTENSION_VERSION;
  const error = new Error(compatibility.profiles.length
    ? `compatible ${role === TIKTOK_EXTENSION_ROLE ? "TikTok Sub " : ""}Extension ${expectedVersion} is not connected`
    : `${role === TIKTOK_EXTENSION_ROLE ? "Support Extension" : "extension"} is not connected`);
  error.code = "EXTENSION_DISCONNECTED";
  return error;
}

function isRecoverableExtensionFailure(error) {
  if (["EXTENSION_DISCONNECTED", "EXTENSION_COMMAND_TIMEOUT"].includes(error?.code)) return true;
  const message = String(error?.message || error || "").toLowerCase();
  return [
    "extension is not connected",
    "extension not connected",
    "no current window",
    "no browser window",
    "no active window",
    "no focused window",
    "receiving end does not exist",
    "message channel closed",
    "message port closed",
    "extension context invalidated",
  ].some((value) => message.includes(value));
}

function dispatchCommand(socket, action, data, timeoutMs, role = MAIN_EXTENSION_ROLE) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(extensionUnavailableError(role));
  const jobId = `job-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    socket.send(JSON.stringify({
      v: EXTENSION_PROTOCOL_VERSION,
      type: "ext.command",
      jobId,
      data: { ...data, action },
    }));
  } catch {
    return Promise.reject(extensionUnavailableError(role));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(jobId);
      const error = new Error("extension command timed out");
      error.code = "EXTENSION_COMMAND_TIMEOUT";
      reject(error);
    }, timeoutMs);
    pending.set(jobId, { resolve, reject, timer, socket });
  });
}

async function command(action, data = {}, timeoutMs = 10_000, installId = "", options = {}) {
  if (!ALLOWED_ACTIONS.has(action)) throw new Error("action is not allowed");
  if (["ensureFlowTab", "harvestLabs", "mintCaptcha", "refreshCaptcha", "connectProvider", "flowVideoSubmit", "flowMediaPoll"].includes(action)
    && !ALLOWED_PROVIDERS.has(data.provider)) throw new Error("provider is not allowed");
  const graceMs = Math.max(1, Number(options.reconnectGraceMs || EXTENSION_RECONNECT_GRACE_MS));
  const isTikTokAction = action === "scanTikTokProfile"
    || action === "publishTikTok"
    || (action === "status" && data.provider === "tiktok");
  const role = isTikTokAction ? tikTokRoleForInstallId(installId) : MAIN_EXTENSION_ROLE;
  const commandData = { ...data };
  delete commandData.__blueViralWake;
  let selected = resolveExtension(installId, { role });
  let wake = null;
  // Wake IMMEDIATELY when the Extension is not answering - no grace period, no waiting for the
  // service worker to come back on its own. A version of this waited ~35s first, on the theory
  // that an MV3 worker teardown is only a nap; that starved the real purpose of waking, which
  // is to put a live Flow page in front of the Extension. A stalled Flow tab never recovers by
  // itself, so a run that hit one just stopped until the page was refreshed by hand.
  //
  // The tab pile-up that motivated the delay had a different cause and is fixed at its root:
  // the Flow tab matcher now recognises flow.google.com, so ensureCharacterFlowTab reuses the
  // existing tab.
  if (!selected) {
    try {
      const recovered = await browserProfileWake.wake(action, commandData, installId, {
        timeoutMs: Math.max(graceMs, 18_000),
        signal: options.signal,
        role,
      });
      selected = recovered;
      wake = recovered.wake;
    } catch (error) {
      // A failed wake must not take every concurrent job down with it. Waking is coalesced, so
      // ten jobs in flight share ONE wake - and when that wake reported "the requested profile
      // did not reconnect", all ten failed together at the same instant with the same message
      // (measured: 10/10 image jobs dead at 105.7s, while the same job run alone succeeded in
      // 46.3s). The Extension is frequently back by the time the wake gives up, so re-resolve
      // before believing the wake's verdict.
      if (options.signal?.aborted) throw error;
      selected = resolveExtension(installId, { role });
      if (!selected) throw error;
    }
  }
  // Actions beyond the baseline are optional for an older but still-supported build. The
  // Extension has no reply for an action it does not know, so sending one would only wait out
  // the whole command timeout; refuse it here with the reason the operator can act on.
  const advertised = selected.meta?.capabilities;
  if (Array.isArray(advertised) && advertised.length && !advertised.includes(action)) {
    throw new Error(`Extension ที่โหลดอยู่ (${selected.meta?.version || "?"}) ยังไม่มีคำสั่ง ${action} — reload Extension จาก build ล่าสุดก่อน`);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await dispatchCommand(selected.socket, action, {
        ...commandData,
        ...(wake ? { __blueViralWake: wake } : {}),
      }, timeoutMs, role);
    } catch (error) {
      const recoverable = isRecoverableExtensionFailure(error);
      if (!recoverable || attempt > 0 || options.signal?.aborted) throw error;
      try { selected.socket.terminate(); } catch {}
      const recovered = await browserProfileWake.wake(action, commandData, installId || selected.meta?.installId || "", {
        timeoutMs: Math.max(graceMs, 18_000),
        signal: options.signal,
        role,
      });
      selected = recovered;
      wake = recovered.wake;
    }
  }
  throw extensionUnavailableError(role);
}

// Concurrent queue runners overlap slow Flow HTTP generation/poll work but
// serialise the shared labs.google tab and reCAPTCHA operations per Extension profile.
const serializedFlowExtensionCommand = createSerializedFlowExtensionCommand(command);

// One late pong used to kill the connection outright. That is far too trigger-happy: the
// Extension is a single MV3 service worker, and a legitimate command can keep it busy well past
// this timeout - mintCaptcha waits up to 35s for Flow's lazily-loaded grecaptcha, refreshCaptcha
// navigates the tab twice. terminate() closes the socket abruptly, which the Extension sees as
// close code 1006, and whatever command was running dies with "extension disconnected while the
// command was running", costing a browser-profile wake and a retry of the generation step.
//
// Measured on a 6-project concurrent run: 8 drops in 19 minutes, all close code 1006, one a
// 90-second outage - the watchdog was causing more failures than the fault it watched for. So:
// never terminate a socket that has a command in flight, and otherwise require several
// consecutive misses (~45s, matching EXTENSION_RECONNECT_GRACE_MS) before giving up on it.
const HEARTBEAT_MISS_LIMIT = 3;
const heartbeatMisses = new WeakMap();

function socketHasPendingCommand(socket) {
  for (const job of pending.values()) if (job.socket === socket) return true;
  return false;
}

function sendBridgeHeartbeat(socket) {
  if (socket.readyState !== WebSocket.OPEN || [...heartbeatPending.values()].some((row) => row.socket === socket)) return;
  const jobId = `heartbeat-bridge-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    socket.send(JSON.stringify({
      v: EXTENSION_PROTOCOL_VERSION,
      type: "ext.ping",
      jobId,
      data: { sentAt: new Date().toISOString() },
    }));
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    heartbeatPending.delete(jobId);
    if (socketHasPendingCommand(socket)) {
      // Busy, not dead. The command's own timeout is what decides that one.
      heartbeatMisses.set(socket, 0);
      return;
    }
    const misses = (heartbeatMisses.get(socket) || 0) + 1;
    heartbeatMisses.set(socket, misses);
    if (misses < HEARTBEAT_MISS_LIMIT) {
      console.warn(`[Blue Viral] extension.heartbeat: missed pong ${misses}/${HEARTBEAT_MISS_LIMIT}`);
      return;
    }
    console.warn(`[Blue Viral] extension.heartbeat: terminating idle socket after ${misses} missed pongs`);
    heartbeatMisses.delete(socket);
    try { socket.terminate(); } catch {}
  }, HEARTBEAT_TIMEOUT_MS);
  timer.unref?.();
  heartbeatPending.set(jobId, { socket, timer, sentAt: Date.now() });
}

const heartbeatTimer = setInterval(() => {
  for (const socket of extensionSockets) sendBridgeHeartbeat(socket);
}, HEARTBEAT_INTERVAL_MS);
heartbeatTimer.unref?.();

function characterExtensionCommand(action, data, timeoutMs, installId = "") {
  if (!["ensureFlowTab", "mintCaptcha", "refreshCaptcha"].includes(action)) {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "Extension action ไม่ได้รับอนุญาตสำหรับ Character Generate",
      { status: 400, stage: "extension.command", retryable: false },
    );
  }
  return command(action, data, timeoutMs, installId);
}

function flowOnboardingExtensionCommand(action, data, timeoutMs, installId = "") {
  if (!["ensureFlowTab", "harvestLabs", "connectProvider"].includes(action)) {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "Extension action ไม่ได้รับอนุญาตสำหรับ Flow onboarding",
      { status: 400, stage: "extension.command", retryable: false },
    );
  }
  return command(action, data, timeoutMs, installId);
}

function activeExtensionInstallId(role = MAIN_EXTENSION_ROLE) {
  return resolveExtension("", { role })?.meta?.installId || "";
}

function profileSupportsTikTok(profile) {
  return profile?.compatible === true
    && [MAIN_EXTENSION_ROLE, TIKTOK_EXTENSION_ROLE].includes(profile.extensionRole)
    && Array.isArray(profile.capabilities)
    && profile.capabilities.includes("scanTikTokProfile")
    && profile.capabilities.includes("publishTikTok");
}

function tikTokExtensionProfiles() {
  return extensionProfiles().filter(profileSupportsTikTok);
}

function tikTokRoleForInstallId(installId = "") {
  const requested = String(installId || "").trim();
  if (requested) {
    const profile = extensionProfiles().find((row) => row.installId === requested && profileSupportsTikTok(row));
    if (profile) return profile.extensionRole;
  }
  // Main is intentionally preferred when both Extension types can serve TikTok. Sub remains
  // available for accounts that live in another Chrome/profile and is selected by installId.
  if (resolveExtension("", { role: MAIN_EXTENSION_ROLE })) return MAIN_EXTENSION_ROLE;
  return TIKTOK_EXTENSION_ROLE;
}

function activeTikTokExtension() {
  return resolveExtension("", { role: MAIN_EXTENSION_ROLE })
    || resolveExtension("", { role: TIKTOK_EXTENSION_ROLE });
}

function combinedTikTokCompatibility() {
  const main = extensionCompatibility(MAIN_EXTENSION_ROLE);
  const sub = extensionCompatibility(TIKTOK_EXTENSION_ROLE);
  const active = main.active || sub.active || null;
  return {
    ok: Boolean(active),
    role: active ? tikTokRoleForInstallId(active.installId) : null,
    expectedVersion: active?.version || null,
    protocolVersion: EXTENSION_PROTOCOL_VERSION,
    requiredCapabilities: ["ping", "status", "scanTikTokProfile", "publishTikTok"],
    active,
    mismatches: [...main.mismatches, ...sub.mismatches],
    profiles: tikTokExtensionProfiles(),
    main,
    sub,
  };
}

function preferredExtensionInstallId(requestedInstallId = "") {
  const requested = String(requestedInstallId || "").trim();
  if (requested) {
    // The Extension mints a NEW installId every time it is reloaded, so an id captured before a
    // reload is dead the moment the Extension comes back under a different one. Returning it
    // verbatim made every caller ask for a corpse: resolveExtension() found nothing, wake()
    // launched the browser and then sat waiting for an install that could never reconnect, and
    // each of those attempts left a fresh Flow tab behind. liveInstallId() remaps a retired id
    // onto the Extension that is actually live in the same browser profile - the same repair
    // the TikTok path already does.
    const live = browserProfileWake.liveInstallId(requested) || "";
    if (live && live !== requested) return live;
    if (resolveExtension(requested)) return requested;
    // Requested id is not connected and has no live twin: fall through to whatever IS connected
    // rather than insisting on one that cannot answer.
    const active = activeExtensionInstallId();
    return active || requested;
  }
  const active = activeExtensionInstallId();
  if (active) return active;
  return extensionProfiles()
    .filter((profile) => profile.compatible && profile.extensionRole === MAIN_EXTENSION_ROLE)
    .sort((left, right) => String(right.lastSeen || "").localeCompare(String(left.lastSeen || "")))[0]?.installId || "";
}

function tikTokAccountPayload() {
  const profiles = tikTokExtensionProfiles();
  const profileByInstallId = new Map(profiles.map((profile) => [profile.installId, profile]));
  const enriched = listTikTokAccounts().map((account) => {
    const profile = profileByInstallId.get(account.installId);
    return {
      ...account,
      extensionRole: profile?.extensionRole || account.extensionRole || "",
      profileLabel: profile?.profileLabel || account.profileLabel,
      connected: Boolean(profile?.connected && profile?.compatible),
      loginState: profile?.connected ? account.loginState : "offline",
      extensionVersion: profile?.version || null,
    };
  });
  const deduped = dedupeTikTokAccounts(enriched);
  // Persist the same winner shown in the UI so a stale Sub row cannot later reclaim a Queue.
  replaceTikTokAccounts(deduped);
  const accounts = deduped.map((account) => {
    const profile = profileByInstallId.get(account.installId);
    return { ...account, extensionVersion: profile?.version || null };
  });
  return { accounts, profiles };
}

function newestSavedTikTokAccount(account) {
  const uniqueId = String(account?.uniqueId || "").replace(/^@/, "").trim().toLocaleLowerCase();
  if (!uniqueId) return account;
  const profiles = new Map(tikTokExtensionProfiles().map((profile) => [profile.installId, profile]));
  return dedupeTikTokAccounts(listTikTokAccounts().map((candidate) => ({
    ...candidate,
    extensionRole: profiles.get(candidate.installId)?.extensionRole || candidate.extensionRole || "",
  }))).find((candidate) =>
    candidate.uniqueId.toLocaleLowerCase() === uniqueId
    && profiles.get(candidate.installId)?.connected
    && profiles.get(candidate.installId)?.compatible) || account;
}

async function scanTikTokAccount(requestedInstallId, { interactive = true } = {}) {
  // A saved account is locked to an installId, but the Extension re-mints that id whenever its
  // storage is reset, so the id on file can be dead while its Chrome profile is open and fine.
  // Resolve to the Extension that is actually live in the same browser profile, and retire the
  // dead row so the account card stops showing a permanently "offline" profile.
  const requestedRole = tikTokRoleForInstallId(requestedInstallId);
  const installId = browserProfileWake.liveInstallId(requestedInstallId, requestedRole) || requestedInstallId;
  const known = extensionProfiles().find((profile) => profile.installId === installId && profileSupportsTikTok(profile));
  if (!known?.compatible) throw new Error("Selected TikTok Extension/Profile is not available");
  const result = await command("scanTikTokProfile", { interactive, cleanupAfterSuccess: true }, 45_000, installId, { reconnectGraceMs: 18_000 });
  const selected = resolveExtension(installId, { role: known.extensionRole });
  const account = normalizeTikTokAccount({
    ...result,
    installId,
    extensionRole: known.extensionRole,
    profileLabel: selected?.meta?.profileLabel || known.profileLabel,
    connected: true,
  });
  if (installId !== requestedInstallId) {
    addTikTokPostLog("info", "account.remap", "Extension profile re-registered under a new install id", {
      from: requestedInstallId,
      to: installId,
    });
    try { deleteTikTokAccount({ installId: requestedInstallId }); } catch {}
  }
  if (!account) throw new Error("Selected TikTok profile returned an invalid identity");
  // Refresh stored connection flags before scoring a duplicate. A disconnected historical
  // Main row must not hide a live Sub account; when both are live, Main still wins.
  tikTokAccountPayload();
  saveTikTokAccounts([account]);
  return account;
}

async function scanAllTikTokAccounts() {
  // Only profiles whose Extension is connected right now. Retired installIds (one per past
  // Extension re-install, all pointing at the same Chrome profile) can never answer, and
  // scanning them made every refresh burn a full wake timeout per dead id.
  const profiles = tikTokExtensionProfiles().filter((profile) => profile.connected);
  const accounts = [];
  const errors = [];
  for (const profile of profiles) {
    try {
      accounts.push(await scanTikTokAccount(profile.installId, { interactive: true }));
    } catch (error) {
      errors.push({ installId: profile.installId, message: cleanError(error) });
    }
  }
  addTikTokPostLog(errors.length ? "warn" : "info", "account.scan", `Scanned ${accounts.length} TikTok profile(s)`, {
    connectedProfiles: profiles.length,
    errors: errors.map((row) => row.message).join(" | "),
  });
  return { ...tikTokAccountPayload(), errors };
}

async function liveProviderLoginState(provider, installId = provider === "tiktok" ? activeTikTokExtension()?.meta?.installId || "" : activeExtensionInstallId()) {
  if (!installId) return "offline";
  try {
    const result = await command("status", { provider }, 5_000, installId, { reconnectGraceMs: 18_000 });
    const state = result?.providers?.[provider]?.loginState;
    return ["signed_in", "signed_out", "unknown"].includes(state) ? state : "unknown";
  } catch {
    return "unknown";
  }
}

async function currentFlowStatus(extensionConnected = extensionCompatibility().ok, installId = activeExtensionInstallId()) {
  const stored = await flowConnectionStatus({ extensionConnected, extensionInstallId: installId });
  if (!extensionConnected || !installId) return stored;
  const liveState = await liveProviderLoginState("google_flow", installId);
  if (liveState !== "signed_out") return stored;
  return {
    ...stored,
    state: "needs_login",
    sessionState: stored.accountCount > 0 ? "expired" : "login_required",
    authenticated: false,
    accountIdentifier: null,
  };
}

async function currentGrokStatus(extensionConnected = extensionCompatibility().ok, installId = activeExtensionInstallId()) {
  const stored = await grokSessionStatus({ extensionConnected, extensionInstallId: installId });
  if (!extensionConnected || !installId) return stored;
  const liveState = await liveProviderLoginState("grok", installId);
  if (liveState !== "signed_out") return stored;
  return {
    ...stored,
    authenticated: false,
    sessionState: stored.sessionState === "authenticated" ? "expired" : "login_required",
    accountIdentifier: null,
  };
}

async function connectCurrentFlowAccount(installId = activeExtensionInstallId(), { interactive = false } = {}) {
  installId = preferredExtensionInstallId(installId);
  if (!installId) {
    throw new CharacterFlowError(
      "EXTENSION_NOT_CONNECTED",
      `compatible Extension ${EXPECTED_EXTENSION_VERSION} is not connected`,
      { status: 503, stage: "extension.connect", retryable: true },
    );
  }
  if (!interactive) {
    await flowOnboardingExtensionCommand("ensureFlowTab", { provider: "google_flow" }, 45_000, installId);
  }
  return connectFlowAccount({
    extensionCommand: (action, data, timeoutMs) => flowOnboardingExtensionCommand(action, data, timeoutMs, installId),
    expectedInstallId: installId,
    captureAction: interactive ? "connectProvider" : "harvestLabs",
    captureData: { interactive },
  });
}

async function connectCurrentGrokSession(installId = activeExtensionInstallId(), { interactive = true } = {}) {
  installId = preferredExtensionInstallId(installId);
  if (!installId) {
    const error = new Error(`compatible Extension ${EXPECTED_EXTENSION_VERSION} is not connected`);
    error.code = "EXTENSION_NOT_CONNECTED";
    throw error;
  }
  const captured = await flowOnboardingExtensionCommand(
    "connectProvider",
    { provider: "grok", interactive },
    45_000,
    installId,
  );
  if (!captured?.ok || captured?.requiresLogin) {
    const error = new Error("Sign in to Grok in the opened Chrome tab, then retry.");
    error.code = "GROK_LOGIN_REQUIRED";
    throw error;
  }
  if (captured.installId !== installId) {
    const error = new Error("Selected Grok profile does not match the active Extension profile.");
    error.code = "GROK_PROFILE_MISMATCH";
    throw error;
  }
  return persistGrokSession({
    installId,
    cookieCapture: captured.cookie,
    accountIdentifier: captured.accountIdentifier || "",
  });
}

function safeProviderError(error, provider) {
  const code = typeof error?.code === "string" ? error.code : "PROVIDER_CONNECT_FAILED";
  const allowed = new Map([
    ["EXTENSION_NOT_CONNECTED", [503, "Extension is offline. Reload or reconnect it, then retry.", "reload_extension"]],
    ["EXTENSION_PROFILE_NOT_FOUND", [503, "No browser profile with Blue Viral Main Extension was found.", "reload_extension"]],
    ["EXTENSION_WAKE_TIMEOUT", [504, "The browser opened, but Blue Viral Main Extension did not reconnect in time.", "retry_connect"]],
    ["GROK_LOGIN_REQUIRED", [409, "Sign in to Grok in the opened Chrome tab, then retry.", "complete_login"]],
    ["GROK_PROFILE_MISMATCH", [409, "The active Chrome profile does not match the selected provider profile.", "select_profile"]],
  ]);
  const [status, message, action] = allowed.get(code) || [502, `${provider} connection could not be refreshed.`, "retry_connect"];
  return { status, body: { ok: false, error: { code, message, stage: "provider.connect", retryable: status >= 500, action } } };
}

const flowAccountStatus = createFlowAccountStatusService({
  resolveConnection: async () => {
    const connected = extensionCompatibility().ok;
    if (!connected) return { connected: false, authenticated: false, sessionState: "offline" };
    const extensionInstallId = activeExtensionInstallId();
    const flow = await currentFlowStatus(true, extensionInstallId);
    if (flow.authenticated !== true) {
      return { connected: true, authenticated: false, sessionState: flow.sessionState || "login_required" };
    }
    return {
      connected: true,
      authenticated: true,
      sessionState: "authenticated",
      bindingKey: extensionInstallId,
      accountIdentifier: flow.accountIdentifier || null,
    };
  },
  resolveAccount: async (extensionInstallId) => (await selectFlowAccount({ extensionInstallId, advanceCursor: false })).account,
  refreshAccount: (extensionInstallId) => connectCurrentFlowAccount(extensionInstallId),
  lookupCredits: (account) => getFlowCreditStatus(account),
});

async function selectRunnerFlowAccount(pinnedInstallId = "", signal) {
  const installId = preferredExtensionInstallId(pinnedInstallId);
  if (!installId) throw new Error(`compatible Extension ${EXPECTED_EXTENSION_VERSION} is not connected`);
  if (!resolveExtension(installId)) {
    await browserProfileWake.wake("ensureFlowTab", { provider: "google_flow" }, installId, {
      timeoutMs: EXTENSION_RECONNECT_GRACE_MS,
      signal,
    });
  }
  try {
    const selected = await selectFlowAccount({ extensionInstallId: installId });
    if (!String(selected.account.flowCookie || "").trim().startsWith("[")) {
      await connectCurrentFlowAccount(installId);
      return (await selectFlowAccount({ extensionInstallId: installId })).account;
    }
    return selected.account;
  } catch (error) {
    const recoverableCodes = new Set([
      "FLOW_ACCOUNT_UNAVAILABLE",
      "FLOW_LOGIN_REQUIRED",
      "FLOW_SESSION_UNAVAILABLE",
    ]);
    if (!recoverableCodes.has(error?.code)) throw error;
    await waitForExtension(installId, { timeoutMs: EXTENSION_RECONNECT_GRACE_MS, signal });
    await connectCurrentFlowAccount(installId);
    const selected = await selectFlowAccount({ extensionInstallId: installId });
    return selected.account;
  }
}

async function ensureFreeFlowImageSession(installId, signal = AbortSignal.timeout(90_000)) {
  let account = await selectRunnerFlowAccount(installId, signal);
  try {
    await probeFlowSession(account, signal);
  } catch {
    await connectCurrentFlowAccount(installId);
    account = await selectRunnerFlowAccount(installId, signal);
    await probeFlowSession(account, signal);
  }
  return account;
}

const server = http.createServer(async (request, response) => {
  const origin = String(request.headers.origin || "");
  const url = new URL(request.url || "/", `http://${HOST}:${activePort}`);
  if (request.method === "OPTIONS") {
    const allowedOrigin = isAllowedMediaOrigin(origin);
    const privateNetworkRequested = String(request.headers["access-control-request-private-network"] || "").toLowerCase() === "true";
    response.writeHead(204, {
      ...(allowedOrigin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
      ...(allowedOrigin && privateNetworkRequested ? { "Access-Control-Allow-Private-Network": "true" } : {}),
      "Access-Control-Allow-Headers": "Content-Type, X-File-Name, Authorization",
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    });
    return response.end();
  }
  if (request.method === "GET" && url.pathname === "/api/health") {
    return json(response, 200, {
      service: "blue-viral",
      protocolVersion: EXTENSION_PROTOCOL_VERSION,
      queueRunnerBatchVersion: QUEUE_RUNNER_BATCH_VERSION,
      status: "ok",
      port: activePort,
      appPort: CONFIGURED_APP_PORT,
      adbPort: CONFIGURED_ADB_BRIDGE_PORT,
      instanceId: INSTANCE_ID,
      startedAt: BRIDGE_STARTED_AT,
      extensionConnected: extensionCompatibility().ok,
      extensionVersion: EXPECTED_EXTENSION_VERSION,
      // The Extension does its OWN discovery check against this payload and used to require an
      // exact match on extensionVersion, so relaxing the gate on the Bridge side alone left an
      // older build unable to even find the port. Advertising the floor lets a version-aware
      // Extension see that it is inside the supported range; older builds ignore these fields
      // and keep comparing extensionVersion exactly, which is why they still need an exact match.
      extensionVersionMinimum: MINIMUM_SUPPORTED_EXTENSION_VERSION,
      extensionVersions: {
        main: EXPECTED_EXTENSION_VERSION,
        tiktok: EXPECTED_TIKTOK_EXTENSION_VERSION,
      },
      extensionVersionsMinimum: {
        main: MINIMUM_SUPPORTED_EXTENSION_VERSION,
        tiktok: MINIMUM_SUPPORTED_TIKTOK_EXTENSION_VERSION,
      },
    }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/final-video-logs") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const results = listFinalVideoLogs(MEDIA_DIR, `http://${HOST}:${activePort}`);
      return json(response, 200, { ok: true, data: { results } }, origin);
    } catch (error) {
      return json(response, 500, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "DELETE" && url.pathname === "/api/final-video-logs") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const data = deleteFinalVideoLogs(MEDIA_DIR, {
        id: url.searchParams.get("id"),
        queueItemId: url.searchParams.get("queueItemId"),
      });
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  // Device Manager's per-phone registry. It lived in the browser's localStorage, which is keyed
  // by origin, so a new port or a repackaged build silently wiped every nickname, career, gender
  // and authorization - and the same phones then reappeared as brand-new devices.
  if (request.method === "GET" && url.pathname === "/api/device-registry") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      return json(response, 200, { ok: true, data: listDeviceRegistry() }, origin);
    } catch (error) {
      return json(response, 500, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "PUT" && url.pathname === "/api/device-registry") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const entry = saveDeviceRegistry(String(input.serial || ""), input.entry && typeof input.entry === "object" ? input.entry : {});
      return json(response, 200, { ok: true, data: { entry } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/device-registry/import") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const data = importDeviceRegistry(input.devices && typeof input.devices === "object" ? input.devices : {});
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "DELETE" && url.pathname === "/api/device-registry") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const removed = removeDeviceRegistryEntry(url.searchParams.get("serial") || "");
      return json(response, 200, { ok: true, data: { removed } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/page-settings") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      return json(response, 200, { ok: true, data: getPageSettings(url.searchParams.get("page")) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "PUT" && url.pathname === "/api/page-settings") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: overwritePageSettings(url.searchParams.get("page"), input.settings) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/character-log") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      return json(response, 200, { ok: true, data: { characterLog: getCharacterLog(url.searchParams.get("id")) } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "PUT" && url.pathname === "/api/character-log") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: { characterLog: overwriteCharacterLog(url.searchParams.get("id"), input.character) } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "DELETE" && url.pathname === "/api/character-log") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      return json(response, 200, { ok: true, data: { deleted: deleteCharacterLog(url.searchParams.get("id")) } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/settings/api-keys") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      return json(response, 200, { ok: true, data: await getApiKeyStatus() }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "PUT" && url.pathname === "/api/settings/api-keys") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: await saveApiKeys(input.keys) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/settings/api-keys/delete") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: await deleteApiKey(input.provider) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/settings/api-keys/test") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: await testApiKey(input.provider, input.key) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/content-assistant/tiktok-copy") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, { ok: true, data: await generateTikTokCopy(input) }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }

  // Login/session — ported from BKode_tiktok_ADB's authApi.js/authService.js (see
  // auth-store.mjs for the PBKDF2/session details this mirrors).
  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const result = await authLogin(input.username ?? input.user, input.password);
      return json(response, result.ok ? 200 : result.status || 401, result, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    destroySession(bearerToken(request));
    return json(response, 200, { ok: true }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/auth/me") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    const user = await currentUser(bearerToken(request));
    return user ? json(response, 200, { ok: true, user }, origin) : json(response, 401, { ok: false, error: "session expired" }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/auth/announcements") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    const token = bearerToken(request);
    const user = await currentUser(token);
    if (!user) return json(response, 401, { ok: false, error: "session expired" }, origin);
    const result = await licenseAnnouncements();
    return json(response, result.ok ? 200 : result.status || 502, result, origin);
  }
  if (request.method === "POST" && url.pathname === "/api/auth/change-password") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const result = await changeAuthPassword(bearerToken(request), input.currentPassword, input.newPassword);
      return json(response, result.ok ? 200 : 400, result, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname.startsWith("/media/")) {
    const name = decodeURIComponent(url.pathname.slice("/media/".length));
    if (!/^(?:(?:character|storyboard|final)\/)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) return json(response, 400, { ok: false, error: "invalid media name" }, origin);
    let filePath = path.join(MEDIA_DIR, name);
    try {
      // Keep old database URLs playable after legacy scene clips are moved
      // physically out of final/ and into storyboard/.
      if (!fs.existsSync(filePath) && name.startsWith("final/") && /-scene-\d+-.*\.(?:mp4|webm|mov|m4v)$/i.test(path.basename(name))) {
        filePath = path.join(MEDIA_DIR, "storyboard", path.basename(name));
      }
      const stat = fs.statSync(filePath);
      const extension = path.extname(name).toLowerCase();
      const contentType = extension === ".png" ? "image/png" : extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : extension === ".webp" ? "image/webp" : "video/mp4";
      const common = {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        ...(isAllowedMediaOrigin(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
      };
      const range = request.headers.range;
      if (range) {
        const [startText, endText] = range.replace(/bytes=/, "").split("-");
        const start = Number(startText);
        const end = endText ? Number(endText) : Math.min(start + 1024 * 1024 - 1, stat.size - 1);
        if (!Number.isFinite(start) || start < 0 || end >= stat.size || end < start) {
          response.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
          return response.end();
        }
        response.writeHead(206, { ...common, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
        return fs.createReadStream(filePath, { start, end }).pipe(response);
      }
      response.writeHead(200, { ...common, "Content-Length": stat.size });
      return fs.createReadStream(filePath).pipe(response);
    } catch {
      return json(response, 404, { ok: false, error: "media not found" }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/extension/status") {
    const compatibility = extensionCompatibility();
    const tiktokCompatibility = combinedTikTokCompatibility();
    const bridgeConnected = compatibility.ok;
    const flow = await currentFlowStatus(bridgeConnected, activeExtensionInstallId());
    return json(response, 200, {
      ok: true,
      connected: bridgeConnected,
      bridge: { state: bridgeConnected ? "connected" : "offline", connected: bridgeConnected },
      flow,
      extension: extensionInfo,
      status: lastStatus,
      runners: projectRunnerStatus(),
      compatibility,
      tiktokCompatibility,
      profiles: extensionProfiles(),
    }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/flow/status") {
    const bridgeConnected = extensionCompatibility().ok;
    const flow = await currentFlowStatus(bridgeConnected, activeExtensionInstallId());
    return json(response, 200, {
      ok: true,
      bridge: { state: bridgeConnected ? "connected" : "offline", connected: bridgeConnected },
      flow,
    }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/tiktok/post-web/status") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    const compatibility = combinedTikTokCompatibility();
    const loginState = compatibility.ok
      ? await liveProviderLoginState("tiktok", compatibility.active?.installId || "")
      : "offline";
    return json(response, 200, {
      ok: true,
      data: {
        bridgeConnected: compatibility.ok,
        extensionVersion: compatibility.active?.version || null,
        profileLabel: compatibility.active?.profileLabel || null,
        loginState,
        ready: compatibility.ok && loginState === "signed_in",
      },
    }, origin);
  }
  if (request.method === "GET" && url.pathname === "/api/tiktok/accounts") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const data = url.searchParams.get("refresh") === "1"
        ? await scanAllTikTokAccounts()
        : tikTokAccountPayload();
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      addTikTokPostLog("error", "account.scan", "TikTok account scan failed", { error: cleanError(error) });
      return json(response, 503, { ok: false, error: cleanError(error), data: tikTokAccountPayload() }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/tiktok/accounts/profile") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const installId = String(input.installId || "").trim();
      if (!installId) throw new Error("TikTok account installId is required");
      const account = await scanTikTokAccount(installId, { interactive: true });
      addTikTokPostLog("info", "account.refresh", "Refreshed selected TikTok profile", {
        installId,
        account: account.uniqueId ? `@${account.uniqueId}` : account.profileLabel,
      });
      return json(response, 200, { ok: true, data: { account, ...tikTokAccountPayload() } }, origin);
    } catch (error) {
      addTikTokPostLog("error", "account.refresh", "TikTok profile refresh failed", { error: cleanError(error) });
      return json(response, 409, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/tiktok/accounts/delete") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const data = deleteTikTokAccount(input.account || input);
      addTikTokPostLog("info", "account.delete", "Removed TikTok account from local cache", { installId: data.installId });
      return json(response, 200, { ok: true, data: { ...data, ...tikTokAccountPayload() } }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/tiktok/post-web/logs") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    return json(response, 200, { ok: true, data: { logs: listTikTokPostLogs(url.searchParams.get("limit")) } }, origin);
  }
  if (request.method === "POST" && url.pathname === "/api/tiktok/upload") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const contentType = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
      const extensionByType = new Map([
        ["video/mp4", ".mp4"], ["video/webm", ".webm"], ["video/quicktime", ".mov"],
        ["video/x-m4v", ".m4v"], ["application/octet-stream", ".mp4"],
      ]);
      if (!extensionByType.has(contentType)) throw new Error("unsupported video content type");
      const declaredSize = Number(request.headers["content-length"] || 0);
      if (declaredSize > MAX_TIKTOK_UPLOAD_BYTES) throw new Error("video file is too large");
      const rawName = decodeURIComponent(String(request.headers["x-file-name"] || "video"));
      const baseName = path.basename(rawName).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "video";
      const requestedExtension = path.extname(baseName).toLowerCase();
      const extension = [".mp4", ".webm", ".mov", ".m4v"].includes(requestedExtension)
        ? requestedExtension
        : extensionByType.get(contentType);
      const stem = path.basename(baseName, requestedExtension).slice(0, 60) || "video";
      const filename = `tiktok-upload-${Date.now()}-${Math.random().toString(16).slice(2, 10)}-${stem}${extension}`;
      const finalPath = path.join(MEDIA_DIR, filename);
      const temporaryPath = `${finalPath}.part`;
      let size = 0;
      let descriptor = null;
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      try {
        descriptor = fs.openSync(temporaryPath, "wx", 0o600);
        for await (const chunk of request) {
          size += chunk.length;
          if (size > MAX_TIKTOK_UPLOAD_BYTES) throw new Error("video file is too large");
          fs.writeSync(descriptor, chunk);
        }
        if (!size) throw new Error("video file is empty");
        fs.closeSync(descriptor);
        descriptor = null;
        fs.renameSync(temporaryPath, finalPath);
      } catch (error) {
        if (descriptor !== null) fs.closeSync(descriptor);
        try { fs.unlinkSync(temporaryPath); } catch {}
        throw error;
      }
      return json(response, 201, {
        ok: true,
        data: {
          filename,
          size,
          mediaUrl: `http://${HOST}:${activePort}/media/${encodeURIComponent(filename)}`,
        },
      }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/tiktok/post-web/publish") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    let publishClaim = null;
    try {
      const input = await body(request);
      publishClaim = claimTikTokPublishJob(input.jobId);
      if (publishClaim.status === "completed") {
        addTikTokPostLog("warn", "queue.duplicate", "Suppressed a duplicate TikTok publish request that already completed", {
          jobId: input.jobId,
        });
        return json(response, 200, { ok: true, data: publishClaim.result, duplicateSuppressed: true }, origin);
      }
      if (publishClaim.status === "running") {
        addTikTokPostLog("warn", "queue.duplicate", "Suppressed a simultaneous duplicate TikTok publish request", {
          jobId: input.jobId,
        });
        return json(response, 409, { ok: false, error: "TikTok job is already publishing; duplicate request was blocked" }, origin);
      }
      const finalize = String(input.finalize || "prepare");
      if (!["prepare", "post", "schedule"].includes(finalize)) throw new Error("invalid TikTok finalize mode");
      const mediaUrl = new URL(String(input.mediaUrl || ""));
      if (!(["127.0.0.1", "localhost"].includes(mediaUrl.hostname)
        && mediaUrl.port === String(activePort)
        && mediaUrl.pathname.startsWith("/media/"))) {
        throw new Error("TikTok media must come from the active local Bridge");
      }
      const postCopy = normalizeTikTokPostCopy(input.caption, input.hashtags, 5);
      // Send one already-composed string and no second hashtag payload. This is also
      // compatible with older loaded Extension contexts that concatenate both fields.
      const caption = postCopy.submittedCaption;
      const hashtags = [];
      const captionHashtags = caption.match(/#[^\s#]+/gu) || [];
      // normalizeTikTokPostCopy already trims to five unique tags. Refuse to dispatch rather
      // than let a caption nobody approved reach TikTok if that ever stops holding.
      if (captionHashtags.length > 5) {
        throw new Error(`TikTok caption carries ${captionHashtags.length} hashtags; the limit is 5`);
      }
      const scheduleAt = String(input.scheduleAt || "");
      if (finalize === "schedule") {
        const time = Date.parse(scheduleAt);
        if (!Number.isFinite(time) || time < Date.now() + 20 * 60 * 1000 || time > Date.now() + 10 * 24 * 60 * 60 * 1000) {
          throw new Error("TikTok schedule must be 20 minutes to 10 days from now");
        }
      }
      const queuedAccount = normalizeTikTokAccount(input.account);
      if (!queuedAccount) throw new Error("Select a TikTok account before running the Queue");
      // Summarise the exact caption BEFORE any browser profile is woken, so the log shows what
      // this run will post even when waking, the account scan, or the Extension itself fails.
      addTikTokPostLog(
        "info",
        "queue.caption",
        `Caption ที่จะโพสต์ (${captionHashtags.length}/5 Hashtags): ${caption}`,
        {
          jobId: input.jobId,
          account: queuedAccount.uniqueId ? `@${queuedAccount.uniqueId}` : queuedAccount.profileLabel,
          caption,
          hashtags: captionHashtags.join(" "),
          hashtagCount: captionHashtags.length,
        },
      );
      // Queue rows can survive an Extension reload and still contain its retired installId.
      // Follow the latest connected cache row for the same TikTok handle before resolving the
      // browser profile. This preserves the account lock while avoiding a dead Extension id.
      const account = newestSavedTikTokAccount(queuedAccount);
      const accountRole = tikTokRoleForInstallId(account.installId);
      const installId = browserProfileWake.liveInstallId(account.installId, accountRole) || account.installId;
      if (account.installId !== queuedAccount.installId) {
        addTikTokPostLog("info", "queue.remap", "Using the latest Extension profile for the locked TikTok account", {
          jobId: input.jobId,
          from: queuedAccount.installId,
          to: account.installId,
          account: account.uniqueId ? `@${account.uniqueId}` : account.profileLabel,
        });
      }
      const knownProfile = extensionProfiles().find((profile) => profile.installId === installId && profileSupportsTikTok(profile));
      if (!knownProfile?.compatible) throw new Error(`Selected TikTok profile is not available (${account.profileLabel})`);
      const liveAccount = await scanTikTokAccount(installId, { interactive: true });
      // Only a POSITIVE mismatch blocks the run: the live profile reports a different handle,
      // i.e. the browser profile really is signed into another account. An unreadable identity
      // is not evidence of a mismatch - it just means the scan could not see a page carrying
      // the handle (a Studio/upload tab, or a render that had not rehydrated yet) - and
      // failing on it made a correct, signed-in profile unpostable.
      if (account.uniqueId && liveAccount.uniqueId && liveAccount.uniqueId !== account.uniqueId) {
        throw new Error(`TikTok account mismatch: Queue is locked to @${account.uniqueId}, but this profile is @${liveAccount.uniqueId}`);
      }
      if (account.uniqueId && !liveAccount.uniqueId) {
        addTikTokPostLog("warn", "queue.identity", "Could not read the TikTok handle from the profile; continuing on the locked account", {
          jobId: input.jobId,
          installId,
          account: `@${account.uniqueId}`,
        });
      }
      const loginState = await liveProviderLoginState("tiktok", installId);
      if (loginState !== "signed_in" || liveAccount.loginState !== "signed_in") {
        throw new Error("TikTok is not signed in on the selected Extension/Profile");
      }
      const settings = {
        aiLabel: Boolean(input.settings?.aiLabel),
        disclose: Boolean(input.settings?.disclose),
        yourBrand: Boolean(input.settings?.yourBrand),
        brandedContent: Boolean(input.settings?.brandedContent),
      };
      if (settings.disclose && !settings.yourBrand && !settings.brandedContent) {
        throw new Error("Content disclosure requires Your brand or Branded content");
      }
      addTikTokPostLog("info", "queue.dispatch", "Dispatching TikTok job to locked Extension/Profile", {
        jobId: input.jobId,
        installId,
        account: account.uniqueId ? `@${account.uniqueId}` : account.profileLabel,
        finalize,
        basket: "disabled",
      });
      const data = await command("publishTikTok", {
        mediaUrl: mediaUrl.href,
        caption,
        hashtags,
        finalize,
        scheduleAt,
        settings,
        basketDisabled: true,
      }, 6 * 60 * 1000, installId);
      addTikTokPostLog("info", "queue.complete", "TikTok job finished", {
        jobId: input.jobId,
        installId,
        account: account.uniqueId ? `@${account.uniqueId}` : account.profileLabel,
        steps: Array.isArray(data?.steps) ? data.steps.join(", ") : "",
        note: data?.note,
      });
      try {
        completeTikTokPublishJob(publishClaim, data);
      } catch (completionError) {
        // The clip has already been posted. Keep the running marker as a safety
        // barrier and still return success; releasing it here could repost on retry.
        addTikTokPostLog("error", "queue.idempotency", "TikTok completed but its idempotency result could not be saved; duplicate retries remain blocked", {
          jobId: input.jobId,
          error: cleanError(completionError),
        });
        publishClaim = null;
      }
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      failTikTokPublishJob(publishClaim);
      addTikTokPostLog("error", "queue.failed", "TikTok job failed", { error: cleanError(error) });
      return json(response, 409, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/flow/account-status") {
    if (!WEB_ORIGINS.has(origin)) {
      return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    }
    const force = url.searchParams.get("refresh") === "1";
    return json(response, 200, { ok: true, data: await flowAccountStatus.get({ force }) }, origin);
  }
  if (request.method === "POST" && url.pathname === "/api/flow/connect") {
    if (!WEB_ORIGINS.has(origin) && !isAllowedExtensionOrigin(origin)) {
      return json(response, 403, {
        ok: false,
        error: {
          code: "ORIGIN_NOT_ALLOWED",
          message: "origin is not allowed",
          stage: "request",
          retryable: false,
        },
      }, origin);
    }
    try {
      const input = await body(request);
      await connectCurrentFlowAccount(activeExtensionInstallId(), { interactive: input.interactive !== false });
      flowAccountStatus.invalidate();
      const accountStatus = await flowAccountStatus.get({ force: true });
      const flow = await currentFlowStatus(true, activeExtensionInstallId());
      return json(response, 200, { ok: true, flow, accountStatus }, origin);
    } catch (error) {
      const failure = publicCharacterFlowError(error);
      const actionByCode = {
        EXTENSION_NOT_CONNECTED: "reload_extension",
        FLOW_LOGIN_REQUIRED: "complete_login",
        FLOW_PROFILE_MISMATCH: "select_profile",
        FLOW_SESSION_UNAVAILABLE: "retry_connect",
      };
      if (failure.body?.error) {
        failure.body.error.action = actionByCode[failure.body.error.code] || "retry_connect";
      }
      const flow = await currentFlowStatus(extensionCompatibility().ok, activeExtensionInstallId());
      return json(response, failure.status, { ...failure.body, flow }, origin);
    }
  }
  if (request.method === "GET" && url.pathname === "/api/grok/status") {
    if (!WEB_ORIGINS.has(origin) && !isAllowedExtensionOrigin(origin)) {
      return json(response, 403, { ok: false, error: { code: "ORIGIN_NOT_ALLOWED", message: "origin is not allowed", stage: "request", retryable: false } }, origin);
    }
    const data = await currentGrokStatus(extensionCompatibility().ok, activeExtensionInstallId());
    return json(response, 200, { ok: true, data }, origin);
  }
  if (request.method === "POST" && url.pathname === "/api/grok/connect") {
    if (!WEB_ORIGINS.has(origin) && !isAllowedExtensionOrigin(origin)) {
      return json(response, 403, { ok: false, error: { code: "ORIGIN_NOT_ALLOWED", message: "origin is not allowed", stage: "request", retryable: false } }, origin);
    }
    try {
      const input = await body(request);
      const data = await connectCurrentGrokSession(activeExtensionInstallId(), { interactive: input.interactive !== false });
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      const failure = safeProviderError(error, "Grok");
      const data = await currentGrokStatus(extensionCompatibility().ok, activeExtensionInstallId());
      return json(response, failure.status, { ...failure.body, data }, origin);
    }
  }
  // A/B harness for Flow's new batchexecute room-creation RPC (jHPbke on flow.google.com).
  //   ?mode=A - the Extension performs the call inside the Flow page.
  //   ?mode=B - the Extension only reads the page's at/f.sid/bl and THIS process calls Flow,
  //             which is how the old labs.google integration was built.
  // Same input, same output shape, so the two can be compared directly on a real account.
  if (request.method === "POST" && url.pathname === "/api/flow/create-room") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    const startedAt = Date.now();
    try {
      const input = await body(request);
      const mode = String(input.mode || "A").toUpperCase() === "B" ? "B" : "A";
      const title = String(input.title || `Blue Viral ${new Date().toISOString().slice(0, 16)}`).slice(0, 120);
      const installId = preferredExtensionInstallId(String(input.installId || ""));

      if (mode === "A") {
        const data = await command("flowRoomCreate", { title }, 90_000, installId);
        return json(response, 200, { ok: true, mode, ms: Date.now() - startedAt, ...data }, origin);
      }

      const tokens = await command("flowWebTokens", {}, 60_000, installId);
      const account = (await selectFlowAccount({ extensionInstallId: installId, advanceCursor: false })).account;
      const cookie = String(account?.cookie || "");
      if (!cookie) throw new Error("no Flow cookie stored for this profile");

      const params = new URLSearchParams({
        rpcids: "jHPbke",
        "source-path": "/",
        bl: String(tokens.bl || ""),
        hl: String(tokens.hl || "en"),
        _reqid: String(Math.floor(Math.random() * 900000) + 100000),
        rt: "c",
      });
      if (tokens.sid) params.set("f.sid", String(tokens.sid));
      const inner = JSON.stringify(["projects/*", [null, [title]], [null, 22]]);
      const freq = JSON.stringify([[["jHPbke", inner, null, "generic"]]]);

      const flowResponse = await fetch(`https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Same-Domain": "1",
          Origin: "https://flow.google.com",
          Referer: "https://flow.google.com/",
          Cookie: cookie,
        },
        body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(String(tokens.at || ""))}&`,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await flowResponse.text();
      if (!flowResponse.ok) throw new Error(`Flow returned HTTP ${flowResponse.status}: ${text.slice(0, 200)}`);
      const frame = /\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s.exec(text);
      if (!frame) throw new Error(`jHPbke frame not found: ${text.slice(0, 200)}`);
      const payload = JSON.parse(JSON.parse(`"${frame[1]}"`));
      const projectId = Array.isArray(payload) ? String(payload[0] || "") : "";
      if (!projectId) throw new Error(`no projectId in response: ${text.slice(0, 200)}`);
      return json(response, 200, { ok: true, mode, ms: Date.now() - startedAt, projectId, title }, origin);
    } catch (error) {
      return json(response, 200, { ok: false, ms: Date.now() - startedAt, error: cleanError(error) }, origin);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/extension/command") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      return json(response, 200, {
        ok: true,
        data: await command(input.action, input, 10_000, String(input.installId || "")),
      }, origin);
    } catch (error) {
      return json(response, 400, { ok: false, error: error instanceof Error ? error.message : "command failed" }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/flow/generate") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    const controller = new AbortController();
    response.on("close", () => { if (!response.writableEnded) controller.abort(); });
    try {
      const input = await body(request);
      const data = await generateFlowMedia(input, {
        extensionCommand: command, signal: controller.signal, mediaDir: MEDIA_DIR,
        mediaBaseUrl: `http://${HOST}:${activePort}`,
        accountProvider: selectRunnerFlowAccount,
        refreshAccount: connectCurrentFlowAccount,
      });
      flowAccountStatus.invalidate();
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      return json(response, 502, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/runner/preflight") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const contract = await nextQueueVideoContract();
      if (!resolveExtension()) {
        const candidate = extensionProfiles()
          .filter((profile) => profile.compatible)
          .sort((left, right) => String(right.lastSeen || "").localeCompare(String(left.lastSeen || "")))[0];
        if (!candidate) throw extensionUnavailableError();
        await browserProfileWake.wake(
          contract.provider === "grok" ? "connectProvider" : "ensureFlowTab",
          { provider: contract.provider === "grok" ? "grok" : "google_flow" },
          candidate.installId,
          { timeoutMs: EXTENSION_RECONNECT_GRACE_MS },
        );
      }
      const compatibility = requireExactExtension(extensionCompatibility());
      const promptApi = contract.videoPromptMode === "api-assisted"
        ? await assertPromptApiKeyConfigured()
        : { ready: true, mode: "local-template", providers: [] };
      const installId = compatibility.active?.installId || "";
      if (contract.provider === "grok") {
        const grok = await currentGrokStatus(true, installId);
        if (!grok.authenticated || grok.generationEnabled !== true) {
          const error = new Error("Grok is not connected in the active Extension profile");
          error.code = "GROK_LOGIN_REQUIRED";
          error.action = "connect_grok";
          throw error;
        }
        const usesFreeFlowImage = contract.grokImageProvider === "google-flow";
        if (usesFreeFlowImage) await ensureFreeFlowImageSession(installId);
        return json(response, 200, { ok: true, data: {
          ready: true,
          authenticated: true,
          provider: "grok",
          grok,
          imageGeneration: { provider: usesFreeFlowImage ? "google-flow" : "grok", free: usesFreeFlowImage },
          profile: { installId, label: compatibility.active?.profileLabel || "Grok profile" },
          protocolVersion: EXTENSION_PROTOCOL_VERSION,
          extensionVersion: EXPECTED_EXTENSION_VERSION,
          promptApi,
          video: contract,
        } }, origin);
      }
      const creditRequired = contract.creditRequired !== false;
      const video = { ...resolveVideoConfig(contract), creditRequired };
      assertStoryboardVideoCompatibility(video);
      const readiness = await ensureRunnerSessionReady({
        installId,
        status: () => flowConnectionStatus({ extensionConnected: true, extensionInstallId: installId }),
        select: async () => (await selectFlowAccount({ extensionInstallId: installId })).account,
        refresh: async () => {
          await waitForExtension(installId, { timeoutMs: EXTENSION_RECONNECT_GRACE_MS });
          return connectCurrentFlowAccount(installId);
        },
        probe: (account) => probeFlowSession(account),
        requireCredits: creditRequired,
        credits: (account) => flowAccountStatus.get({
          force: true,
          failClosed: creditRequired,
          expectedBindingKey: installId,
          expectedAccountIdentity: account.id || account.email,
        }),
      });
      const account = readiness.account;
      return json(response, 200, { ok: true, data: {
        ready: true,
        authenticated: true,
        refreshed: readiness.refreshed,
        flow: readiness.flow,
        credits: {
          required: creditRequired,
          remainingCredits: readiness.creditStatus?.remainingCredits ?? null,
          checkedAt: readiness.creditStatus?.checkedAt ?? null,
          freshness: readiness.creditStatus?.freshness ?? "unavailable",
        },
        profile: { installId: account.installId, label: compatibility.active?.profileLabel || "Flow profile" },
        protocolVersion: EXTENSION_PROTOCOL_VERSION,
        extensionVersion: EXPECTED_EXTENSION_VERSION,
        promptApi,
        video,
      } }, origin);
    } catch (error) {
      return json(response, 409, {
        ok: false,
        data: {
          ready: false,
          authenticated: false,
          code: error?.code || "RUNNER_PREFLIGHT_FAILED",
          action: error?.action || "reconnect_flow",
        },
        error: cleanError(error),
      }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/runner/start") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const queueItemIds = Array.isArray(input.queueItemIds)
        ? [...new Set(input.queueItemIds.map((value) => String(value || "").trim()).filter(Boolean))]
        : [String(input.queueItemId || "").trim()].filter(Boolean);
      if (!queueItemIds.length || queueItemIds.length > 150) throw new Error("queueItemIds must contain between 1 and 150 jobs");
      if (input.provider === "grok") {
        if (queueItemIds.length !== 1) throw new Error("Grok queue starts one Project at a time");
        const pinnedInstallId = activeExtensionInstallId();
        const grokImageProvider = input.grokImageProvider === "google-flow" ? "google-flow" : "grok";
        const grok = await currentGrokStatus(true, pinnedInstallId);
        if (!pinnedInstallId || !grok.authenticated || grok.generationEnabled !== true) {
          throw Object.assign(new Error("Grok is not connected in the active Extension profile"), { code: "GROK_LOGIN_REQUIRED" });
        }
        if (grokImageProvider === "google-flow") await ensureFreeFlowImageSession(pinnedInstallId);
        const runners = startProjectRunners(queueItemIds, {
          extensionCommand: command,
          extensionInstallId: pinnedInstallId,
          grokSessionProvider: grokSessionCredentials,
          accountProvider: grokImageProvider === "google-flow"
            ? (signal) => selectRunnerFlowAccount(pinnedInstallId, signal)
            : undefined,
          refreshAccount: grokImageProvider === "google-flow"
            ? () => connectCurrentFlowAccount(pinnedInstallId)
            : undefined,
          onGenerationTerminal: grokImageProvider === "google-flow"
            ? async () => flowAccountStatus.invalidate(pinnedInstallId)
            : undefined,
          mediaDir: MEDIA_DIR,
          mediaBaseUrl: `http://${HOST}:${activePort}`,
          appBaseUrl: String(process.env.BLUE_VIRAL_APP_URL || "http://localhost:3000").replace(/\/$/, ""),
        });
        return json(response, 202, { ok: true, data: { runners, runner: runners[0] } }, origin);
      }
      const pinnedAccount = await selectRunnerFlowAccount();
      const pinnedInstallId = pinnedAccount.installId;
      const creditRequired = input.creditRequired !== false || !isCreditFreeFlowVideoModel(input.videoModel);
      await flowAccountStatus.get({
        force: true,
        failClosed: creditRequired,
        expectedBindingKey: pinnedInstallId,
        expectedAccountIdentity: pinnedAccount.id || pinnedAccount.email,
      });
      const runners = startProjectRunners(queueItemIds, {
        extensionCommand: serializedFlowExtensionCommand, mediaDir: MEDIA_DIR, mediaBaseUrl: `http://${HOST}:${activePort}`,
        accountProvider: (signal) => selectRunnerFlowAccount(pinnedInstallId, signal),
        refreshAccount: () => connectCurrentFlowAccount(pinnedInstallId),
        appBaseUrl: String(process.env.BLUE_VIRAL_APP_URL || "http://localhost:3000").replace(/\/$/, ""),
        onGenerationTerminal: async () => {
          flowAccountStatus.invalidate(pinnedInstallId);
        },
      });
      return json(response, 202, { ok: true, data: { runners, runner: runners[0] } }, origin);
    } catch (error) {
      return json(response, 409, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/runner/stop") {
    if (!WEB_ORIGINS.has(origin)) return json(response, 403, { ok: false, error: "origin is not allowed" }, origin);
    try {
      const input = await body(request);
      const queueItemIds = (Array.isArray(input.queueItemIds) ? input.queueItemIds : [input.queueItemId])
        .map((value) => String(value || "").trim()).filter(Boolean);
      if (!queueItemIds.length) throw new Error("queueItemIds are required");
      let runners = [];
      try { runners = stopProjectRunners(queueItemIds); } catch { runners = []; }
      // Stop must work unconditionally, even for a queue item the database
      // still calls "processing" but this Bridge process has no in-memory
      // runner for (e.g. it was orphaned by an earlier Bridge restart) —
      // there is nothing left to abort, so force those specific items to
      // "stopped" directly instead of leaving Stop unusable for them.
      const stoppedIds = new Set(runners.map((runner) => runner.queueItemId));
      const orphanedIds = queueItemIds.filter((id) => !stoppedIds.has(id));
      const forcedStoppedIds = [];
      const forceStopFailedIds = [];
      if (orphanedIds.length) {
        const appBaseUrl = String(process.env.BLUE_VIRAL_APP_URL || "http://localhost:3000").replace(/\/$/, "");
        // Sequential, not Promise.all: each of these is a multi-table D1
        // batch UPDATE, and firing several at once against the same local
        // database can genuinely collide and fail under real load — that
        // previously left some Stopped clicks silently doing nothing for
        // part of the batch with no visible reason why.
        for (const queueItemId of orphanedIds) {
          const ok = await forceQueueItemTerminal(
            appBaseUrl, queueItemId, "queue.stopped",
            "Stopped: no active runner was found for this job (it may have been orphaned by a Bridge restart).",
          );
          (ok ? forcedStoppedIds : forceStopFailedIds).push(queueItemId);
        }
      }
      return json(response, 200, { ok: true, data: { runners, runner: runners[0], forcedStoppedIds, forceStopFailedIds } }, origin);
    } catch (error) {
      return json(response, 409, { ok: false, error: cleanError(error) }, origin);
    }
  }
  if (request.method === "POST" && url.pathname === "/api/character/generate") {
    if (!WEB_ORIGINS.has(origin)) {
      return json(response, 403, {
        ok: false,
        error: {
          code: "ORIGIN_NOT_ALLOWED",
          message: "origin is not allowed",
          stage: "request",
          retryable: false,
        },
      }, origin);
    }
    if (characterGenerationActive) {
      return json(response, 409, {
        ok: false,
        error: {
          code: "GENERATION_IN_PROGRESS",
          message: "กำลังสร้างตัวละครอยู่ กรุณารอให้งานปัจจุบันเสร็จก่อน",
          stage: "request",
          retryable: true,
        },
      }, origin);
    }
    characterGenerationActive = true;
    try {
      const input = await body(request);
      const data = await runCharacterGenerate(input, {
        extensionCommand: characterExtensionCommand,
        refreshFlowSession: connectCurrentFlowAccount,
        extensionInstallId: preferredExtensionInstallId(),
        mediaDir: MEDIA_DIR,
        mediaBaseUrl: `http://${HOST}:${activePort}`,
      });
      flowAccountStatus.invalidate();
      return json(response, 200, { ok: true, data }, origin);
    } catch (error) {
      const failure = publicCharacterFlowError(error);
      return json(response, failure.status, failure.body, origin);
    } finally {
      characterGenerationActive = false;
    }
  }
  return json(response, 404, { ok: false, error: "not found" }, origin);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES });
server.on("upgrade", (request, socket, head) => {
  const origin = String(request.headers.origin || "");
  if (request.url !== "/ws/extension" || !isAllowedExtensionOrigin(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
});

wss.on("connection", (socket) => {
  extensionSockets.add(socket);
  socket.on("message", (raw, binary) => {
    if (binary || raw.length > MAX_BYTES) return;
    try {
      const message = JSON.parse(raw.toString("utf8"));
      if (message?.v !== EXTENSION_PROTOCOL_VERSION || typeof message?.type !== "string") return;
      if (message.type === "ext.hello") {
        socket.blueViralInfo = message.data || null;
        const meta = registerExtension(socket, socket.blueViralInfo);
        browserProfileWake.rememberConnected(meta);
        if (meta.compatible && meta.extensionRole === MAIN_EXTENSION_ROLE) {
          extensionInfo = socket.blueViralInfo;
          lastStatus = socket.blueViralStatus || null;
        }
        sendBridgeHeartbeat(socket);
      }
      if (message.type === "ext.ping") {
        touchExtension(socket);
        socket.send(JSON.stringify({
          v: EXTENSION_PROTOCOL_VERSION,
          type: "ext.pong",
          jobId: message.jobId || null,
          data: { receivedAt: new Date().toISOString() },
        }));
      }
      if (message.type === "ext.pong" && message.jobId && heartbeatPending.has(message.jobId)) {
        const heartbeat = heartbeatPending.get(message.jobId);
        heartbeatPending.delete(message.jobId);
        clearTimeout(heartbeat.timer);
        heartbeatMisses.set(socket, 0);
        markExtensionHeartbeat(socket, "bridge");
      }
      if (message.type === "ext.status") {
        touchExtension(socket);
        socket.blueViralStatus = message.data || null;
        if (resolveExtension("", { role: MAIN_EXTENSION_ROLE })?.socket === socket) lastStatus = socket.blueViralStatus;
      }
      if (message.jobId && pending.has(message.jobId) && ["ext.result", "ext.error"].includes(message.type)) {
        const job = pending.get(message.jobId);
        pending.delete(message.jobId);
        clearTimeout(job.timer);
        if (message.type === "ext.error") {
          const error = new Error(message.data?.message || "extension error");
          error.code = String(message.data?.code || "EXTENSION_COMMAND_FAILED");
          job.reject(error);
        }
        else job.resolve(message.data || {});
      }
    } catch {
      // Invalid messages are intentionally ignored. Never log provider page data.
    }
  });
  socket.on("close", (code) => {
    extensionSockets.delete(socket);
    unregisterExtension(socket, { code, category: closeReasonCategory(code) });
    for (const [jobId, heartbeat] of heartbeatPending) {
      if (heartbeat.socket !== socket) continue;
      heartbeatPending.delete(jobId);
      clearTimeout(heartbeat.timer);
    }
    for (const [jobId, job] of pending) {
      if (job.socket !== socket) continue;
      pending.delete(jobId);
      clearTimeout(job.timer);
      const error = new Error("extension disconnected while the command was running");
      error.code = "EXTENSION_DISCONNECTED";
      job.reject(error);
    }
    const replacement = resolveExtension("", { role: MAIN_EXTENSION_ROLE });
    extensionInfo = replacement?.socket?.blueViralInfo || null;
    lastStatus = replacement?.socket?.blueViralStatus || null;
  });
});

async function reusableBridgeAt(port) {
  try {
    const response = await fetch(`http://${HOST}:${port}/api/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1_500),
    });
    const health = await response.json();
    return response.ok
      && health?.service === "blue-viral"
      && Number(health?.protocolVersion) === EXTENSION_PROTOCOL_VERSION
      && Number(health?.queueRunnerBatchVersion) === QUEUE_RUNNER_BATCH_VERSION
      && health?.extensionVersion === EXPECTED_EXTENSION_VERSION;
  } catch {
    return false;
  }
}

// Windows does not always report a taken port as EADDRINUSE. When another process holds the
// port on 0.0.0.0 with exclusive access, a later bind to the more specific 127.0.0.1 comes
// back as EACCES instead — and the same code is used for ports inside a Windows/Hyper-V
// reserved range. Both mean exactly what EADDRINUSE means for us ("this port is unusable,
// try the next one"), but only EADDRINUSE was handled, so the bridge threw out of this
// handler and the process died on startup. Seen live: an unrelated app (xiaowei.exe) bound
// 0.0.0.0:22222, the bridge exited with EACCES, and the whole app then showed "Local Bridge
// ไม่ทำงาน" with the Extension offline and queue items left stuck on Processing.
const PORT_UNAVAILABLE_CODES = new Set(["EADDRINUSE", "EACCES"]);

function listenBridge() {
  server.once("error", async (error) => {
    const canScan =
      PORT_UNAVAILABLE_CODES.has(error?.code)
      && !process.env.BLUE_VIRAL_BRIDGE_PORT
      && activePort < DEFAULT_PORT + PORT_SCAN_SPAN;
    if (!canScan) throw error;
    if (await reusableBridgeAt(activePort)) {
      process.stdout.write(`Blue Viral Bridge ${EXPECTED_EXTENSION_VERSION} already running at http://${HOST}:${activePort}; reusing it\n`);
      process.exitCode = 0;
      return;
    }
    activePort += 1;
    listenBridge();
  });
  server.listen(activePort, HOST, () => {
    process.stdout.write(`Blue Viral Bridge ready at http://${HOST}:${activePort}\n`);
  });
}

listenBridge();
