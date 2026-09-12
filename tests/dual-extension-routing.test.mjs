import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { freePort } from "./helpers/free-port.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-dual-extension-"));
const port = await freePort();
const projectRoot = path.resolve(import.meta.dirname, "..");
const sockets = [];
let child;
let childError = "";

const contracts = {
  main: {
    id: "main-dual-extension",
    origin: "chrome-extension://abebkgfmahkkinfhbdajoonheejabmon",
    version: "0.17.9",
    capabilities: ["ping", "status", "ensureFlowTab", "harvestLabs", "mintCaptcha", "refreshCaptcha", "connectProvider", "generateGrok", "scanTikTokProfile", "publishTikTok", "flowRoomCreate", "flowWebTokens"],
  },
  tiktok: {
    id: "tiktok-dual-extension",
    origin: "chrome-extension://ckdfiloaoahgogjgbbafllmppafdhjco",
    version: "0.1.0",
    capabilities: ["ping", "status", "scanTikTokProfile", "publishTikTok"],
  },
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBridge() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await delay(100);
  }
  throw new Error(`Bridge did not start: ${childError}`);
}

async function connect(role, received) {
  const contract = contracts[role];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/extension`, { origin: contract.origin });
  sockets.push(socket);
  await once(socket, "open");
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString("utf8"));
    if (message.type === "ext.ping") {
      socket.send(JSON.stringify({ v: 4, type: "ext.pong", jobId: message.jobId, data: {} }));
    }
    if (message.type === "ext.command") {
      received.push(message.data);
      socket.send(JSON.stringify({
        v: 4,
        type: "ext.result",
        jobId: message.jobId,
        data: { ok: true, action: message.data.action, role, providers: { [message.data.provider]: { loginState: "signed_in" } } },
      }));
    }
  });
  socket.send(JSON.stringify({
    v: 4,
    type: "ext.hello",
    jobId: null,
    data: {
      installId: contract.id,
      profileLabel: `${role} profile`,
      extensionRole: role,
      version: contract.version,
      protocolVersion: 4,
      capabilities: contract.capabilities,
    },
  }));
}

async function issue(provider, installId = "") {
  const response = await fetch(`http://127.0.0.1:${port}/api/extension/command`, {
    method: "POST",
    headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "status", provider, installId }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return payload.data;
}

test("Bridge keeps Flow on Main, prefers Main for TikTok, and honors a locked Sub installId", async () => {
  child = spawn(process.execPath, ["bridge/server.mjs"], {
    cwd: projectRoot,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      BLUE_VIRAL_BRIDGE_PORT: String(port),
      BLUE_VIRAL_EXTENSION_PROFILES_FILE: path.join(root, "profiles.json"),
      BLUE_VIRAL_MEDIA_DIR: path.join(root, "media"),
    },
  });
  child.stderr.on("data", (chunk) => { childError += chunk.toString(); });
  await waitForBridge();
  const mainCommands = [];
  const tiktokCommands = [];
  await connect("main", mainCommands);
  await connect("tiktok", tiktokCommands);
  await delay(100);
  assert.equal((await issue("google_flow")).role, "main");
  assert.equal((await issue("tiktok")).role, "main");
  assert.equal((await issue("tiktok", contracts.tiktok.id)).role, "tiktok");
  assert.equal(mainCommands.length, 2);
  assert.equal(mainCommands[0].provider, "google_flow");
  assert.equal(mainCommands[1].provider, "tiktok");
  assert.equal(tiktokCommands.length, 1);
  assert.equal(tiktokCommands[0].provider, "tiktok");
});

test.after(async () => {
  for (const socket of sockets) { try { socket.terminate(); } catch {} }
  if (child?.exitCode === null) {
    child.kill();
    await Promise.race([once(child, "exit"), delay(3_000)]);
  }
  await rm(root, { recursive: true, force: true });
});
