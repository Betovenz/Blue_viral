import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createFlowAccountStatusService } from "../bridge/flow-account-status.mjs";

const PUBLIC_KEYS = [
  "accountIdentifier", "authenticated", "checkedAt", "connected", "freshness",
  "provider", "remainingCredits", "serviceTier", "sessionState", "sku",
  "subscriptionCredits", "userPaygateTier",
];

function providers(overrides = {}) {
  return {
    resolveConnection: async () => ({ connected: true, authenticated: true, sessionState: "authenticated", bindingKey: "profile-a", accountIdentifier: "owner@example.com" }),
    resolveAccount: async (installId) => ({ id: "account-a", email: "owner@example.com", installId, accessToken: "secret-access-token", cookie: "secret-cookie" }),
    refreshAccount: async () => {},
    lookupCredits: async () => 900,
    ...overrides,
  };
}

test("safe current account balance is cached briefly and explicit refresh bypasses cache", async () => {
  let current = Date.parse("2026-08-04T12:00:00.000Z");
  let creditCalls = 0;
  const service = createFlowAccountStatusService(providers({
    now: () => current,
    cacheTtlMs: 60_000,
    lookupCredits: async () => { creditCalls += 1; return creditCalls === 1 ? 900 : 895; },
  }));
  const first = await service.get();
  current += 5_000;
  const cached = await service.get();
  const refreshed = await service.get({ force: true });
  assert.deepEqual(Object.keys(first).sort(), PUBLIC_KEYS);
  assert.equal(first.remainingCredits, 900);
  assert.equal(first.freshness, "live");
  assert.equal(cached.freshness, "cached");
  assert.equal(refreshed.remainingCredits, 895);
  assert.equal(creditCalls, 2);
  assert.doesNotMatch(JSON.stringify(first), /secret-access-token|secret-cookie|profile-a/i);
});

test("offline status never resolves account and numeric credit is required fail-closed", async () => {
  let accountCalls = 0;
  const service = createFlowAccountStatusService(providers({
    resolveConnection: async () => ({ connected: false, authenticated: false, sessionState: "offline" }),
    resolveAccount: async () => { accountCalls += 1; return {}; },
  }));
  const offline = await service.get();
  assert.equal(offline.connected, false);
  assert.equal(offline.remainingCredits, null);
  assert.equal(offline.freshness, "unavailable");
  assert.equal(accountCalls, 0);
  await assert.rejects(() => service.get({ failClosed: true }), (error) => error.code === "FLOW_CREDIT_UNAVAILABLE");
});

test("safe Flow status preserves login-required versus expired discriminator", async () => {
  const loginRequired = createFlowAccountStatusService(providers({
    resolveConnection: async () => ({ connected: true, authenticated: false, sessionState: "login_required" }),
  }));
  const expired = createFlowAccountStatusService(providers({
    resolveConnection: async () => ({ connected: true, authenticated: false, sessionState: "expired" }),
  }));
  assert.equal((await loginRequired.get()).sessionState, "login_required");
  assert.equal((await expired.get()).sessionState, "expired");
});

test("stale token refreshes through the same profile once then returns numeric credits", async () => {
  let lookupCalls = 0;
  let refreshCalls = 0;
  const service = createFlowAccountStatusService(providers({
    refreshAccount: async (installId) => { assert.equal(installId, "profile-a"); refreshCalls += 1; },
    lookupCredits: async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) throw Object.assign(new Error("redacted"), { code: "FLOW_CREDIT_SESSION_EXPIRED" });
      return 37;
    },
  }));
  const result = await service.get({ force: true, failClosed: true, expectedBindingKey: "profile-a", expectedAccountIdentity: "account-a" });
  assert.equal(result.remainingCredits, 37);
  assert.equal(refreshCalls, 1);
  assert.equal(lookupCalls, 2);
});

test("401/403 refresh is retried only once and errors remain redacted", async () => {
  let lookupCalls = 0;
  let refreshCalls = 0;
  const service = createFlowAccountStatusService(providers({
    refreshAccount: async () => { refreshCalls += 1; },
    lookupCredits: async () => {
      lookupCalls += 1;
      throw Object.assign(new Error("Bearer secret-token cookie=session-secret"), { code: "FLOW_CREDIT_SESSION_EXPIRED" });
    },
  }));
  await assert.rejects(() => service.get({ force: true, failClosed: true }), (error) => {
    assert.equal(error.code, "FLOW_CREDIT_UNAVAILABLE");
    assert.doesNotMatch(error.message, /secret-token|session-secret|Bearer|cookie/i);
    return true;
  });
  assert.equal(refreshCalls, 1);
  assert.equal(lookupCalls, 2);
});

test("profile/account mismatch and malformed balance fail before claim", async () => {
  const mismatch = createFlowAccountStatusService(providers());
  await assert.rejects(
    () => mismatch.get({ force: true, failClosed: true, expectedBindingKey: "different-profile" }),
    (error) => error.code === "FLOW_PROFILE_MISMATCH",
  );
  const malformed = createFlowAccountStatusService(providers({ lookupCredits: async () => null }));
  await assert.rejects(() => malformed.get({ force: true, failClosed: true }), (error) => error.code === "FLOW_CREDIT_UNAVAILABLE");
  const sidebar = await malformed.get({ force: true });
  assert.equal(sidebar.connected, true);
  assert.equal(sidebar.authenticated, true);
  assert.equal(sidebar.accountIdentifier, "owner@example.com");
  assert.equal(sidebar.remainingCredits, null);
  assert.equal(sidebar.freshness, "unavailable");
});

