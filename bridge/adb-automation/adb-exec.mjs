// Raw `adb` process execution + a per-device "stop requested" registry, shared by every
// other module in bridge/adb-automation/. Port of BKode_tiktok_ADB's core/adb.js, adapted
// from CommonJS to this project's ESM convention and simplified to what Blue Viral actually
// needs (no Electron-packaged-userData env patching — this bridge always runs as a plain
// Node process on the developer's own machine, same assumption bridge/adb-bridge.mjs makes).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isValidDeviceId, resolveAdbTarget } from "./adb-target.mjs";

const execFileAsync = promisify(execFile);
const ADB_EXEC_TIMEOUT_MS = 20_000;

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

// Launching 80 adb.exe children simultaneously makes the single ADB server and USB host
// controllers slower, not faster. Keep a broad queue so normal flow commands remain highly
// parallel without creating a process/USB storm.
const MAX_CONCURRENT_ADB_COMMANDS = boundedInteger(process.env.BLUE_VIRAL_ADB_COMMAND_CONCURRENCY, 32, 4, 128);
let activeAdbCommands = 0;
const adbCommandWaiters = [];

async function withAdbCommandSlot(task) {
  if (activeAdbCommands >= MAX_CONCURRENT_ADB_COMMANDS) {
    await new Promise((resolve) => adbCommandWaiters.push(resolve));
  }
  activeAdbCommands += 1;
  try {
    return await task();
  } finally {
    activeAdbCommands -= 1;
    adbCommandWaiters.shift()?.();
  }
}

const stopRequested = new Set();

export function requestStop(deviceId) {
  stopRequested.add(deviceId);
}
export function clearStop(deviceId) {
  stopRequested.delete(deviceId);
}
export function isStopRequested(deviceId) {
  return stopRequested.has(deviceId);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Chunked delay that returns early (resolves false) if a stop was requested mid-wait —
// every flow step awaits this instead of a plain sleep so Stop is responsive.
export async function sleepWithStop(deviceId, ms) {
  const step = 100;
  let waited = 0;
  while (waited < ms) {
    if (isStopRequested(deviceId)) return false;
    await sleep(Math.min(step, ms - waited));
    waited += step;
  }
  return !isStopRequested(deviceId);
}

export function isValidSerial(serial) {
  return isValidDeviceId(serial);
}

// `adb -s <deviceId> <...args>`. Throws on non-zero exit or on a stop request.
export async function adb(deviceId, args, options = {}) {
  if (!isValidSerial(deviceId)) throw new Error("invalid device id");
  if (isStopRequested(deviceId)) throw new Error("Queue runner stopped");
  const target = resolveAdbTarget(deviceId);
  const { stdout, stderr } = await withAdbCommandSlot(() => {
    if (isStopRequested(deviceId)) throw new Error("Queue runner stopped");
    return execFileAsync("adb", ["-P", String(target.adbServerPort), "-s", target.serial, ...args], {
      timeout: options.timeoutMs || ADB_EXEC_TIMEOUT_MS,
      maxBuffer: options.maxBuffer || 10 * 1024 * 1024,
      encoding: options.encoding || "utf8",
    });
  });
  return { stdout, stderr };
}

// Like adb() but returns a raw Buffer (for exec-out / screenshots / binary dumps).
export async function adbBuffer(deviceId, args, options = {}) {
  if (!isValidSerial(deviceId)) throw new Error("invalid device id");
  const target = resolveAdbTarget(deviceId);
  const { stdout } = await withAdbCommandSlot(() => execFileAsync("adb", ["-P", String(target.adbServerPort), "-s", target.serial, ...args], {
    timeout: options.timeoutMs || ADB_EXEC_TIMEOUT_MS,
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
    encoding: "buffer",
  }));
  return stdout;
}

// `adb <...args>` without device targeting (e.g. `devices -l`).
export async function adbRaw(args, options = {}) {
  const { stdout } = await withAdbCommandSlot(() => execFileAsync("adb", args, {
    timeout: options.timeoutMs || ADB_EXEC_TIMEOUT_MS,
    maxBuffer: options.maxBuffer || 10 * 1024 * 1024,
    encoding: "utf8",
  }));
  return stdout;
}

export function adbConcurrencyCapacity() {
  return { maxConcurrentCommands: MAX_CONCURRENT_ADB_COMMANDS };
}
