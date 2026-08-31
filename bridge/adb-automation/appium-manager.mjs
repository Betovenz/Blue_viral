// Scalable Appium/ADB port manager.
//
// UiAutomator2 needs one unique systemPort and MJPEG port per Android device, but it does
// not need one heavyweight Appium Node process per device. A small shared server pool can
// host many parallel sessions as long as those device ports never collide. This layout
// reserves 512 device slots by default (configurable) and repairs old/duplicate mappings.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const HOST = "127.0.0.1";
const BASE_PATH = "/";
const BASE_APPIUM_PORT = 4723;
const BASE_SYSTEM_PORT = 30_000;
const BASE_MJPEG_PORT = 31_000;
const START_TIMEOUT_MS = 60_000;
const APPIUM_COMMAND = process.env.BLUE_VIRAL_APPIUM_COMMAND || (process.platform === "win32" ? "appium.cmd" : "appium");

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

// 30 workers gives a 60-device cohort two sessions per Appium process. This removes the
// old eight-process queue without paying the RAM/process cost of one Node server per phone.
const APPIUM_SERVER_POOL_SIZE = boundedInteger(process.env.BLUE_VIRAL_APPIUM_SERVER_POOL_SIZE, 30, 1, 64);
const MAX_DEVICE_SLOTS = boundedInteger(process.env.BLUE_VIRAL_ADB_MAX_DEVICES, 512, 128, 1_000);

const stateDir = path.resolve(process.env.BLUE_VIRAL_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral"));
const portMapFile = path.join(stateDir, "adb-automation-appium-ports.json");

function readPortMap() {
  try { return JSON.parse(fs.readFileSync(portMapFile, "utf8")); } catch { return {}; }
}

function writePortMap(map) {
  fs.mkdirSync(path.dirname(portMapFile), { recursive: true });
  const temporary = `${portMapFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(map, null, 2));
  fs.renameSync(temporary, portMapFile);
}

export function makeAppiumPortSlot(slot, udid, updatedAt = new Date().toISOString()) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_DEVICE_SLOTS) {
    throw new Error(`ADB device capacity exceeded (${MAX_DEVICE_SLOTS} devices)`);
  }
  return {
    udid,
    slot,
    host: HOST,
    path: BASE_PATH,
    appiumPort: BASE_APPIUM_PORT + (slot % APPIUM_SERVER_POOL_SIZE),
    systemPort: BASE_SYSTEM_PORT + slot,
    mjpegPort: BASE_MJPEG_PORT + slot,
    updatedAt,
  };
}

function normalizePortMap(input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const ordered = Object.entries(source)
    .filter(([udid]) => typeof udid === "string" && udid.length > 0)
    .sort((left, right) => {
      const a = Number.isInteger(left[1]?.slot) ? left[1].slot : Number.MAX_SAFE_INTEGER;
      const b = Number.isInteger(right[1]?.slot) ? right[1].slot : Number.MAX_SAFE_INTEGER;
      return a - b || left[0].localeCompare(right[0]);
    });
  const normalized = {};
  const used = new Set();
  for (const [udid, previous] of ordered) {
    let slot = Number(previous?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_DEVICE_SLOTS || used.has(slot)) {
      slot = 0;
      while (used.has(slot) && slot < MAX_DEVICE_SLOTS) slot += 1;
    }
    if (slot >= MAX_DEVICE_SLOTS) throw new Error(`ADB device capacity exceeded (${MAX_DEVICE_SLOTS} devices)`);
    used.add(slot);
    normalized[udid] = makeAppiumPortSlot(
      slot,
      udid,
      typeof previous?.updatedAt === "string" ? previous.updatedAt : new Date().toISOString(),
    );
  }
  return normalized;
}

function findAvailableSlot(udid) {
  const raw = readPortMap();
  const map = normalizePortMap(raw);
  if (map[udid]) {
    if (JSON.stringify(raw) !== JSON.stringify(map)) writePortMap(map);
    return map[udid];
  }
  const usedSlots = new Set(Object.values(map).map((entry) => entry.slot));
  let slot = 0;
  while (usedSlots.has(slot) && slot < MAX_DEVICE_SLOTS) slot += 1;
  if (slot >= MAX_DEVICE_SLOTS) throw new Error(`ADB device capacity exceeded (${MAX_DEVICE_SLOTS} devices)`);
  const created = makeAppiumPortSlot(slot, udid);
  map[udid] = created;
  writePortMap(map);
  return created;
}

export function reserveAppiumPorts(udids = []) {
  return [...new Set(udids.map((value) => String(value || "").trim()).filter(Boolean))]
    .map((udid) => findAvailableSlot(udid));
}

async function isAppiumPortOpen(host, port, pathname) {
  try {
    const response = await fetch(`http://${host}:${port}${pathname}status`.replace("//status", "/status"), {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return false;
    const payload = await response.json().catch(() => null);
    return Boolean(payload?.value?.build?.version || payload?.build?.version);
  } catch {
    return false;
  }
}

