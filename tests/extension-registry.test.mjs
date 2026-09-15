import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-extension-registry-"));
process.env.BLUE_VIRAL_EXTENSION_PROFILES_FILE = path.join(root, "profiles.json");

const {
  BASELINE_FLOW_CAPABILITIES,
  EXPECTED_EXTENSION_VERSION,
  EXPECTED_TIKTOK_EXTENSION_VERSION,
  EXTENSION_VERSION_HISTORY,
  MINIMUM_SUPPORTED_EXTENSION_VERSION,
  versionWithinWindow,
  REQUIRED_FLOW_CAPABILITIES,
  REQUIRED_TIKTOK_CAPABILITIES,
  extensionCompatibility,
  extensionContract,
  extensionProfiles,
  extensionProfilesWithLocation,
  markExtensionHeartbeat,
  registerExtension,
  rememberExtensionProfileBinding,
  requireExactExtension,
  unregisterExtension,
  waitForExtension,
} = await import(`../bridge/extension-registry.mjs?test=${Date.now()}`);

const baseHello = {
  installId: "install-exact-profile",
  profileLabel: "Chrome QA",
  extensionRole: "main",
  version: EXPECTED_EXTENSION_VERSION,
  protocolVersion: 4,
  capabilities: [...REQUIRED_FLOW_CAPABILITIES],
};

function probe(hello, expectedCompatible) {
  const socket = { readyState: 1 };
  const queued = [{ id: "queue-1", status: "queued" }];
  const meta = registerExtension(socket, hello);
  assert.equal(meta.compatible, expectedCompatible);
  if (expectedCompatible) {
    assert.doesNotThrow(() => requireExactExtension(extensionCompatibility()));
    queued[0].status = "processing";
  } else {
    assert.throws(
      () => requireExactExtension(extensionCompatibility()),
      (error) => error.code === "EXTENSION_CAPABILITY_MISMATCH",
    );
    assert.equal(queued[0].status, "queued", "preflight incompatibility must not claim the queue");
  }
  unregisterExtension(socket);
  return meta;
}

test("exact protocol 4 capabilities are compatible", () => {
  const meta = probe(baseHello, true);
  assert.deepEqual(meta.capabilities, [...REQUIRED_FLOW_CAPABILITIES].sort());
  assert.deepEqual(meta.missingCapabilities, []);
  assert.deepEqual(meta.unexpectedCapabilities, []);
  assert.deepEqual(meta.duplicateCapabilities, []);
  assert.equal(meta.malformedCapabilities, false);
});

test("Main and Support Extension contracts are isolated by role", async () => {
  const mainSocket = { readyState: 1 };
  const tiktokSocket = { readyState: 1 };
  registerExtension(mainSocket, { ...baseHello, installId: "main-role-install" });
  registerExtension(tiktokSocket, {
    installId: "tiktok-role-install",
    profileLabel: "TikTok QA",
    extensionRole: "tiktok",
    version: EXPECTED_TIKTOK_EXTENSION_VERSION,
    protocolVersion: 4,
    capabilities: [...REQUIRED_TIKTOK_CAPABILITIES],
  });
  assert.equal(extensionCompatibility("main").active.installId, "main-role-install");
  assert.equal(extensionCompatibility("tiktok").active.installId, "tiktok-role-install");
  assert.equal((await waitForExtension("", { role: "tiktok" })).socket, tiktokSocket);
  unregisterExtension(mainSocket);
  unregisterExtension(tiktokSocket);
});

test("missing capability is incompatible and leaves queue unclaimed", () => {
  const meta = probe({
    ...baseHello,
    installId: "install-missing-profile",
    capabilities: REQUIRED_FLOW_CAPABILITIES.filter((value) => value !== "refreshCaptcha"),
  }, false);
  assert.deepEqual(meta.missingCapabilities, ["refreshCaptcha"]);
});

test("unexpected openProviderTab is incompatible and leaves queue unclaimed", () => {
  const meta = probe({
    ...baseHello,
    installId: "install-unexpected-profile",
    capabilities: [...REQUIRED_FLOW_CAPABILITIES, "openProviderTab"],
  }, false);
  assert.deepEqual(meta.unexpectedCapabilities, ["openProviderTab"]);
});

test("duplicate capability is incompatible and leaves queue unclaimed", () => {
  const meta = probe({
    ...baseHello,
    installId: "install-duplicate-profile",
    capabilities: [...REQUIRED_FLOW_CAPABILITIES, "mintCaptcha"],
  }, false);
  assert.deepEqual(meta.duplicateCapabilities, ["mintCaptcha"]);
});

