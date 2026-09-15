import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const EXTENSION_PROTOCOL_VERSION = 4;
export const MAIN_EXTENSION_ROLE = "main";
export const TIKTOK_EXTENSION_ROLE = "tiktok";
export const EXPECTED_EXTENSION_VERSION = "0.17.9";
export const EXPECTED_TIKTOK_EXTENSION_VERSION = "0.1.0";

// How many PREVIOUS released versions stay connectable alongside the current one.
export const SUPPORTED_VERSION_DEPTH = 10;

// The oldest version still allowed to connect. Anything from here up to EXPECTED_EXTENSION_VERSION
// is accepted, so a Chrome that is a few builds behind keeps working instead of going dark the
// moment the source version is bumped - the exact-match gate this replaces meant every bump
// silently disconnected any Chrome that had not been reloaded yet.
//
// A floor rather than a hand-written list of releases: the stored profiles on this machine alone
// show 0.15.3, 0.15.4, 0.15.7, 0.15.8, 0.16.0, 0.17.0 and 0.17.9, and a curated list would have
// locked out every real build nobody remembered to write down. Raise this floor when an old build
// genuinely stops working - that is the deliberate act of dropping support for it.
export const MINIMUM_SUPPORTED_EXTENSION_VERSION = "0.15.3";
export const MINIMUM_SUPPORTED_TIKTOK_EXTENSION_VERSION = "0.1.0";

// Versions observed in the wild, newest first. Documentation only - the floor above is the gate.
export const EXTENSION_VERSION_HISTORY = Object.freeze([
  "0.17.9", "0.17.8", "0.17.7", "0.17.6", "0.17.5", "0.17.4", "0.17.3", "0.17.2", "0.17.1", "0.17.0", "0.16.0", "0.15.8", "0.15.7", "0.15.4", "0.15.3",
]);