const childByPort = new Map();
const startingByPort = new Map();
const readyAtByPort = new Map();
const SERVER_HEALTH_TTL_MS = 15_000;

async function spawnAppiumServer(info) {
  const args = [
    "--address", info.host,
    "--port", String(info.appiumPort),
    "--base-path", info.path,
    "--log-no-colors",
  ];
  if (String(process.env.BLUE_VIRAL_APPIUM_RELAXED_SECURITY || "1") === "1") args.push("--relaxed-security");
  const child = spawn(APPIUM_COMMAND, args, {
    windowsHide: true,
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (chunk) => {
    const message = chunk.toString("utf8");
    if (/error/i.test(message)) console.error(`[appium-pool:${info.appiumPort}] ${message.trim()}`);
  });
  childByPort.set(info.appiumPort, child);
  child.on("exit", () => {
    if (childByPort.get(info.appiumPort) === child) childByPort.delete(info.appiumPort);
    readyAtByPort.delete(info.appiumPort);
  });
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isAppiumPortOpen(info.host, info.appiumPort, info.path)) {
      readyAtByPort.set(info.appiumPort, Date.now());
      return;
    }
    if (child.exitCode !== null) throw new Error(`Appium pool server on port ${info.appiumPort} exited early (code ${child.exitCode})`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Appium pool server on port ${info.appiumPort} did not become ready within ${START_TIMEOUT_MS}ms`);
}

async function ensureAppiumServer(info) {
  if (Date.now() - (readyAtByPort.get(info.appiumPort) || 0) < SERVER_HEALTH_TTL_MS) return info;
  if (await isAppiumPortOpen(info.host, info.appiumPort, info.path)) {
    readyAtByPort.set(info.appiumPort, Date.now());
    return info;
  }
  if (!startingByPort.has(info.appiumPort)) {
    const startPromise = spawnAppiumServer(info).finally(() => startingByPort.delete(info.appiumPort));
    startingByPort.set(info.appiumPort, startPromise);
  }
  await startingByPort.get(info.appiumPort);
  readyAtByPort.set(info.appiumPort, Date.now());
  return info;
}

export async function ensureAppiumForDevice(udid) {
  return ensureAppiumServer(findAvailableSlot(udid));
}

// Start every Appium pool process needed by a batch once, in parallel. Device sessions are
// still created with the controlled concurrency in ui2.mjs, but no device has to be the one
// unlucky request that waits for its shared server process to boot.
export async function prewarmAppiumForDevices(udids = []) {
  const byPort = new Map(reserveAppiumPorts(udids).map((info) => [info.appiumPort, info]));
  await Promise.all([...byPort.values()].map((info) => ensureAppiumServer(info)));
  return [...byPort.values()];
}

// A server is shared by many devices, so ending one device must not kill its pool server.
export function stopAppiumForDevice() {}

export function stopAllAppiumServers() {
  for (const child of childByPort.values()) {
    if (child && child.exitCode === null) child.kill();
  }
  childByPort.clear();
  readyAtByPort.clear();
}

export function appiumPortCapacity() {
  return {
    maxDevices: MAX_DEVICE_SLOTS,
    serverPoolSize: APPIUM_SERVER_POOL_SIZE,
    appiumPorts: Array.from({ length: APPIUM_SERVER_POOL_SIZE }, (_, index) => BASE_APPIUM_PORT + index),
    systemPortRange: [BASE_SYSTEM_PORT, BASE_SYSTEM_PORT + MAX_DEVICE_SLOTS - 1],
    mjpegPortRange: [BASE_MJPEG_PORT, BASE_MJPEG_PORT + MAX_DEVICE_SLOTS - 1],
  };
}