test("legacy alias is incompatible and leaves queue unclaimed", () => {
  const meta = probe({
    ...baseHello,
    installId: "install-legacy-profile",
    capabilities: REQUIRED_FLOW_CAPABILITIES.map((value) => value === "mintCaptcha" ? "flow.mintCaptcha" : value),
  }, false);
  assert.equal(meta.malformedCapabilities, true);
  assert.deepEqual(meta.missingCapabilities, ["mintCaptcha"]);
});

test("malformed capability payload is incompatible and leaves queue unclaimed", () => {
  const meta = probe({
    ...baseHello,
    installId: "install-malformed-profile",
    capabilities: [...REQUIRED_FLOW_CAPABILITIES, { action: "status" }],
  }, false);
  assert.equal(meta.malformedCapabilities, true);
});

test("status compatibility exposes only safe mismatch diagnostics", () => {
  const socket = { readyState: 1 };
  registerExtension(socket, {
    ...baseHello,
    installId: "install-status-profile",
    capabilities: REQUIRED_FLOW_CAPABILITIES.filter((value) => value !== "status").concat("openProviderTab"),
  });
  const compatibility = extensionCompatibility();
  assert.equal(compatibility.ok, false);
  assert.equal(compatibility.mismatches.length, 1);
  assert.deepEqual(compatibility.mismatches[0].missingCapabilities, ["status"]);
  assert.deepEqual(compatibility.mismatches[0].unexpectedCapabilities, ["openProviderTab"]);
  assert.equal(Object.hasOwn(compatibility.mismatches[0], "cookie"), false);
  assert.equal(Object.hasOwn(compatibility.mismatches[0], "token"), false);
  unregisterExtension(socket);
});

test("reconnect wait is pinned to the exact Chrome profile", async () => {
  const socketA = { readyState: 1 };
  const socketB = { readyState: 1 };
  registerExtension(socketA, { ...baseHello, installId: "install-profile-a" });
  registerExtension(socketB, { ...baseHello, installId: "install-profile-b" });
  unregisterExtension(socketA, { code: 1006, category: "network" });
  const waiting = waitForExtension("install-profile-a", { timeoutMs: 1_000 });
  const replacementA = { readyState: 1 };
  setTimeout(() => registerExtension(replacementA, { ...baseHello, installId: "install-profile-a" }), 25);
  const selected = await waiting;
  assert.equal(selected.socket, replacementA);
  assert.equal(selected.meta.installId, "install-profile-a");
  assert.notEqual(selected.socket, socketB);
  unregisterExtension(replacementA);
  unregisterExtension(socketB);
});

test("disconnect diagnostics and heartbeat metadata are redacted", () => {
  const socket = { readyState: 1 };
  registerExtension(socket, { ...baseHello, installId: "install-diagnostic" });
  markExtensionHeartbeat(socket, "bridge");
  unregisterExtension(socket, { code: 1006, category: "network", reason: "secret must not persist" });
  const profile = extensionProfiles().find((row) => row.installId === "install-diagnostic");
  assert.equal(profile.lastCloseCode, 1006);
  assert.equal(profile.lastCloseCategory, "network");
  assert.equal(profile.connected, false);
  assert.equal(JSON.stringify(profile).includes("secret must not persist"), false);
  assert.equal(Object.hasOwn(profile, "reason"), false);
});

test("browser profile paths remain private in public diagnostics", () => {
  rememberExtensionProfileBinding("install-private-location", {
    browser: "chrome",
    userDataDir: "C:\\Private\\Chrome",
    profileDirectory: "Profile 8",
    profileDir: "C:\\Private\\Chrome\\Profile 8",
  });
  const internal = extensionProfilesWithLocation().find((row) => row.installId === "install-private-location");
  const publicProfile = extensionProfiles().find((row) => row.installId === "install-private-location");
  assert.equal(internal.userDataDir, "C:\\Private\\Chrome");
  assert.equal(Object.hasOwn(publicProfile, "userDataDir"), false);
  assert.equal(Object.hasOwn(publicProfile, "profileDir"), false);
});

test("reconnect resume preserves charged checkpoint identifiers", async () => {
  const charged = { flowProjectId: "flow-uuid-one", characterMediaId: "character-media-one", chargeCount: 2 };
  const socket = { readyState: 1 };
  registerExtension(socket, { ...baseHello, installId: "install-resume" });
  unregisterExtension(socket, { code: 1006, category: "network" });
  const waiting = waitForExtension("install-resume", { timeoutMs: 1_000 });
  const replacement = { readyState: 1 };
  setTimeout(() => registerExtension(replacement, { ...baseHello, installId: "install-resume" }), 25);
  await waiting;
  assert.deepEqual(charged, { flowProjectId: "flow-uuid-one", characterMediaId: "character-media-one", chargeCount: 2 });
  unregisterExtension(replacement);
});

