import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { flowAccountPresentation, normalizeFlowAccountStatus } from "../lib/client/flow-account-status.mjs";
import { grokAccountPresentation, normalizeGrokAccountStatus } from "../lib/client/grok-account-status.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("Flow presentation covers every provider-safe connection state", () => {
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus(null, "checking")).connection, "Connecting");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: false, sessionState: "offline" })).connection, "Offline");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: true, sessionState: "login_required" })).connection, "Login required");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: true, sessionState: "expired" })).connection, "Session expired");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: false, sessionState: "unsupported" })).connection, "Unsupported");
  const connected = flowAccountPresentation(normalizeFlowAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: "selected-bound-account-with-a-very-long-address@example.test", remainingCredits: 17 }));
  assert.equal(connected.connection, "Connected");
  assert.equal(connected.account, "selected-bound-account-with-a-very-long-address@example.test");
});

test("Flow client keeps tier-list metadata and zero credits", () => {
  const status = normalizeFlowAccountStatus({
    connected: true,
    authenticated: true,
    sessionState: "authenticated",
    remainingCredits: 0,
    subscriptionCredits: 50,
    userPaygateTier: "PAYGATE_TIER_NOT_PAID",
    sku: "G1_FREEMIUM",
    serviceTier: "SERVICE_TIER_ENTRY",
  });
  assert.equal(status.remainingCredits, 0);
  assert.equal(status.subscriptionCredits, 50);
  assert.equal(status.userPaygateTier, "PAYGATE_TIER_NOT_PAID");
  assert.equal(status.sku, "G1_FREEMIUM");
  assert.equal(status.serviceTier, "SERVICE_TIER_ENTRY");
});

test("Grok presentation is truthful and exposes generation only for an authenticated session", () => {
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus(null, "checking")).connection, "Connecting");
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus({ connected: false, sessionState: "offline" })).connection, "Offline");
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus({ connected: true, sessionState: "login_required" })).connection, "Login required");
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus({ connected: true, sessionState: "expired" })).connection, "Session expired");
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus({ connected: false, sessionState: "unsupported" })).connection, "Unsupported");
  const connected = normalizeGrokAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: "selected-grok-account@example.test", generationEnabled: true });
  assert.equal(grokAccountPresentation(connected).connection, "Connected");
  assert.equal(connected.generationEnabled, true);
});

test("provider sidebar uses safe status/connect contracts, shared feedback and conservative refresh", async () => {
  const [component, flowStore, grokStore, css] = await Promise.all([
    read("app/flow-account-sidebar-status.tsx"), read("lib/client/flow-account-status-store.ts"), read("lib/client/grok-account-status-store.ts"), read("app/sidebar-flow-status.css"),
  ]);
  assert.match(flowStore, /\/api\/flow\/account-status/);
  assert.match(flowStore, /\/api\/flow\/connect/);
  assert.match(grokStore, /\/api\/grok\/status/);
  assert.match(grokStore, /\/api\/grok\/connect/);
  assert.match(grokStore, /interactive:\s*true/);
  assert.match(grokStore, /visibilitychange/);
  assert.match(grokStore, /30_000/);
  assert.match(component, /StatusToast/);
  assert.match(component, /connectFlowProvider/);
  assert.match(component, /connectGrokProvider/);
  assert.match(component, /Google Flow/);
  assert.doesNotMatch(component, /window\.open|provider-window/);
  assert.match(css, /text-overflow:ellipsis/);
  assert.doesNotMatch(`${component}\n${flowStore}\n${grokStore}`, /accessToken|bearer|cookie|captcha|apiKey|installId|rawProfile|rawMetadata/i);
});

test("Pipeline connection contract exposes safe Grok endpoints and interactive capability", async () => {
  const [server, registry, protocol, client] = await Promise.all([
    read("bridge/server.mjs"), read("bridge/extension-registry.mjs"), read("Main Extension/src/lib/protocol.js"), read("lib/client/local-bridge.ts"),
  ]);
  assert.match(server, /\/api\/grok\/status/);
  assert.match(server, /\/api\/grok\/connect/);
  assert.match(server, /safeProviderError/);
  assert.match(registry, /connectProvider/);
  assert.match(protocol, /CONNECT_PROVIDER:\s*"connectProvider"/);
  // The Extension still refuses a Bridge whose Extension version it cannot satisfy - it just
  // checks a range now instead of one exact string, so an older but supported build can connect.
  assert.match(protocol, /const own = chrome\.runtime\.getManifest\(\)\.version/);
  assert.match(protocol, /return expectedExtensionVersion === own;/);
  assert.match(protocol, /compareVersions\(own, minimum\) >= 0 && compareVersions\(own, expectedExtensionVersion\) <= 0/);
  assert.match(client, /health\.extensionVersion === BLUE_VIRAL_EXTENSION_VERSION/);
  assert.match(server, /reusableBridgeAt/);
  assert.match(server, /already running[\s\S]*reusing it/);
});
