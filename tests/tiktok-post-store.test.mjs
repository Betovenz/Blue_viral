import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("saving a duplicate TikTok handle retires the old Extension installId", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "blue-viral-tiktok-store-"));
  t.after(() => {
    delete process.env.BLUE_VIRAL_STATE_DIR;
    return fs.rm(root, { recursive: true, force: true });
  });
  process.env.BLUE_VIRAL_STATE_DIR = root;
  const store = await import(`../bridge/tiktok-post-store.mjs?test=${Date.now()}`);

  store.saveTikTokAccounts([{
    installId: "extension-old",
    profileLabel: "Chrome old",
    uniqueId: "SameAccount",
    loginState: "signed_in",
    scannedAt: "2026-08-31T10:00:00.000Z",
  }]);
  const rows = store.saveTikTokAccounts([{
    installId: "extension-new",
    profileLabel: "Chrome new",
    uniqueId: "sameaccount",
    loginState: "signed_in",
    scannedAt: "2026-08-31T11:00:00.000Z",
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].installId, "extension-new");
  assert.equal(rows[0].uniqueId, "sameaccount");
});

test("Main Extension wins a duplicate TikTok account even when Sub was scanned later", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "blue-viral-tiktok-main-priority-"));
  t.after(() => {
    delete process.env.BLUE_VIRAL_STATE_DIR;
    return fs.rm(root, { recursive: true, force: true });
  });
  process.env.BLUE_VIRAL_STATE_DIR = root;
  const store = await import(`../bridge/tiktok-post-store.mjs?priority=${Date.now()}`);

  store.saveTikTokAccounts([{
    installId: "main-install",
    extensionRole: "main",
    profileLabel: "Main Chrome",
    uniqueId: "same-account",
    loginState: "signed_in",
    scannedAt: "2026-09-01T01:00:00.000Z",
  }]);
  const rows = store.saveTikTokAccounts([{
    installId: "sub-install",
    extensionRole: "tiktok",
    profileLabel: "Sub Chrome",
    uniqueId: "SAME-ACCOUNT",
    loginState: "signed_in",
    scannedAt: "2026-09-01T02:00:00.000Z",
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].installId, "main-install");
  assert.equal(rows[0].extensionRole, "main");
});

test("a live Sub account can replace an offline duplicate Main account", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "blue-viral-tiktok-live-sub-"));
  t.after(() => {
    delete process.env.BLUE_VIRAL_STATE_DIR;
    return fs.rm(root, { recursive: true, force: true });
  });
  process.env.BLUE_VIRAL_STATE_DIR = root;
  const store = await import(`../bridge/tiktok-post-store.mjs?liveSub=${Date.now()}`);
  store.saveTikTokAccounts([{
    installId: "offline-main",
    extensionRole: "main",
    uniqueId: "shared-handle",
    connected: false,
    scannedAt: "2026-09-01T03:00:00.000Z",
  }]);
  const rows = store.saveTikTokAccounts([{
    installId: "live-sub",
    extensionRole: "tiktok",
    uniqueId: "SHARED-HANDLE",
    connected: true,
    scannedAt: "2026-09-01T02:00:00.000Z",
  }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].installId, "live-sub");
});
