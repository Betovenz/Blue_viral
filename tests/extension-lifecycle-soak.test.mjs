import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { freePort } from "./helpers/free-port.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "blue-viral-lifecycle-soak-"));

// The port is asked of the OS, never hardcoded: this file spawns the Bridge with
// BLUE_VIRAL_BRIDGE_PORT set, which disables its scan-forward recovery, so a clash kills the
// Bridge outright. See tests/helpers/free-port.mjs for the full story.
const port = await freePort();
const installId = "install-lifecycle-soak";
const capabilities = ["ping", "status", "ensureFlowTab", "harvestLabs", "mintCaptcha", "refreshCaptcha", "connectProvider", "generateGrok", "scanTikTokProfile", "publishTikTok"];
let child;
let client;
const clients = new Set();
let heartbeatCount = 0;
let extensionCommands = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectExtension({ disconnectOnFirstCommand = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/extension`, {
      origin: "chrome-extension://abebkgfmahkkinfhbdajoonheejabmon",
    });
    socket.once("error", reject);
    socket.once("open", () => {
      clients.add(socket);
      socket.send(JSON.stringify({
        v: 4,
        type: "ext.hello",
        jobId: null,
        data: { installId, profileLabel: "Chrome Soak", extensionRole: "main", version: "0.17.9", protocolVersion: 4, capabilities },
      }));
      resolve(socket);
    });
    socket.once("close", () => clients.delete(socket));
    let mustDisconnect = disconnectOnFirstCommand;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString("utf8"));
      if (message.type === "ext.ping") {
        heartbeatCount += 1;
        socket.send(JSON.stringify({ v: 4, type: "ext.pong", jobId: message.jobId, data: { receivedAt: new Date().toISOString() } }));
      }
      if (message.type === "ext.command") {
        extensionCommands += 1;
        if (mustDisconnect) {
          mustDisconnect = false;
          socket.close(1001, "restart");
          setTimeout(async () => {
            try { client = await connectExtension(); } catch {}
          }, 100);
          return;
        }
        socket.send(JSON.stringify({
          v: 4,
          type: "ext.result",
          jobId: message.jobId,
          data: { action: message.data.action, ok: true, token: message.data.action === "mintCaptcha" ? "test-only" : undefined },
        }));
      }
    });
  });
}

async function waitForBridge() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error("Bridge did not start for lifecycle soak");
}

async function issue(action, extra = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/extension/command`, {
    method: "POST",
    headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
    body: JSON.stringify({ action, provider: "google_flow", ...extra }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.ok, true);
  return payload.data;
}

test("90-second Direct API wait retains heartbeat then IMAGE and VIDEO captcha commands work", { timeout: 110_000 }, async () => {
  child = spawn(process.execPath, ["bridge/server.mjs"], {
    cwd: projectRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      BLUE_VIRAL_BRIDGE_PORT: String(port),
      BLUE_VIRAL_EXTENSION_PROFILES_FILE: path.join(runtimeRoot, "profiles.json"),
      BLUE_VIRAL_MEDIA_DIR: path.join(runtimeRoot, "media"),
    },
  });
  await waitForBridge();
  client = await connectExtension();
  await delay(90_500);
  const image = await issue("mintCaptcha", { captchaAction: "IMAGE_GENERATION" });
  const video = await issue("mintCaptcha", { captchaAction: "VIDEO_GENERATION" });
  assert.equal(image.ok, true);
  assert.equal(video.ok, true);
  assert.ok(heartbeatCount >= 6, `expected periodic heartbeats, received ${heartbeatCount}`);
});

test("disconnect during a non-charge Extension stage reconnects to the same install and resumes", { timeout: 10_000 }, async () => {
  if (client && client.readyState < WebSocket.CLOSING) {
    const closed = once(client, "close");
    client.close(1000, "test transition");
    await closed;
  }
  client = await connectExtension({ disconnectOnFirstCommand: true });
  await delay(100);
  const before = extensionCommands;
  const result = await issue("ensureFlowTab");
  assert.equal(result.ok, true);
  assert.equal(result.action, "ensureFlowTab");
  assert.equal(extensionCommands - before, 2, "only the idempotent Extension command may be retried");
});

test.after(async () => {
  for (const socket of clients) {
    try { socket.terminate(); } catch {}
  }
  clients.clear();
  if (child && child.exitCode === null) {
    child.kill();
    await Promise.race([
      once(child, "exit"),
      delay(5_000).then(() => { if (child.exitCode === null) child.kill("SIGKILL"); }),
    ]);
  }
  await rm(runtimeRoot, { recursive: true, force: true });
});
