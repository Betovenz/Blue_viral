import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

test("Extension chooses the newest compatible Bridge and periodically refreshes its target", async () => {
  const saved = [];
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: "0.15.3" }) },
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
        extensionVersion: "0.15.3",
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