test("persisted compatibility is recalculated against the current Extension contract", async () => {
  await writeFile(process.env.BLUE_VIRAL_EXTENSION_PROFILES_FILE, JSON.stringify({
    "install-current-contract": {
      ...baseHello,
      installId: "install-current-contract",
      connected: false,
      compatible: false,
      compatibilityError: `extension ${EXPECTED_EXTENSION_VERSION} != older bridge`,
      lastSeen: new Date().toISOString(),
    },
  }));
  const profile = extensionProfiles().find((row) => row.installId === "install-current-contract");
  assert.equal(profile.compatible, true);
  assert.equal(profile.compatibilityError, "");
});

test("active matching profile wins and stale disconnected profile diagnostics are pruned", async () => {
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  await writeFile(process.env.BLUE_VIRAL_EXTENSION_PROFILES_FILE, JSON.stringify({
    "stale-install": {
      installId: "stale-install",
      profileLabel: "Old Chrome",
      connected: false,
      compatible: true,
      lastSeen: old,
    },
  }));
  const currentSocket = { readyState: 1 };
  registerExtension(currentSocket, { ...baseHello, installId: "current-install", profileLabel: "Current Chrome" });
  const compatibility = extensionCompatibility();
  assert.equal(compatibility.ok, true);
  assert.equal(compatibility.active.installId, "current-install");
  assert.equal(extensionProfiles().some((row) => row.installId === "stale-install"), false);
  unregisterExtension(currentSocket);
});

test.after(async () => {
  delete process.env.BLUE_VIRAL_EXTENSION_PROFILES_FILE;
  await rm(root, { recursive: true, force: true });
});

test("an older released version inside the window still connects", () => {
  const older = EXTENSION_VERSION_HISTORY.find((value) => value !== EXPECTED_EXTENSION_VERSION);
  assert.ok(older, "history must carry at least one previous version to exercise the window");
  // An older build predates the newest capabilities, so it advertises only the baseline. That
  // combination is exactly what used to be refused twice over - wrong version AND "missing
  // capabilities" - and is the case this window exists to admit.
  const meta = probe({
    ...baseHello,
    installId: "install-older-supported",
    version: older,
    capabilities: [...BASELINE_FLOW_CAPABILITIES],
  }, true);
  assert.equal(meta.version, older);
  assert.deepEqual(meta.missingCapabilities, []);
  assert.deepEqual(meta.missingOptionalCapabilities, ["flowRoomCreate", "flowWebTokens", "flowVideoSubmit", "flowMediaPoll"]);
});

test("every version this machine has actually run is inside the window", () => {
  for (const version of EXTENSION_VERSION_HISTORY) {
    assert.ok(
      versionWithinWindow(version, MINIMUM_SUPPORTED_EXTENSION_VERSION, EXPECTED_EXTENSION_VERSION),
      `${version} must stay connectable`,
    );
  }
});

test("the window is bounded at both ends", () => {
  // Below the floor: support was deliberately dropped.
  assert.equal(versionWithinWindow("0.15.2", MINIMUM_SUPPORTED_EXTENSION_VERSION, EXPECTED_EXTENSION_VERSION), false);
  // Above the current build: a Chrome newer than the Bridge is a mismatch, not an upgrade.
  assert.equal(versionWithinWindow("0.18.0", MINIMUM_SUPPORTED_EXTENSION_VERSION, EXPECTED_EXTENSION_VERSION), false);
  // Junk never passes as a number.
  for (const bad of ["", "abc", "0.17.9-beta", "latest"]) {
    assert.equal(versionWithinWindow(bad, MINIMUM_SUPPORTED_EXTENSION_VERSION, EXPECTED_EXTENSION_VERSION), false, bad);
  }
});

test("version parts compare numerically, not as text", () => {
  // "0.9.0" > "0.10.0" under string comparison - the bug this guards against.
  assert.equal(versionWithinWindow("0.9.0", "0.10.0", "0.17.9"), false);
  assert.equal(versionWithinWindow("0.16.0", "0.15.3", "0.17.9"), true);
});

test("an out-of-range version is refused and says so", () => {
  const meta = probe({ ...baseHello, installId: "install-too-old", version: "0.14.0" }, false);
  assert.match(meta.compatibilityError, /outside the supported range/);
});

test("a baseline capability is still required even on a supported older version", () => {
  const older = EXTENSION_VERSION_HISTORY.find((value) => value !== EXPECTED_EXTENSION_VERSION);
  const meta = probe({
    ...baseHello,
    installId: "install-older-broken",
    version: older,
    capabilities: BASELINE_FLOW_CAPABILITIES.filter((value) => value !== "mintCaptcha"),
  }, false);
  assert.deepEqual(meta.missingCapabilities, ["mintCaptcha"]);
});
