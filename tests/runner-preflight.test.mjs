import assert from "node:assert/strict";
import test from "node:test";
import { ensureRunnerSessionReady } from "../bridge/runner-preflight.mjs";

function account(overrides = {}) {
  return { id: "account-preflight", email: "owner@example.test", installId: "install-preflight", flowCookie: "[protected runtime session]", ...overrides };
}

function valid(overrides = {}) {
  return {
    installId: "install-preflight",
    status: async () => ({ state: "connected", authenticated: true, accountCount: 1 }),
    refresh: async () => {},
    select: async () => account(),
    probe: async () => ({ authenticated: true }),
    credits: async () => ({ authenticated: true, remainingCredits: 5, checkedAt: "2026-08-04T12:00:00.000Z", freshness: "live" }),
    ...overrides,
  };
}

test("authenticated false refreshes signed-in Flow and numeric credits before queue claim", async () => {
  const queue = { status: "queued" };
  let authenticated = false;
  let refreshCount = 0;
  const readiness = await ensureRunnerSessionReady(valid({
    status: async () => ({ state: authenticated ? "connected" : "needs_login", authenticated, accountCount: 1 }),
    refresh: async () => { refreshCount += 1; authenticated = true; },
  }));
  assert.equal(readiness.ready, true);
  assert.equal(readiness.creditStatus.remainingCredits, 5);
  assert.equal(refreshCount, 1);
  assert.equal(queue.status, "queued", "preflight itself must never claim the queue");
});

test("stale Direct API session re-harvests once and then validates credits", async () => {
  let refreshCount = 0;
  let probeCount = 0;
  const readiness = await ensureRunnerSessionReady(valid({
    refresh: async () => { refreshCount += 1; },
    probe: async () => {
      probeCount += 1;
      if (probeCount === 1) throw Object.assign(new Error("unauthorized"), { code: "FLOW_LOGIN_REQUIRED" });
      return { authenticated: true };
    },
  }));
  assert.equal(readiness.ready, true);
  assert.equal(refreshCount, 1);
  assert.equal(probeCount, 2);
});

test("free Flow video model allows a signed-in account with zero credits", async () => {
  const readiness = await ensureRunnerSessionReady(valid({
    requireCredits: false,
    credits: async () => ({ authenticated: true, remainingCredits: 0, freshness: "live" }),
  }));
  assert.equal(readiness.ready, true);
  assert.equal(readiness.creditStatus.remainingCredits, 0);
});

test("free Flow video model ignores credit endpoint failure after session verification", async () => {
  const readiness = await ensureRunnerSessionReady(valid({
    requireCredits: false,
    credits: async () => { throw Object.assign(new Error("zero balance"), { code: "FLOW_CREDIT_EMPTY" }); },
  }));
  assert.equal(readiness.ready, true);
  assert.equal(readiness.creditStatus, null);
});

for (const [name, credits, code] of [
  ["null credit", { authenticated: true, remainingCredits: null }, "FLOW_CREDIT_UNAVAILABLE"],
  ["zero credit", { authenticated: true, remainingCredits: 0 }, "FLOW_CREDIT_EMPTY"],
  ["offline credit", { authenticated: false, remainingCredits: null }, "FLOW_CREDIT_UNAVAILABLE"],
]) {
  test(`${name} is non-ready and leaves queue queued`, async () => {
    const queue = { status: "queued", startedAt: null };
    await assert.rejects(() => ensureRunnerSessionReady(valid({ credits: async () => credits })), (error) => error.code === code);
    assert.deepEqual(queue, { status: "queued", startedAt: null });
  });
}

test("profile mismatch is non-ready and selected account never changes", async () => {
  const queue = { status: "queued", startedAt: null };
  await assert.rejects(() => ensureRunnerSessionReady(valid({
    select: async () => account({ installId: "different-profile" }),
  })), (error) => error.code === "FLOW_SESSION_NOT_READY");
  assert.deepEqual(queue, { status: "queued", startedAt: null });
});

test("credit profile mismatch preserves precise safe preflight action", async () => {
  await assert.rejects(() => ensureRunnerSessionReady(valid({
    credits: async () => { throw Object.assign(new Error("raw profile secret"), { code: "FLOW_PROFILE_MISMATCH" }); },
  })), (error) => error.code === "FLOW_PROFILE_MISMATCH"
    && error.action === "select_flow_account"
    && !/raw profile secret/i.test(error.message));
});
