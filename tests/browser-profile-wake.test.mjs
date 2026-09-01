import assert from "node:assert/strict";
import test from "node:test";
import {
  commandWakePolicy,
  createBrowserProfileWakeManager,
  installedBlueViralExtension,
  rankWakeProfiles,
  wakeUrl,
} from "../bridge/browser-profile-wake.mjs";

const profiles = [
  { browser: "chrome", executable: "chrome.exe", userDataDir: "C:\\Chrome", profileDirectory: "Default", profileDir: "C:\\Chrome\\Default", profileLabel: "งานหลัก", activeTime: 1 },
  { browser: "chrome", executable: "chrome.exe", userDataDir: "C:\\Chrome", profileDirectory: "Profile 2", profileDir: "C:\\Chrome\\Profile 2", profileLabel: "TikTok", activeTime: 2 },
];

test("wake policy keeps continuous providers open and closes temporary jobs", () => {
  assert.deepEqual(commandWakePolicy("mintCaptcha", { provider: "google_flow" }), {
    mode: "persistent", closeOnSuccess: false, url: "https://labs.google/fx/tools/flow",
  });
  assert.deepEqual(commandWakePolicy("generateGrok", { provider: "grok" }), {
    mode: "persistent", closeOnSuccess: false, url: "https://grok.com/imagine",
  });
  assert.equal(commandWakePolicy("scanTikTokProfile").closeOnSuccess, true);
  assert.equal(commandWakePolicy("publishTikTok", { finalize: "post" }).closeOnSuccess, true);
  assert.equal(commandWakePolicy("publishTikTok", { finalize: "prepare" }).closeOnSuccess, false);
});

test("wake URL carries a scoped token, cleanup mode and expected Extension install", () => {
  const target = wakeUrl("scanTikTokProfile", {}, "wake-token", "install-1234567890");
  const url = new URL(target.url);
  const wake = new URLSearchParams(url.hash.slice(1));
  assert.equal(url.hostname, "www.tiktok.com");
  assert.equal(url.searchParams.has("blueviral_wake"), false, "wake metadata must not be sent to the provider server");
  assert.equal(wake.get("blueviral_wake"), "wake-token");
  assert.equal(wake.get("blueviral_cleanup"), "1");
  assert.equal(wake.get("blueviral_expected_install"), "install-1234567890");
});

test("saved install binding selects the exact Browser profile before generic fallbacks", () => {
  const ranked = rankWakeProfiles(profiles, [{
    installId: "install-2",
    profileLabel: "TikTok",
    userDataDir: "C:\\Chrome",
    profileDirectory: "Profile 2",
  }], "install-2");
  assert.equal(ranked[0].profileDirectory, "Profile 2");
});

test("wake manager launches the selected profile, waits for reconnect and records binding", async () => {
  const launched = [];
  const remembered = [];
  const manager = createBrowserProfileWakeManager({
    profiles: () => profiles,
    knownProfiles: () => [{ installId: "install-2", extensionRole: "tiktok", userDataDir: "C:\\Chrome", profileDirectory: "Profile 2" }],
    launch(profile, url) { launched.push({ profile, url }); },
    waitForExtension: async (installId) => ({ socket: { readyState: 1 }, meta: { installId, profileLabel: "TikTok" } }),
    rememberBinding: (installId, profile) => remembered.push({ installId, profile }),
  });
  const selected = await manager.wake("scanTikTokProfile", {}, "install-2");
  assert.equal(launched.length, 1);
  assert.equal(launched[0].profile.profileDirectory, "Profile 2");
  assert.equal(selected.wake.mode, "temporary");
  assert.equal(selected.wake.closeOnSuccess, true);
  assert.equal(remembered[0].installId, "install-2");
});

test("connected Main Extension is proactively bound when one installed browser profile is unambiguous", () => {
  const remembered = [];
  const manager = createBrowserProfileWakeManager({
    profiles: () => [profiles[1]],
    knownProfiles: () => [{ installId: "install-current", compatible: true }],
    rememberBinding: (installId, profile) => remembered.push({ installId, profile }),
  });
  manager.rememberConnected({ installId: "install-current", compatible: true, profileLabel: "Chrome rent" });
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].installId, "install-current");
  assert.equal(remembered[0].profile.profileDirectory, "Profile 2");
});

test("startup reconciliation migrates one current Extension record to its only installed profile", () => {
  const remembered = [];
  const manager = createBrowserProfileWakeManager({
    profiles: () => [profiles[0]],
    knownProfiles: () => [{ installId: "install-current", compatible: true, profileLabel: "Chrome current" }],
    rememberBinding: (installId, profile) => remembered.push({ installId, profile }),
  });
  assert.equal(manager.reconcileKnownBindings(), 1);
  assert.equal(remembered[0].profile.profileDirectory, "Default");
});

test("retired installId resolves to the newest id in the same Chrome profile while reconnecting", () => {
  const manager = createBrowserProfileWakeManager({
    profiles: () => [profiles[1]],
    knownProfiles: () => [
      { installId: "install-old", compatible: true, connected: false, lastSeen: "2026-08-30T10:00:00.000Z", userDataDir: "C:\\Chrome", profileDirectory: "Profile 2" },
      { installId: "install-new", compatible: true, connected: false, lastSeen: "2026-08-31T10:00:00.000Z", userDataDir: "C:\\Chrome", profileDirectory: "Profile 2" },
    ],
  });
  assert.equal(manager.liveInstallId("install-old"), "install-new");
});

test("Portable Extension is discovered from the manifest at its versioned app path", async (t) => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "blue-viral-profile-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, "Profile 32");
  const extension = path.join(root, "builds", "Blue Viral Portable 20260831-211238-115", "app", "Main Extension");
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(extension, { recursive: true });
  await fs.writeFile(path.join(extension, "manifest.json"), JSON.stringify({
    manifest_version: 3,
    name: "Blue Viral Main Extension",
    version: "0.15.3",
  }));
  await fs.writeFile(path.join(profile, "Preferences"), "{}");
  await fs.writeFile(path.join(profile, "Secure Preferences"), JSON.stringify({
    extensions: { settings: { extensionId: { path: extension } } },
  }));
  assert.equal(installedBlueViralExtension(profile), true);
});

test("Bridge and Extension contain retry plus created-tab cleanup contracts", async () => {
  const fs = await import("node:fs/promises");
  const server = await fs.readFile(new URL("../bridge/server.mjs", import.meta.url), "utf8");
  const extension = await fs.readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8");
  assert.match(server, /browserProfileWake\.wake/);
  assert.match(server, /EXTENSION_COMMAND_TIMEOUT/);
  assert.match(server, /isRecoverableExtensionFailure/);
  assert.match(server, /no current window/);
  assert.match(server, /preferredExtensionInstallId/);
  assert.match(server, /reconcileKnownBindings/);
  assert.match(server, /rememberConnected/);
  assert.match(server, /__blueViralWake/);
  assert.match(extension, /captureAndCleanWakeTabs/);
  assert.match(extension, /closeWakeTab/);
  assert.match(extension, /createdTabId/);
  assert.match(extension, /opened\.created && finalize !== "prepare"/);
});
