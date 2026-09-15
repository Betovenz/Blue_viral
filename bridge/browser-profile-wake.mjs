import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

// Flow's own domain. Waking on labs.google only redirects here, and the extra hop left the
// tab briefly on a URL the Extension's Flow-tab matcher did not recognise.
const FLOW_URL = "https://flow.google.com/";
const GROK_URL = "https://grok.com/imagine";
const TIKTOK_URL = "https://www.tiktok.com/";
const TIKTOK_UPLOAD_URL = "https://www.tiktok.com/tiktokstudio/upload";
const DEFAULT_WAKE_TIMEOUT_MS = 18_000;

const PERSISTENT_ACTIONS = new Set([
  "ensureFlowTab",
  "harvestLabs",
  "mintCaptcha",
  "refreshCaptcha",
  "connectProvider",
  "generateGrok",
  "flowVideoSubmit",
  "flowMediaPoll",
]);

function clean(value, max = 200) {
  return String(value || "").trim().slice(0, max);
}

function normalized(value) {
  return path.resolve(String(value || "")).replaceAll("/", "\\").toLowerCase();
}

function within(parent, child) {
  const root = `${normalized(parent)}\\`;
  return normalized(child).startsWith(root);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return null; }
}

function browserRoots() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return [
    {
      browser: "chrome",
      userDataDir: path.join(local, "Google", "Chrome", "User Data"),
      executables: [
        path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      ],
    },
    {
      browser: "edge",
      userDataDir: path.join(local, "Microsoft", "Edge", "User Data"),
      executables: [
        path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
      ],
    },
  ];
}

function extensionManifestFromInstalledPath(entry = {}) {
  const extensionPath = String(entry?.path || "").trim();
  if (!extensionPath || !path.isAbsolute(extensionPath)) return null;
  return readJson(path.join(extensionPath, "manifest.json"));
}

export function installedBlueViralExtension(profileDir, role = "") {
  const preferences = readJson(path.join(profileDir, "Preferences"));
  const securePreferences = readJson(path.join(profileDir, "Secure Preferences"));
  const settings = {
    ...(preferences?.extensions?.settings || {}),
    ...(securePreferences?.extensions?.settings || {}),
  };
  return Object.values(settings).some((entry) => {
    if (Number(entry?.state ?? 1) === 0) return false;
    // New Portable builds load the unpacked Extension from
    // builds/<release>/app/Main Extension. Chrome's Secure Preferences records only
    // that absolute path and omits the embedded manifest, so matching the old
    // project-root suffix made every Portable profile invisible. Read the
    // manifest at Chrome's recorded install path and validate its identity.
    const manifest = entry?.manifest || extensionManifestFromInstalledPath(entry) || {};
    const name = clean(manifest.name || entry?.name).toLowerCase();
    const description = clean(manifest.description).toLowerCase();
    const extensionPath = normalized(entry?.path || "");
    const isMain = name === "blue viral main extension"
      || description.includes("main chrome extension for blue viral")
      || extensionPath.endsWith("\\blue viral beta\\main extension")
      || extensionPath.endsWith("\\blue viral\\main extension")
      || extensionPath.includes("\\blue viral portable ") && extensionPath.endsWith("\\app\\main extension");
    const isTikTok = name === "blue viral support extension"
      || name === "blue viral tiktok sub extension"
      || description.includes("tiktok posting support extension for blue viral")
      || description.includes("tiktok posting sub extension for blue viral")
      || extensionPath.endsWith("\\blue viral beta\\support extension")
      || extensionPath.endsWith("\\blue viral\\support extension")
      || extensionPath.includes("\\blue viral portable ") && extensionPath.endsWith("\\app\\support extension");
    if (role === "main") return isMain;
    if (role === "tiktok") return isTikTok;
    return isMain || isTikTok;
  });
}

export function discoverWakeableBrowserProfiles(role = "") {
  const rows = [];
  for (const root of browserRoots()) {
    if (!fs.existsSync(root.userDataDir)) continue;
    const executable = root.executables.find((candidate) => fs.existsSync(candidate));
    if (!executable) continue;
    const infoCache = readJson(path.join(root.userDataDir, "Local State"))?.profile?.info_cache || {};
    const directories = new Set([
      ...Object.keys(infoCache),
      ...fs.readdirSync(root.userDataDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name)))
        .map((entry) => entry.name),
    ]);
    for (const profileDirectory of directories) {
      const profileDir = path.resolve(root.userDataDir, profileDirectory);
      if (!within(root.userDataDir, profileDir) || !fs.existsSync(path.join(profileDir, "Preferences"))) continue;
      if (!installedBlueViralExtension(profileDir, role)) continue;
      const cached = infoCache[profileDirectory] || {};
      rows.push({
        browser: root.browser,
        executable,
        userDataDir: path.resolve(root.userDataDir),
        profileDirectory,
        profileDir,
        profileLabel: clean(cached.shortcut_name || cached.name || profileDirectory, 80),
        activeTime: Number(cached.active_time || 0),
      });
    }
  }
  return rows.sort((left, right) =>
    Number(right.profileDirectory === "Default") - Number(left.profileDirectory === "Default")
    || right.activeTime - left.activeTime
    || left.profileDirectory.localeCompare(right.profileDirectory));
}