// Compares dotted numeric versions. Non-numeric or missing parts read as 0, and a version that
// cannot be parsed at all sorts below everything so it fails the floor rather than passing it.
function compareVersions(left, right) {
  const parse = (value) => String(value || "").trim().split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function versionWithinWindow(version, minimum, current) {
  const value = String(version || "").trim();
  if (!/^\d+(?:\.\d+)*$/.test(value)) return false;
  return compareVersions(value, minimum) >= 0 && compareVersions(value, current) <= 0;
}

// Capabilities that EVERY version in the support window has carried. A build missing one of
// these cannot run a job at all, so it stays a hard incompatibility.
export const BASELINE_FLOW_CAPABILITIES = Object.freeze([
  "ping", "status", "ensureFlowTab", "harvestLabs", "mintCaptcha", "refreshCaptcha", "connectProvider", "generateGrok",
  "scanTikTokProfile", "publishTikTok",
]);
// The full current set. Anything here beyond the baseline was added later, so an older but
// supported build may legitimately not advertise it: those are reported as optionalCapabilities
// that are absent, and the feature needing one fails when it is used rather than blocking the
// whole connection. A capability OUTSIDE this list is still an error - that is an unknown build.
export const REQUIRED_FLOW_CAPABILITIES = Object.freeze([
  ...BASELINE_FLOW_CAPABILITIES, "flowRoomCreate", "flowWebTokens", "flowVideoSubmit", "flowMediaPoll",
]);
export const BASELINE_TIKTOK_CAPABILITIES = Object.freeze([
  "ping", "status", "scanTikTokProfile", "publishTikTok",
]);
export const REQUIRED_TIKTOK_CAPABILITIES = BASELINE_TIKTOK_CAPABILITIES;

export function extensionContract(role = MAIN_EXTENSION_ROLE) {
  if (role === TIKTOK_EXTENSION_ROLE) return {
    role,
    version: EXPECTED_TIKTOK_EXTENSION_VERSION,
    minimumVersion: MINIMUM_SUPPORTED_TIKTOK_EXTENSION_VERSION,
    capabilities: REQUIRED_TIKTOK_CAPABILITIES,
    baselineCapabilities: BASELINE_TIKTOK_CAPABILITIES,
    label: "Support Extension",
  };
  return {
    role: MAIN_EXTENSION_ROLE,
    version: EXPECTED_EXTENSION_VERSION,
    minimumVersion: MINIMUM_SUPPORTED_EXTENSION_VERSION,
    capabilities: REQUIRED_FLOW_CAPABILITIES,
    baselineCapabilities: BASELINE_FLOW_CAPABILITIES,
    label: "Main Extension",
  };
}

const PROFILE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PROFILE_ROWS = 12;

const sockets = new Map();
const waiters = new Set();
const profileFile = path.resolve(process.env.BLUE_VIRAL_EXTENSION_PROFILES_FILE
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral", "extension-profiles.json"));

function readProfiles() {
  try {
    const parsed = JSON.parse(fs.readFileSync(profileFile, "utf8")) || {};
    const now = Date.now();
    const rows = Object.entries(parsed)
      .filter(([, profile]) => {
        const lastSeen = Date.parse(profile?.lastSeen || profile?.lastDisconnectAt || profile?.lastConnectedAt || profile?.firstSeen || "");
        return Number.isFinite(lastSeen) && now - lastSeen <= PROFILE_RETENTION_MS;
      })
      .sort((left, right) => Date.parse(right[1]?.lastSeen || "") - Date.parse(left[1]?.lastSeen || ""))
      .slice(0, MAX_PROFILE_ROWS);
    return Object.fromEntries(rows);
  } catch {
    return {};
  }
}

function writeProfiles(rows) {
  fs.mkdirSync(path.dirname(profileFile), { recursive: true });
  fs.writeFileSync(profileFile, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
}

function persist(meta) {
  if (!meta?.installId) return;
  const rows = readProfiles();
  const prior = rows[meta.installId] || {};
  rows[meta.installId] = {
    ...prior,
    installId: meta.installId,
    profileLabel: meta.profileLabel,
    extensionRole: meta.extensionRole,
    version: meta.version,
    protocolVersion: meta.protocolVersion,
    capabilities: meta.capabilities,
    missingCapabilities: meta.missingCapabilities,
    unexpectedCapabilities: meta.unexpectedCapabilities,
    duplicateCapabilities: meta.duplicateCapabilities,
    malformedCapabilities: meta.malformedCapabilities,
    compatible: meta.compatible,
    compatibilityError: meta.compatibilityError,
    connected: meta.connected,
    reconnectCount: meta.reconnectCount || 0,
    lastConnectedAt: meta.connectedAt || prior.lastConnectedAt || null,
    lastDisconnectAt: meta.lastDisconnectAt || prior.lastDisconnectAt || null,
    lastCloseCode: meta.lastCloseCode ?? prior.lastCloseCode ?? null,
    lastCloseCategory: meta.lastCloseCategory || prior.lastCloseCategory || null,
    browser: meta.browser || prior.browser || null,
    browserProfileLabel: meta.browserProfileLabel || prior.browserProfileLabel || null,
    userDataDir: meta.userDataDir || prior.userDataDir || null,
    profileDirectory: meta.profileDirectory || prior.profileDirectory || null,
    profileDir: meta.profileDir || prior.profileDir || null,
    firstSeen: prior.firstSeen || meta.connectedAt,
    lastSeen: meta.lastSeen,
  };
  writeProfiles(rows);
}

export function rememberExtensionProfileBinding(installId, profile = {}) {
  const target = String(installId || "").trim().slice(0, 128);
  const userDataDir = String(profile.userDataDir || "").trim();
  const profileDirectory = String(profile.profileDirectory || "").trim();
  const profileDir = String(profile.profileDir || "").trim();
  if (!target || !userDataDir || !profileDirectory || !profileDir) return null;
  const rows = readProfiles();
  const prior = rows[target] || {};
  rows[target] = {
    ...prior,
    installId: target,
    profileLabel: prior.profileLabel || String(profile.profileLabel || profileDirectory).slice(0, 80),
    browserProfileLabel: String(profile.profileLabel || prior.browserProfileLabel || profileDirectory).slice(0, 80),
    browser: String(profile.browser || prior.browser || "chrome"),
    userDataDir,
    profileDirectory,
    profileDir,
    lastSeen: prior.lastSeen || new Date().toISOString(),
  };
  writeProfiles(rows);
  const live = [...sockets.values()].find((meta) => meta.installId === target);
  if (live) Object.assign(live, {
    browser: rows[target].browser,
    browserProfileLabel: rows[target].browserProfileLabel,
    userDataDir,
    profileDirectory,
    profileDir,
  });
  return rows[target];
}

export function evaluateExtensionHello(hello = {}) {
  const installId = typeof hello.installId === "string" ? hello.installId.trim().slice(0, 128) : "";
  const version = String(hello.version || hello.extensionVersion || "").trim();
  const protocolVersion = Number(hello.protocolVersion || 0);
  const rawCapabilities = hello.capabilities;
  const wellFormedArray = Array.isArray(rawCapabilities);
  const malformedCapabilities = !wellFormedArray || rawCapabilities.some((value) =>
    typeof value !== "string"
    || value !== value.trim()
    || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value));
  const stringCapabilities = wellFormedArray
    ? rawCapabilities.filter((value) => typeof value === "string" && value === value.trim() && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value))
    : [];
  const counts = new Map();
  for (const capability of stringCapabilities) counts.set(capability, (counts.get(capability) || 0) + 1);
  const duplicateCapabilities = [...counts.entries()].filter(([, count]) => count > 1).map(([value]) => value).sort();
  const capabilities = [...counts.keys()].sort();
  const extensionRole = String(hello.extensionRole || MAIN_EXTENSION_ROLE).trim().toLowerCase();
  const knownRole = [MAIN_EXTENSION_ROLE, TIKTOK_EXTENSION_ROLE].includes(extensionRole);
  const contract = extensionContract(extensionRole);
  const missingCapabilities = contract.baselineCapabilities.filter((value) => !capabilities.includes(value));
  // Present in the current contract but not in the baseline, and not advertised: an older
  // supported build simply predates them. Recorded so the UI can say which newer features this
  // build cannot do, without failing the connection over it.
  const missingOptionalCapabilities = contract.capabilities.filter((value) =>
    !contract.baselineCapabilities.includes(value) && !capabilities.includes(value));
  const unexpectedCapabilities = capabilities.filter((value) => !contract.capabilities.includes(value));
  const errors = [];
  if (!installId) errors.push("missing installId");
  if (!knownRole) errors.push(`unsupported extension role: ${extensionRole || "unknown"}`);
  if (!versionWithinWindow(version, contract.minimumVersion, contract.version)) {
    errors.push(`${contract.label} ${version || "unknown"} is outside the supported range ${contract.minimumVersion} - ${contract.version}`);
  }
  if (protocolVersion !== EXTENSION_PROTOCOL_VERSION) errors.push(`protocol ${protocolVersion || "unknown"} != ${EXTENSION_PROTOCOL_VERSION}`);
  if (malformedCapabilities) errors.push("malformed capabilities");
  if (missingCapabilities.length) errors.push(`missing capabilities: ${missingCapabilities.join(", ")}`);
  if (unexpectedCapabilities.length) errors.push(`unexpected capabilities: ${unexpectedCapabilities.join(", ")}`);
  if (duplicateCapabilities.length) errors.push(`duplicate capabilities: ${duplicateCapabilities.join(", ")}`);
  return {
    installId,
    profileLabel: String(hello.profileLabel || `Chrome ${installId.slice(-4)}`).trim().slice(0, 80),
    extensionRole,
    expectedVersion: contract.version,
    version, protocolVersion, capabilities,
    missingCapabilities,
    missingOptionalCapabilities,
    unexpectedCapabilities,
    duplicateCapabilities,
    malformedCapabilities,
    compatible: errors.length === 0,
    compatibilityError: errors.join("; "),
  };
}

export function registerExtension(socket, hello = {}) {
  const now = new Date().toISOString();
  const evaluated = evaluateExtensionHello(hello);
  const prior = readProfiles()[evaluated.installId] || {};
  const meta = {
    ...evaluated,
    connected: true,
    connectedAt: now,
    lastSeen: now,
    reconnectCount: Number(prior.reconnectCount || 0) + (prior.firstSeen ? 1 : 0),
    lastDisconnectAt: prior.lastDisconnectAt || null,
    lastCloseCode: prior.lastCloseCode ?? null,
    lastCloseCategory: prior.lastCloseCategory || null,
  };
  sockets.set(socket, meta);
  persist(meta);
  for (const waiter of [...waiters]) {
    if (!meta.compatible
      || (waiter.installId && waiter.installId !== meta.installId)
      || (waiter.role && waiter.role !== meta.extensionRole)) continue;
    waiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    waiter.resolve({ socket, meta });
  }
  return meta;
}

export function touchExtension(socket) {
  const meta = sockets.get(socket);
  if (!meta) return null;
  meta.lastSeen = new Date().toISOString();
  return meta;
}

export function closeReasonCategory(code) {
  if (code === 1000) return "normal";
  if ([1001, 1012, 1013].includes(code)) return "restart";
  if ([1002, 1003, 1007, 1008, 1009].includes(code)) return "protocol";
  if ([1005, 1006, 1011].includes(code)) return "network";
  return "unknown";
}

export function unregisterExtension(socket, diagnostic = {}) {
  const meta = sockets.get(socket);
  sockets.delete(socket);
  if (meta) {
    meta.connected = false;
    meta.lastSeen = new Date().toISOString();
    meta.lastDisconnectAt = meta.lastSeen;
    meta.lastCloseCode = Number.isInteger(diagnostic.code) ? diagnostic.code : null;
    meta.lastCloseCategory = diagnostic.category || closeReasonCategory(meta.lastCloseCode);
    persist(meta);
  }
  return meta || null;
}

export function markExtensionHeartbeat(socket, direction) {
  const meta = touchExtension(socket);
  if (!meta) return null;
  meta.lastHeartbeatAt = meta.lastSeen;
  meta.lastHeartbeatDirection = direction === "extension" ? "extension" : "bridge";
  return meta;
}

export function resolveExtension(installId = "", options = {}) {
  const role = String(options.role || MAIN_EXTENSION_ROLE);
  const candidates = [...sockets.entries()]
    .filter(([socket, meta]) => socket.readyState === 1
      && meta.compatible
      && meta.extensionRole === role
      && (!installId || meta.installId === installId))
    .sort((a, b) => a[1].lastSeen.localeCompare(b[1].lastSeen));
  if (!candidates.length) return null;
  const [socket, meta] = candidates[candidates.length - 1];
  return { socket, meta };
}

export function waitForExtension(installId = "", options = {}) {
  const role = String(options.role || MAIN_EXTENSION_ROLE);
  const current = resolveExtension(installId, { role });
  if (current) return Promise.resolve(current);
  const timeoutMs = Math.max(1, Number(options.timeoutMs || 45_000));
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(Object.assign(new Error("Queue runner stopped"), { code: "ABORT_ERR" }));
  return new Promise((resolve, reject) => {
    const waiter = { installId, role, resolve, reject, signal, timer: null, abort: null };
    waiter.abort = () => {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      reject(Object.assign(new Error("Queue runner stopped"), { code: "ABORT_ERR" }));
    };
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter);
      signal?.removeEventListener("abort", waiter.abort);
      const contract = extensionContract(role);
      reject(Object.assign(new Error(`compatible ${contract.label} ${contract.version} did not reconnect within ${timeoutMs}ms`), { code: "EXTENSION_RECONNECT_TIMEOUT" }));
    }, timeoutMs);
    waiter.timer.unref?.();
    signal?.addEventListener("abort", waiter.abort, { once: true });
    waiters.add(waiter);
  });
}

