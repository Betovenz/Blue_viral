import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

test("Extension chooses the newest compatible Bridge and periodically refreshes its target", async () => {
  const saved = [];
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: "0.17.9" }) },
    storage: {
      local: {
        get: async () => ({ port: 22222 }),
        set: async (value) => { saved.push(value); },
      },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const port = Number(new URL(url).port);
    if (![22222, 22223].includes(port)) throw new Error("closed");
    return {
      ok: true,
      json: async () => ({
        service: "blue-viral",
        protocolVersion: 4,
        extensionVersion: "0.17.9",
        startedAt: port === 22223 ? "2026-08-31T10:00:00.000Z" : "2026-08-31T09:00:00.000Z",
      }),
    };
  };
  try {
    const protocol = await import(`../Main Extension/src/lib/protocol.js?test=${Date.now()}`);
    assert.equal(await protocol.discoverPort(), 22223);
    assert.deepEqual(saved.at(-1), { port: 22223 });
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.chrome;
  }

  const [background, ws, server] = await Promise.all([
    readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8"),
    readFile(new URL("../Main Extension/src/lib/ws-client.js", import.meta.url), "utf8"),
    readFile(new URL("../bridge/server.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(background, /void bus\.refreshTarget\(\)/);
  assert.match(ws, /async refreshTarget\(\)/);
  assert.match(server, /startedAt: BRIDGE_STARTED_AT/);
});

// Relaxing the version gate on the Bridge alone was not enough: the Extension runs its OWN check
// against /api/health during port discovery, and an exact-match there meant an older build never
// even found the port - the Bridge saw no socket at all, and the app just said "Extension Offline".
async function discoverAgainst(manifestVersion, health) {
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: manifestVersion }) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (Number(new URL(url).port) !== 22222) throw new Error("closed");
    return { ok: true, json: async () => ({ service: "blue-viral", protocolVersion: 4, startedAt: "2026-09-06T00:00:00.000Z", ...health }) };
  };
  try {
    const protocol = await import(`../Main Extension/src/lib/protocol.js?test=${Date.now()}${Math.random()}`);
    return await protocol.discoverPort();
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.chrome;
  }
}

test("an older Extension connects to a Bridge that advertises a supported range", async () => {
  const health = { extensionVersion: "0.17.9", extensionVersionMinimum: "0.15.3" };
  assert.equal(await discoverAgainst("0.17.0", health), 22222);
  assert.equal(await discoverAgainst("0.15.3", health), 22222, "the floor itself is inside the range");
  assert.equal(await discoverAgainst("0.17.9", health), 22222, "the current version still connects");
});

test("the Extension still refuses a Bridge outside the advertised range", async () => {
  const health = { extensionVersion: "0.17.9", extensionVersionMinimum: "0.15.3" };
  assert.equal(await discoverAgainst("0.15.2", health), null, "below the floor");
  assert.equal(await discoverAgainst("0.18.0", health), null, "newer than the Bridge");
});

test("a Bridge with no advertised floor is still matched exactly", async () => {
  // An older Bridge predates the range field and genuinely expects one exact version, so
  // connecting to it on a guess would fail later at the capability gate instead of here.
  const health = { extensionVersion: "0.17.9" };
  assert.equal(await discoverAgainst("0.17.0", health), null);
  assert.equal(await discoverAgainst("0.17.9", health), 22222);
});