export function commandWakePolicy(action, data = {}) {
  const command = clean(action, 80);
  const provider = clean(data.provider || data.source, 80).toLowerCase();
  if (PERSISTENT_ACTIONS.has(command)) {
    return {
      mode: "persistent",
      closeOnSuccess: false,
      url: command === "generateGrok" || provider.includes("grok") ? GROK_URL : FLOW_URL,
    };
  }
  if (command === "publishTikTok") {
    return {
      mode: String(data.finalize || "prepare") === "prepare" ? "interactive" : "temporary",
      closeOnSuccess: String(data.finalize || "prepare") !== "prepare",
      url: TIKTOK_UPLOAD_URL,
    };
  }
  if (command === "scanTikTokProfile") {
    return { mode: "temporary", closeOnSuccess: true, url: TIKTOK_URL };
  }
  if (command === "status") {
    const url = provider.includes("grok") ? GROK_URL : provider.includes("tiktok") ? TIKTOK_URL : FLOW_URL;
    return { mode: "temporary", closeOnSuccess: true, url };
  }
  return { mode: "temporary", closeOnSuccess: true, url: "http://127.0.0.1:22222/" };
}

export function wakeUrl(action, data = {}, token = crypto.randomUUID(), expectedInstallId = "") {
  const policy = commandWakePolicy(action, data);
  const target = new URL(policy.url);
  const wake = new URLSearchParams();
  wake.set("blueviral_wake", clean(token, 128));
  wake.set("blueviral_mode", policy.mode);
  if (policy.closeOnSuccess) wake.set("blueviral_cleanup", "1");
  if (expectedInstallId) wake.set("blueviral_expected_install", clean(expectedInstallId, 128));
  target.hash = wake.toString();
  return { url: target.href, policy };
}

function mappedProfile(record, discovered) {
  const userDataDir = clean(record?.userDataDir, 1_000);
  const profileDirectory = clean(record?.profileDirectory, 200);
  if (!userDataDir || !profileDirectory) return null;
  return discovered.find((profile) =>
    normalized(profile.userDataDir) === normalized(userDataDir)
    && profile.profileDirectory.toLowerCase() === profileDirectory.toLowerCase()) || null;
}

export function rankWakeProfiles(discovered, knownProfiles = [], installId = "") {
  const wanted = clean(installId, 128);
  const record = knownProfiles.find((profile) => profile.installId === wanted) || null;
  const mapped = mappedProfile(record, discovered);
  const wantedLabel = clean(record?.browserProfileLabel || record?.profileLabel, 80).toLowerCase();
  return [...discovered].sort((left, right) => {
    const score = (profile) =>
      Number(mapped === profile) * 10_000
      + Number(wantedLabel && profile.profileLabel.toLowerCase() === wantedLabel) * 1_000
      + Number(profile.profileDirectory === "Default") * 100
      + Math.min(99, Math.floor(profile.activeTime / 1_000_000_000));
    return score(right) - score(left);
  });
}