test("credit status preserves the safe Google tier-list fields", async () => {
  const service = createFlowAccountStatusService(providers({
    lookupCredits: async () => ({
      remainingCredits: 50,
      subscriptionCredits: 50,
      userPaygateTier: "PAYGATE_TIER_NOT_PAID",
      sku: "G1_FREEMIUM",
      serviceTier: "SERVICE_TIER_ENTRY",
    }),
  }));
  const status = await service.get({ force: true });
  assert.equal(status.remainingCredits, 50);
  assert.equal(status.subscriptionCredits, 50);
  assert.equal(status.userPaygateTier, "PAYGATE_TIER_NOT_PAID");
  assert.equal(status.sku, "G1_FREEMIUM");
  assert.equal(status.serviceTier, "SERVICE_TIER_ENTRY");
});

test("transient credit lookup failure keeps the last known balance visible", async () => {
  let calls = 0;
  const service = createFlowAccountStatusService(providers({
    lookupCredits: async () => {
      calls += 1;
      if (calls > 1) throw new Error("temporary provider failure");
      return 72;
    },
  }));
  const live = await service.get({ force: true });
  service.invalidate("profile-a");
  const fallback = await service.get({ force: true });
  assert.equal(live.remainingCredits, 72);
  assert.equal(fallback.remainingCredits, 72);
  assert.equal(fallback.freshness, "cached");
  assert.equal(calls, 2);
});

test("client publishes the connect response immediately and queues forced refreshes", () => {
  const store = fs.readFileSync(new URL("../lib/client/flow-account-status-store.ts", import.meta.url), "utf8");
  const presentation = fs.readFileSync(new URL("../lib/client/flow-account-status.mjs", import.meta.url), "utf8");
  assert.match(store, /payload\.accountStatus/);
  assert.match(store, /publish\(normalizeFlowAccountStatus\(payload\.accountStatus\)/);
  assert.match(store, /previous\.catch\(\(\) => \{\}\)\.then\(\(\) => performFlowAccountRefresh\(true\)\)/);
  assert.doesNotMatch(presentation, /!status\.accountIdentifier/);
  assert.match(presentation, /status\.accountIdentifier \|\| "เชื่อมต่อ Flow แล้ว"/);
});

test("concurrent refresh coalesces and selected account routing never uses another profile", async () => {
  let calls = 0;
  const service = createFlowAccountStatusService(providers({
    resolveAccount: async (installId) => {
      assert.equal(installId, "profile-a");
      return { id: "account-selected", email: "selected@example.com", installId };
    },
    lookupCredits: async (account) => {
      assert.equal(account.id, "account-selected");
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 12;
    },
  }));
  const [a, b] = await Promise.all([service.get({ force: true }), service.get({ force: true })]);
  assert.equal(a.remainingCredits, 12);
  assert.equal(b.remainingCredits, 12);
  assert.equal(calls, 1);
});

test("server and external Flow adapter expose only safe fields and parse both credit response fields", () => {
  const server = fs.readFileSync(new URL("../bridge/server.mjs", import.meta.url), "utf8");
  const adapter = fs.readFileSync(new URL("../bridge/flow-direct-adapter.py", import.meta.url), "utf8");
  const engine = fs.readFileSync(new URL("../bridge/flow-engine.mjs", import.meta.url), "utf8");
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  assert.match(server, /url\.pathname === "\/api\/flow\/account-status"/);
  assert.match(server, /url\.searchParams\.get\("refresh"\) === "1"/);
  assert.match(server, /expectedAccountIdentity:\s*account\.id \|\| account\.email/);
  // failClosed is conditional now, not always true: a free low-priority model has no positive
  // credit to check, so failing closed on the credit lookup would block a run that cannot cost
  // anything. Paid models still fail closed.
  assert.match(server, /flowAccountStatus\.get\(\{[\s\S]*failClosed:\s*creditRequired/);
  assert.match(server, /expectedBindingKey:/);
  assert.match(runner, /await context\.onGenerationTerminal\?\.\(\)/);
  assert.match(server, /onGenerationTerminal:\s*async[\s\S]*flowAccountStatus\.invalidate/);
  assert.match(adapter, /if name\.lower\(\) != "key"/);
  assert.match(adapter, /response_payload\.get\("credits", 0\)/);
  assert.match(adapter, /response_payload\.get\("serviceTier"\)/);
  assert.match(engine, /raw\.credits \?\? 0/);
  assert.doesNotMatch(engine, /raw\.credits \?\? raw\.subscriptionCredits/);
  assert.doesNotMatch(adapter, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(server, /remainingCredits:\s*5\b/);
  assert.doesNotMatch(engine, /provider:\s*["']grok["']|generateGrok|grokGenerate/i);
});

test("sidebar always shows the credit indicator for an authenticated Flow account", () => {
  const sidebar = fs.readFileSync(new URL("../app/flow-account-sidebar-status.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /flowStatus\.remainingCredits \?\? "กำลังตรวจสอบ"/);
});