function extensionProfilesWithPrivateLocation() {
  const persisted = readProfiles();
  for (const [installId, profile] of Object.entries(persisted)) {
    const evaluated = evaluateExtensionHello({ ...profile, installId });
    persisted[installId] = { ...profile, ...evaluated };
  }
  for (const meta of sockets.values()) {
    if (meta.installId) persisted[meta.installId] = { ...(persisted[meta.installId] || {}), ...meta };
  }
  return Object.values(persisted).map((profile) => ({
    ...profile,
    connected: [...sockets.values()].some((meta) => meta.installId === profile.installId && meta.connected),
  }));
}

export function extensionProfilesWithLocation() {
  return extensionProfilesWithPrivateLocation();
}

export function extensionProfiles() {
  return extensionProfilesWithPrivateLocation().map((profile) => {
    const safe = { ...profile };
    delete safe.userDataDir;
    delete safe.profileDir;
    return safe;
  });
}

export function extensionCompatibility(role = MAIN_EXTENSION_ROLE) {
  const contract = extensionContract(role);
  const active = resolveExtension("", { role: contract.role });
  const profiles = extensionProfiles().filter((profile) => profile.extensionRole === contract.role);
  const mismatches = profiles
    .filter((profile) => profile.connected && !profile.compatible)
    .map((profile) => ({
      installId: profile.installId,
      profileLabel: profile.profileLabel,
      version: profile.version,
      protocolVersion: profile.protocolVersion,
      missingCapabilities: profile.missingCapabilities || [],
      unexpectedCapabilities: profile.unexpectedCapabilities || [],
      duplicateCapabilities: profile.duplicateCapabilities || [],
      malformedCapabilities: Boolean(profile.malformedCapabilities),
      compatibilityError: profile.compatibilityError || "incompatible Extension",
    }));
  return {
    ok: Boolean(active),
    role: contract.role,
    expectedVersion: contract.version,
    protocolVersion: EXTENSION_PROTOCOL_VERSION,
    requiredCapabilities: contract.capabilities,
    active: active ? { installId: active.meta.installId, profileLabel: active.meta.profileLabel, version: active.meta.version } : null,
    mismatches,
    profiles,
  };
}

export function requireExactExtension(compatibility = extensionCompatibility()) {
  if (compatibility.ok) return compatibility;
  const mismatch = compatibility.mismatches?.[0];
  const detail = mismatch?.compatibilityError ? `: ${mismatch.compatibilityError}` : "";
  const contract = extensionContract(compatibility.role);
  const error = new Error(`Reload Blue Viral ${contract.label} ${contract.version}; exact capabilities are required${detail}`);
  error.code = "EXTENSION_CAPABILITY_MISMATCH";
  throw error;
}