export function launchBrowserProfile(profile, url, spawnImpl = spawn) {
  if (!profile?.executable || !fs.existsSync(profile.executable)) throw new Error("supported browser executable was not found");
  if (!profile.userDataDir || !profile.profileDirectory || !within(profile.userDataDir, profile.profileDir)) {
    throw new Error("browser profile path is invalid");
  }
  const child = spawnImpl(profile.executable, [
    `--user-data-dir=${profile.userDataDir}`,
    `--profile-directory=${profile.profileDirectory}`,
    url,
  ], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref?.();
  return { browser: profile.browser, profileDirectory: profile.profileDirectory, profileLabel: profile.profileLabel };
}

export function createBrowserProfileWakeManager({
  profiles = discoverWakeableBrowserProfiles,
  knownProfiles,
  waitForExtension,
  rememberBinding = () => {},
  launch = launchBrowserProfile,
  log = () => {},
  timeoutMs = DEFAULT_WAKE_TIMEOUT_MS,
} = {}) {
  const inFlight = new Map();

  function rememberConnected(meta = {}) {
    const installId = clean(meta.installId, 128);
    if (!installId || meta.compatible === false) return null;
    const role = clean(meta.extensionRole || "main", 20).toLowerCase();
    const discovered = profiles(role);
    if (!discovered.length) return null;
    const records = knownProfiles?.() || [];
    const record = records.find((row) => row.installId === installId) || meta;
    const existing = mappedProfile(record, discovered);
    if (existing) return rememberBinding(installId, existing);
    const label = clean(record.browserProfileLabel || meta.profileLabel || record.profileLabel, 80).toLowerCase();
    const labelMatches = label
      ? discovered.filter((profile) => profile.profileLabel.toLowerCase() === label)
      : [];
    const selected = labelMatches.length === 1
      ? labelMatches[0]
      : discovered.length === 1 ? discovered[0] : null;
    if (!selected) return null;
    log("info", "extension.bind", `Remembering browser profile for connected ${role === "tiktok" ? "TikTok Sub" : "Main"} Extension`, {
      profile: selected.profileDirectory,
    });
    return rememberBinding(installId, selected);
  }

  // The Extension mints a brand new installId whenever its own storage is reset - re-adding
  // the unpacked extension, a "Remove"+"Load unpacked", a wiped profile - so an account saved
  // against one installId can be permanently unreachable even though its Chrome profile is
  // open and the Extension inside it is connected and healthy. What actually persists is the
  // BROWSER PROFILE (userDataDir + profileDirectory), so resolve a retired installId to
  // whichever compatible Extension is live in that same profile instead of waiting out the
  // reconnect timeout for an id that will never come back.
  function liveInstallId(installId = "", requestedRole = "") {
    const wanted = clean(installId, 128);
    if (!wanted) return "";
    const records = knownProfiles?.() || [];
    const self = records.find((row) => row.installId === wanted) || null;
    if (self?.connected) return wanted;
    const role = clean(requestedRole || self?.extensionRole || "main", 20).toLowerCase();
    const home = mappedProfile(self, profiles(role));
    if (!home) return wanted;
    const replacement = records
      .filter((row) => row.installId !== wanted
        && row.compatible !== false
        && String(row.extensionRole || "main") === role
        && mappedProfile(row, [home]))
      .sort((left, right) =>
        Number(Boolean(right.connected)) - Number(Boolean(left.connected))
        || String(right.lastSeen || right.lastConnectedAt || "").localeCompare(String(left.lastSeen || left.lastConnectedAt || "")))[0];
    // The newest installId bound to the same Chrome profile remains the correct reconnect
    // target even while its socket is temporarily offline. Waiting for the retired id would
    // always time out because reloading an unpacked Extension never recreates that id.
    return replacement ? clean(replacement.installId, 128) : wanted;
  }

  function reconcileKnownBindings() {
    const records = (knownProfiles?.() || []).filter((row) => row.compatible);
    let count = 0;
    for (const record of records) {
      const role = clean(record.extensionRole || "main", 20).toLowerCase();
      const discovered = profiles(role);
      const existing = mappedProfile(record, discovered);
      if (existing) {
        rememberBinding(record.installId, existing);
        continue;
      }
      const label = clean(record.browserProfileLabel || record.profileLabel, 80).toLowerCase();
      const labelMatches = label
        ? discovered.filter((profile) => profile.profileLabel.toLowerCase() === label)
        : [];
      const selected = labelMatches.length === 1
        ? labelMatches[0]
        : (discovered.length === 1 && records.length === 1 ? discovered[0] : null);
      if (!selected) continue;
      rememberBinding(record.installId, selected);
      count += 1;
    }
    return count;
  }

  async function wake(action, data = {}, installId = "", options = {}) {
    const role = clean(options.role || (["publishTikTok", "scanTikTokProfile"].includes(action) ? "tiktok" : "main"), 20).toLowerCase();
    const key = `${role}:${clean(installId, 128) || "active"}:${clean(action, 80)}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const task = (async () => {
      const discovered = profiles(role);
      if (!discovered.length) {
        const error = new Error(`No Chrome/Edge profile with Blue Viral ${role === "tiktok" ? "TikTok Sub" : "Main"} Extension was found`);
        error.code = "EXTENSION_PROFILE_NOT_FOUND";
        throw error;
      }
      const roleProfiles = (knownProfiles?.() || []).filter((row) => String(row.extensionRole || "main") === role);
      const candidates = rankWakeProfiles(discovered, roleProfiles, installId);
      const totalTimeoutMs = Math.max(1, Number(options.timeoutMs || timeoutMs));
      const perCandidateTimeoutMs = Math.min(totalTimeoutMs, Math.max(6_000, Math.ceil(totalTimeoutMs / candidates.length)));
      let lastError = null;
      for (const profile of candidates) {
        const token = crypto.randomUUID();
        // Wait for whatever Extension actually lives in this browser profile now, not for a
        // retired installId - see liveInstallId() above.
        const expectedInstallId = liveInstallId(installId, role);
        const target = wakeUrl(action, data, token, expectedInstallId);
        try {
          log("info", "extension.wake", "Opening saved browser profile for Extension command", {
            action, mode: target.policy.mode, profile: profile.profileDirectory,
          });
          launch(profile, target.url);
          const selected = await waitForExtension(expectedInstallId, {
            timeoutMs: perCandidateTimeoutMs,
            signal: options.signal,
            role,
          });
          rememberBinding(selected.meta.installId, profile);
          return {
            ...selected,
            wake: {
              token,
              mode: target.policy.mode,
              closeOnSuccess: target.policy.closeOnSuccess,
              profileDirectory: profile.profileDirectory,
            },
          };
        } catch (error) {
          lastError = error;
          log("warn", "extension.wake", "Browser profile did not reconnect the requested Extension", {
            action, profile: profile.profileDirectory,
          });
        }
      }
      const error = new Error("Browser opened, but the requested Blue Viral Extension profile did not reconnect");
      error.code = "EXTENSION_WAKE_TIMEOUT";
      error.cause = lastError;
      throw error;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }
  return { wake, rememberConnected, reconcileKnownBindings, liveInstallId };
}
