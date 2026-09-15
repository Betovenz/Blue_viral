// Local ADB Bridge — standalone companion process for the /tiktok-adb page.
//
// Cloudflare Workers (what the web app itself runs on) has no filesystem,
// process, or USB access, so it cannot talk to `adb` — or read an arbitrary
// local folder — directly. This script is a small local Node HTTP server
// that does the things the web page cannot: shell out to `adb`, and list/
// serve video files from folders on this machine, over localhost. It is
// deliberately independent from bridge/server.mjs (the Extension bridge) —
// different concern, different process, so a bug here can't take down
// TikTok Web / Character Flow / anything else.
//
// Run with: npm run dev:adb-bridge
// (start-blue-viral.bat / scripts/start-dev.ps1 also launch this automatically)

import http from "node:http";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  readSchedules, getScheduleForDevice, setScheduleForDevice, deleteScheduleForDevice,
  getUsedMediaForDevice, getUsedMediaMap, readHistory,
} from "./adb-post-store.mjs";
import { createRunCohort, startDeviceRun, requestDeviceStop, isDeviceRunning } from "./adb-automation/run-service.mjs";
import { buildAutomationConfig } from "./adb-automation/config-map.mjs";
import {
  appiumPortCapacity, prewarmAppiumForDevices, reserveAppiumPorts, stopAllAppiumServers,
} from "./adb-automation/appium-manager.mjs";
import { closeAllUi2Drivers } from "./adb-automation/ui2.mjs";
import {
  DEFAULT_ADB_SERVER_PORT, isValidDeviceId, makeAdbDeviceId, resolveAdbTarget,
} from "./adb-automation/adb-target.mjs";
import { adbBuffer } from "./adb-automation/adb-exec.mjs";
import { importDeviceRegistry, listDeviceRegistry, removeDeviceRegistryEntry, saveDeviceRegistry } from "./device-registry-store.mjs";
import { readAutoReactSettings, saveAutoReactSettings } from "./auto-react-store.mjs";
import {
  autoReactSnapshot, planAutoReact, replaceDeviceMedia, startAutoReact, stopAutoReact, unpostedLibrary,
} from "./adb-automation/auto-react-runner.mjs";

const execFileAsync = promisify(execFile);

const HOST = "127.0.0.1";
const DEFAULT_PORT = 23480;
const PORT = Number(process.env.BLUE_VIRAL_ADB_BRIDGE_PORT || DEFAULT_PORT);
const INSTANCE_ID = String(process.env.BLUE_VIRAL_INSTANCE_ID || "development");
const APP_PORT = Number(process.env.BLUE_VIRAL_APP_URL?.match(/:(\d+)$/)?.[1] || process.env.PORT || 3000) || 3000;
const ADB_TIMEOUT_MS = 8000;
const ADB_LIST_TIMEOUT_MS = 3500;
const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function resolveScrcpyCommand() {
  const configured = process.env.BLUE_VIRAL_SCRCPY_PATH?.trim();
  if (configured) return configured;

  // Portable supplies BLUE_VIRAL_SCRCPY_PATH. Development/electron.bat does not, so reuse
  // the locally staged runtime tool when it exists instead of assuming scrcpy is on PATH.
  const localCandidates = [
    path.join(PROJECT_ROOT, "scrcpy", "scrcpy.exe"),
    path.join(PROJECT_ROOT, ".portable-build", "stage", "app", "scrcpy", "scrcpy.exe"),
  ];
  const localMatch = localCandidates.find((candidate) => fs.existsSync(candidate));
  if (localMatch) return localMatch;

  // A source checkout may have had its staging folder cleaned while retaining a previously
  // built portable. Prefer the newest complete build as the final local fallback.
  const buildsRoot = path.join(PROJECT_ROOT, "builds");
  try {
    const buildMatches = fs.readdirSync(buildsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(buildsRoot, entry.name, "app", "scrcpy", "scrcpy.exe"))
      .filter((candidate) => fs.existsSync(candidate))
      .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
    if (buildMatches[0]) return buildMatches[0];
  } catch { }
  return "scrcpy";
}

const SCRCPY_COMMAND = resolveScrcpyCommand();
const SUPPORTED_ADB_SERVER_PORTS = [5_037, 5_038];

function isAdbServerPort(port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: HOST, port });
    let settled = false;
    let response = "";
    const finish = (isAdb) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(isAdb);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => socket.write("000chost:version"));
    socket.on("data", (chunk) => {
      response += chunk.toString("ascii");
      if (response.length >= 4) finish(response.slice(0, 4) === "OKAY");
    });
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(response.slice(0, 4) === "OKAY"));
  });
}

async function discoverAdbServerPorts() {
  const secondaryAvailable = await isAdbServerPort(5_038);
  // Always query 5037 so the normal ADB daemon can start on first use. Query 5038 only when
  // an actual ADB protocol server answers there; no other local port is ever touched.
  return secondaryAvailable ? SUPPORTED_ADB_SERVER_PORTS : [DEFAULT_ADB_SERVER_PORT];
}

// The dev server's port isn't fixed (vinext picks the next free one when 3000
// is taken — e.g. by the Electron desktop build already running), so this
// only needs to confirm the request came from *some* localhost origin rather
// than pin one exact port. That's an acceptable trade-off for a bridge that
// only ever listens on 127.0.0.1 and only ever runs on the developer's own machine.
const LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function withCors(req, res) {
  const origin = req.headers.origin;
  if (origin && LOCAL_ORIGIN_PATTERN.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      // Start All can carry independent settings/text pools for hundreds of devices.
      if (raw.length > 16_000_000) req.destroy(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("Invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

// "1234567890ABCDEF    device usb:1-1 product:sunfish model:Pixel_4a device:sunfish transport_id:1"
// "R58N90ABCDE          unauthorized usb:1-2 transport_id:2"
// "emulator-5554        offline"
function parseAdbDevicesOutput(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const devices = [];
  for (const line of lines) {
    if (line.startsWith("List of devices attached")) continue;
    if (line.startsWith("*")) continue; // adb server startup chatter
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state, ...rest] = parts;
    const props = {};
    for (const token of rest) {
      const sep = token.indexOf(":");
      if (sep === -1) continue;
      props[token.slice(0, sep)] = token.slice(sep + 1);
    }
    devices.push({
      serial,
      state, // "device" | "unauthorized" | "offline"
      model: props.model?.replace(/_/g, " ") || null,
      product: props.product || null,
      transportId: props.transport_id || null,
    });
  }
  return devices;
}

async function checkAdbAvailable() {
  try {
    const { stdout } = await execFileAsync("adb", ["version"], { timeout: ADB_TIMEOUT_MS });
    const versionLine = stdout.split(/\r?\n/)[0] || "";
    return { available: true, version: versionLine };
  } catch (error) {
    return { available: false, error: error.code === "ENOENT" ? "adb not found on PATH" : String(error.message || error) };
  }
}

async function scanDevicesAcrossPorts() {
  const candidatePorts = await discoverAdbServerPorts();
  const results = await Promise.all(candidatePorts.map(async (adbServerPort) => {
    try {
      const { stdout } = await execFileAsync("adb", ["-P", String(adbServerPort), "devices", "-l"], { timeout: ADB_LIST_TIMEOUT_MS });
      const devices = parseAdbDevicesOutput(stdout).map((device) => ({
        ...device,
        udid: device.serial,
        serial: makeAdbDeviceId(adbServerPort, device.serial),
        adbServerPort,
      }));
      return { adbServerPort, devices };
    } catch {
      return { adbServerPort, devices: [] };
    }
  }));
  const devicesById = new Map();
  for (const result of results) {
    for (const device of result.devices) devicesById.set(device.serial, device);
  }
  return {
    devices: [...devicesById.values()],
    adbServerPorts: results.filter((result) => result.devices.length > 0 || result.adbServerPort === DEFAULT_ADB_SERVER_PORT).map((result) => result.adbServerPort),
  };
}

async function listDevices() {
  return (await scanDevicesAcrossPorts()).devices;
}

function isValidSerial(serial) {
  return isValidDeviceId(serial);
}

async function checkDevice(serial) {
  const target = resolveAdbTarget(serial);
  const { stdout } = await execFileAsync("adb", ["-P", String(target.adbServerPort), "-s", target.serial, "shell", "getprop", "ro.product.model"], { timeout: ADB_TIMEOUT_MS });
  return { reachable: true, model: stdout.trim() || null };
}

async function checkScrcpyAvailable() {
  try {
    await execFileAsync(SCRCPY_COMMAND, ["--version"], { timeout: ADB_TIMEOUT_MS });
    return { available: true };
  } catch (error) {
    return { available: false, error: error.code === "ENOENT" ? `scrcpy not found: ${SCRCPY_COMMAND}` : String(error.message || error) };
  }
}

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const CONTENT_TYPE_BY_EXT = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/x-m4v",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
};

async function listFolderMedia(folderPath, { includeImages = false } = {}) {
  const resolved = path.resolve(folderPath);
  const stat = await fsPromises.stat(resolved).catch(() => null);
  if (!stat) throw new Error("ไม่พบโฟลเดอร์นี้");
  if (!stat.isDirectory()) throw new Error("path ที่ให้มาไม่ใช่โฟลเดอร์");
  const entries = await fsPromises.readdir(resolved, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    const isVideo = VIDEO_EXTENSIONS.has(ext);
    const isImage = includeImages && IMAGE_EXTENSIONS.has(ext);
    if (!isVideo && !isImage) continue;
    const fullPath = path.join(resolved, entry.name);
    const fileStat = await fsPromises.stat(fullPath).catch(() => null);
    files.push({ name: entry.name, path: fullPath, sizeBytes: fileStat?.size ?? 0, type: isVideo ? "video" : "image" });
  }
  return { folder: resolved, files };
}

// Non-persisted per-device run state (mirrors the reference app's actual in-memory
// postDeviceService — it doesn't survive a restart there either). `running` is derived live
// from run-service.mjs's isDeviceRunning(), not tracked separately, so it can never drift
// from what's actually executing.
const deviceStartedAt = new Map();

// Live scan + Device Manager registry, in start order (order number, then serial). The Dashboard
// polls this every few seconds, and `adb devices` across two servers is not free, so the scan is
// reused for a short window.
let deviceScanCache = { at: 0, promise: null };
async function autoReactDevices() {
  if (Date.now() - deviceScanCache.at > 4_000 || !deviceScanCache.promise) {
    deviceScanCache = { at: Date.now(), promise: listDevices().catch(() => []) };
  }
  const scanned = await deviceScanCache.promise;
  const registry = listDeviceRegistry().devices;
  const byUdid = new Map(scanned.map((device) => [device.udid || device.serial, device]));
  const known = new Set([...scanned.map((device) => device.serial), ...Object.keys(registry)]);
  const rows = [];
  for (const serial of known) {
    const live = scanned.find((device) => device.serial === serial) || byUdid.get(serial) || null;
    const entry = registry[serial] || registry[live?.udid] || null;
    rows.push({
      serial: live?.serial || serial,
      udid: live?.udid || serial,
      model: live?.model || null,
      name: entry?.nickname || live?.model || "",
      career: entry?.career || "",
      gender: entry?.gender || "",
      orderNumber: entry?.orderNumber ?? null,
      online: live?.state === "device",
      state: live?.state || "offline",
      eligible: Boolean(entry?.authorized && entry?.shownOnPost),
    });
  }
  return rows.sort((left, right) => (
    (left.orderNumber ?? Number.MAX_SAFE_INTEGER) - (right.orderNumber ?? Number.MAX_SAFE_INTEGER)
    || left.serial.localeCompare(right.serial)
  ));
}

function getDeviceRunState(deviceId) {
  return { running: isDeviceRunning(deviceId), startedAt: deviceStartedAt.get(deviceId) || null };
}

function startAutomationRun(deviceId, input) {
  if (isDeviceRunning(deviceId)) throw new Error("Device is already running");
  const schedule = getScheduleForDevice(deviceId);
  const cfg = buildAutomationConfig({
    settings: input.settings || {},
    captionPoolText: input.captionPoolText || "",
    searchPoolText: input.searchPoolText || "",
    commentPoolText: input.commentPoolText || "",
    schedule,
  });
  const appBaseUrl = String(input.appBaseUrl || "").replace(/\/$/, "");
  if (!appBaseUrl) throw new Error("appBaseUrl is required so the bridge can fetch Results");
  pushDeviceLog(deviceId, `เริ่มงาน — Post:${cfg.postEnabled ? "เปิด" : "ปิด"} F1:${cfg.runF1 ? "เปิด" : "ปิด"} F2:${cfg.runF2 ? "เปิด" : "ปิด"}`);
  pushDeviceLog(deviceId, `ตั้งค่า Warmup — F1:${cfg.f1WarmupMinutes} นาที (${cfg.f1MinWatchSeconds}-${cfg.f1MaxWatchSeconds} วิ/คลิป) F2:${cfg.flow2WarmupMinutes} นาที (${cfg.flow2MinWatchSeconds}-${cfg.flow2MaxWatchSeconds} วิ/คลิป)`);
  const { startedAt } = startDeviceRun(deviceId, cfg, {
    selectedMediaOrder: schedule?.selectedMediaOrder || [],
    appBaseUrl,
    cohort: input.cohort || null,
    onLog: (message) => pushDeviceLog(deviceId, message),
  });
  deviceStartedAt.set(deviceId, startedAt);
  return { deviceId, ...getDeviceRunState(deviceId) };
}

// Small per-device ring buffer so the page's Log panel can show live automation progress —
// polled the same way the app's own Logs modal already polls (see app/logs-modal.tsx).
const MAX_LOG_LINES = 500;
const deviceLogs = new Map();
function pushDeviceLog(deviceId, message) {
  const lines = deviceLogs.get(deviceId) || [];
  lines.push({ at: new Date().toISOString(), message: String(message) });
  if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
  deviceLogs.set(deviceId, lines);
}

function serveLocalFile(req, res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPE_BY_EXT[ext];
  if (!contentType) {
    sendJson(res, 400, { ok: false, error: "ไม่รองรับไฟล์ประเภทนี้" });
    return;
  }
  fs.stat(filePath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "ไม่พบไฟล์นี้" });
      return;
    }
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = match && match[1] ? Number(match[1]) : 0;
      const end = match && match[2] ? Number(match[2]) : stat.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= stat.size) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": contentType,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { "Content-Length": stat.size, "Content-Type": contentType, "Accept-Ranges": "bytes" });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  withCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const adb = await checkAdbAvailable();
      sendJson(res, 200, { ok: true, service: "blue-viral-adb", host: HOST, port: PORT, appPort: APP_PORT, instanceId: INSTANCE_ID, adb });
      return;
    }

    if (req.method === "GET" && url.pathname === "/appium/ports") {
      sendJson(res, 200, { ok: true, capacity: appiumPortCapacity() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/devices") {
      const adb = await checkAdbAvailable();
      if (!adb.available) {
        sendJson(res, 200, { ok: false, error: adb.error, devices: [] });
        return;
      }
      const scan = await scanDevicesAcrossPorts();
      sendJson(res, 200, { ok: true, ...scan });
      return;
    }

    const checkMatch = url.pathname.match(/^\/devices\/([^/]+)\/check$/);
    if (req.method === "POST" && checkMatch) {
      const serial = decodeURIComponent(checkMatch[1]);
      if (!isValidSerial(serial)) {
        sendJson(res, 400, { ok: false, error: "invalid serial" });
        return;
      }
      try {
        const result = await checkDevice(serial);
        sendJson(res, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(res, 200, { ok: false, reachable: false, error: String(error.message || error) });
      }
      return;
    }

    // Launches scrcpy (https://github.com/Genymobile/scrcpy) for live screen mirroring/control
    // of one device — spawned detached so the bridge doesn't block waiting for the user to
    // close scrcpy's own window, which can stay open indefinitely.
    const scrcpyMatch = url.pathname.match(/^\/devices\/([^/]+)\/scrcpy$/);
    if (req.method === "POST" && scrcpyMatch) {
      const serial = decodeURIComponent(scrcpyMatch[1]);
      if (!isValidSerial(serial)) {
        sendJson(res, 400, { ok: false, error: "invalid serial" });
        return;
      }
      const scrcpy = await checkScrcpyAvailable();
      if (!scrcpy.available) {
        sendJson(res, 200, { ok: false, error: "ไม่พบ scrcpy บนเครื่อง — ติดตั้งแล้วเพิ่มลง PATH ก่อน (https://github.com/Genymobile/scrcpy/releases)" });
        return;
      }
      try {
        // Routed through launch-scrcpy.vbs rather than spawning scrcpy directly — Node's
        // windowsHide only suppresses the console of the direct child (scrcpy.exe itself), not
        // the console scrcpy's own bundled adb.exe subprocess pops up (confirmed live: an extra
        // black cmd window titled with the adb.exe path stayed open next to the real mirror
        // window). WScript.Shell's Run(...,0,...) inside the .vbs hides the whole process
        // tree's console allocation without affecting scrcpy's separate SDL mirror window.
        const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "launch-scrcpy.vbs");
        const target = resolveAdbTarget(serial);
        const child = spawn("wscript.exe", [scriptPath, SCRCPY_COMMAND, target.serial, String(target.adbServerPort)], { detached: true, stdio: "ignore", windowsHide: true });
        // Never awaited/joined — a late spawn failure would otherwise emit an unhandled 'error'
        // and crash this bridge.
        child.on("error", () => {});
        child.unref();
        sendJson(res, 200, { ok: true });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error.message || error) });
      }
      return;
    }

    // Opens a real native Windows folder-picker (Explorer-style dialog) so the user never has
    // to type a path by hand. The page itself is plain Chrome in app mode (see electron.bat),
    // not a real Electron app with IPC/dialog access — this bridge is the only process on the
    // machine with a desktop session, so it's what shows the dialog, same as it shells out to
    // `adb`/lists folders for everything else here.
    // Live screen thumbnail for the Device Manager cards. `exec-out screencap -p` writes the
    // PNG straight to stdout, so nothing is left behind on the device (the older
    // screencap-to-/sdcard-then-pull dance needs write permission and cleanup).
    //
    // Deliberately NOT cached: the point of the thumbnail is that it shows the phone as it is
    // right now. The page decides how often to ask; this just answers.
    const screenMatch = url.pathname.match(/^\/devices\/([^/]+)\/screen$/);
    if (req.method === "GET" && screenMatch) {
      const serial = decodeURIComponent(screenMatch[1]);
      if (!isValidSerial(serial)) {
        sendJson(res, 400, { ok: false, error: "invalid serial" });
        return;
      }
      try {
        const png = await adbBuffer(serial, ["exec-out", "screencap", "-p"], { timeoutMs: 8_000 });
        // An offline/asleep device answers with an empty or non-PNG buffer rather than failing,
        // so check the magic number instead of trusting the exit code.
        if (!png?.length || png.readUInt32BE(0) !== 0x89504e47) {
          sendJson(res, 200, { ok: false, error: "อ่านภาพหน้าจอไม่ได้ — เครื่องอาจดับหรือหลุดการเชื่อมต่อ" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": png.length,
          "Cache-Control": "no-store",
        });
        res.end(png);
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error?.message || error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/pick-folder") {
      try {
        // ShowDialog() with no owner never reliably comes to the foreground — this PowerShell
        // process has no window of its own, so Windows' foreground-lock protection can leave
        // the dialog opening behind the Chrome app window with no visible cue it opened at all
        // (confirmed live: the page just sat on "กำลังเปิดตัวเลือกโฟลเดอร์..." forever). The
        // standard fix is a hidden TopMost owner Form — ShowDialog(owner) then inherits real
        // topmost placement instead of relying on foreground-window rules.
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          "$owner = New-Object System.Windows.Forms.Form",
          "$owner.TopMost = $true",
          "$owner.ShowInTaskbar = $false",
          "$owner.StartPosition = 'CenterScreen'",
          "$owner.Size = New-Object System.Drawing.Size(0,0)",
          "$owner.Show()",
          "$owner.Activate()",
          "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
          "$dialog.Description = 'เลือกโฟลเดอร์วิดีโอ'",
          "$result = $dialog.ShowDialog($owner)",
          "$owner.Dispose()",
          "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }",
        ].join("; ");
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-NoLogo", "-STA", "-Command", script],
          { timeout: 5 * 60 * 1000 },
        );
        const selected = stdout.trim();
        sendJson(res, 200, selected ? { ok: true, path: selected } : { ok: false, error: "cancelled" });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error.message || error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/browse-folder") {
      const folderPath = url.searchParams.get("path");
      if (!folderPath) {
        sendJson(res, 400, { ok: false, error: "ต้องระบุ path" });
        return;
      }
      try {
        const { folder, files } = await listFolderMedia(folderPath, { includeImages: false });
        sendJson(res, 200, { ok: true, folder, files });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error.message || error) });
      }
      return;
    }

    // "Post assets" = the reference app's media library (images + videos, not just clips).
    // Same folder-scan shape as /browse-folder, just widened to include images since post
    // assets can be either.
    if (req.method === "GET" && url.pathname === "/post-assets") {
      const folderPath = url.searchParams.get("path");
      if (!folderPath) {
        sendJson(res, 400, { ok: false, error: "ต้องระบุ path" });
        return;
      }
      try {
        const { folder, files } = await listFolderMedia(folderPath, { includeImages: true });
        sendJson(res, 200, { ok: true, folder, files });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error.message || error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/media") {
      const filePath = url.searchParams.get("path");
      if (!filePath) {
        sendJson(res, 400, { ok: false, error: "ต้องระบุ path" });
        return;
      }
      serveLocalFile(req, res, path.resolve(filePath));
      return;
    }

    if (req.method === "GET" && url.pathname === "/post-schedules") {
      sendJson(res, 200, { ok: true, ...readSchedules() });
      return;
    }

    const scheduleMatch = url.pathname.match(/^\/post-schedules\/([^/]+)$/);
    if (req.method === "GET" && scheduleMatch) {
      const deviceId = decodeURIComponent(scheduleMatch[1]);
      sendJson(res, 200, { ok: true, schedule: getScheduleForDevice(deviceId) });
      return;
    }
    if (req.method === "DELETE" && scheduleMatch) {
      const deviceId = decodeURIComponent(scheduleMatch[1]);
      sendJson(res, 200, { ok: true, ...deleteScheduleForDevice(deviceId) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/post-schedules") {
      try {
        const body = await readJsonBody(req);
        const deviceId = String(body.deviceId || "").trim();
        if (!isValidSerial(deviceId)) {
          sendJson(res, 400, { ok: false, error: "invalid deviceId" });
          return;
        }
        const schedule = setScheduleForDevice(deviceId, body);
        sendJson(res, 200, { ok: true, schedule });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error.message || error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/post-history/used-media") {
      sendJson(res, 200, { ok: true, usedMedia: getUsedMediaMap() });
      return;
    }
    const usedMediaMatch = url.pathname.match(/^\/post-history\/used-media\/([^/]+)$/);
    if (req.method === "GET" && usedMediaMatch) {
      const deviceId = decodeURIComponent(usedMediaMatch[1]);
      sendJson(res, 200, { ok: true, ...getUsedMediaForDevice(deviceId) });
      return;
    }

    // Flattens readHistory()'s rounds (keyed by roundId -> devices -> one record) into a flat
    // list of individual post events for the History page's unified timeline. Each round can
    // hold at most one record per device (appendPostHistory overwrites same-round/same-device
    // entries), so this is exactly one row per real post attempt.
    if (req.method === "GET" && url.pathname === "/post-history") {
      const { rounds } = readHistory();
      const events = [];
      for (const [roundId, round] of Object.entries(rounds)) {
        for (const [deviceId, record] of Object.entries(round.devices || {})) {
          events.push({ id: `${roundId}:${deviceId}`, roundId, deviceId, ...record });
        }
      }
      events.sort((a, b) => String(b.postedAt || "").localeCompare(String(a.postedAt || "")));
      sendJson(res, 200, { ok: true, events });
      return;
    }

    // ---- Device registry (Device Manager) -----------------------------------------------
    // Nickname / career / gender / authorization per phone, on disk next to the other stores.
    // Served from THIS bridge rather than the Extension bridge because this is the process that
    // consumes it (Auto React, /tiktok-adb) and the one that is up whenever phones are in use -
    // a write that only reached the Extension bridge was lost every time that one was offline,
    // leaving Device Manager showing an authorized phone the Dashboard could not see.
    if (req.method === "GET" && url.pathname === "/device-registry") {
      sendJson(res, 200, { ok: true, data: listDeviceRegistry() });
      return;
    }
    if (req.method === "PUT" && url.pathname === "/device-registry") {
      const input = await readJsonBody(req).catch(() => ({}));
      try {
        const entry = saveDeviceRegistry(String(input.serial || ""), input.entry && typeof input.entry === "object" ? input.entry : {});
        sendJson(res, 200, { ok: true, data: { entry } });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message || error) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/device-registry/import") {
      const input = await readJsonBody(req).catch(() => ({}));
      sendJson(res, 200, { ok: true, data: importDeviceRegistry(input.devices && typeof input.devices === "object" ? input.devices : {}) });
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/device-registry") {
      sendJson(res, 200, { ok: true, data: { removed: removeDeviceRegistryEntry(url.searchParams.get("serial") || "") } });
      return;
    }

    // ---- Auto React (Dashboard) ---------------------------------------------------------
    // One button drives every online phone through Post -> F1 -> F2 loops. The runner lives in
    // adb-automation/auto-react-runner.mjs; these routes only translate HTTP to it and merge the
    // live device scan with the Device Manager registry so the page gets names/careers.
    if (req.method === "GET" && url.pathname === "/auto-react") {
      const devices = await autoReactDevices();
      sendJson(res, 200, { ok: true, settings: readAutoReactSettings(), run: autoReactSnapshot(), devices });
      return;
    }
    if (req.method === "POST" && url.pathname === "/auto-react/settings") {
      const body = await readJsonBody(req).catch(() => ({}));
      sendJson(res, 200, { ok: true, settings: saveAutoReactSettings(body) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/auto-react/library") {
      const appBaseUrl = String(url.searchParams.get("appBaseUrl") || "").replace(/\/$/, "");
      if (!appBaseUrl) { sendJson(res, 400, { ok: false, error: "appBaseUrl is required" }); return; }
      try {
        sendJson(res, 200, { ok: true, clips: await unpostedLibrary(appBaseUrl) });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: String(error?.message || error) });
      }
      return;
    }
    if (req.method === "POST" && (url.pathname === "/auto-react/preview" || url.pathname === "/auto-react/start")) {
      const body = await readJsonBody(req).catch(() => ({}));
      const clipsPerDevice = Math.min(50, Math.max(1, Math.trunc(Number(body.clipsPerDevice) || 0)));
      const intervalMinutes = Math.min(24 * 60, Math.max(1, Math.trunc(Number(body.intervalMinutes) || 0)));
      const appBaseUrl = String(body.appBaseUrl || "").replace(/\/$/, "");
      if (!appBaseUrl) { sendJson(res, 400, { ok: false, error: "appBaseUrl is required so the bridge can fetch Results" }); return; }
      const eligible = (await autoReactDevices()).filter((device) => device.eligible);
      try {
        if (url.pathname === "/auto-react/preview") {
          const plan = await planAutoReact({ clipsPerDevice, appBaseUrl, devices: eligible.filter((device) => device.online) });
          sendJson(res, 200, { ok: true, plan, offline: eligible.filter((device) => !device.online).map((device) => device.serial) });
          return;
        }
        const run = await startAutoReact({
          clipsPerDevice, intervalMinutes, appBaseUrl, devices: eligible, settings: readAutoReactSettings(),
          onLog: (deviceId, message) => { if (deviceId !== "*") pushDeviceLog(deviceId, message); else console.warn(`[adb-bridge] Auto React: ${message}`); },
        });
        sendJson(res, 200, { ok: true, run });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message || error) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/auto-react/stop") {
      const run = stopAutoReact();
      for (const serial of run?.order || []) pushDeviceLog(serial, "Auto React: ได้รับคำสั่งหยุด — กำลังหยุดที่ขั้นตอนปัจจุบัน");
      sendJson(res, 200, { ok: true, run });
      return;
    }
    if (req.method === "POST" && url.pathname === "/auto-react/device-media") {
      const body = await readJsonBody(req).catch(() => ({}));
      const deviceId = String(body.deviceId || "").trim();
      const clips = Array.isArray(body.clips) ? body.clips.filter((clip) => clip && typeof clip.id === "string").slice(0, 200) : [];
      if (!isValidSerial(deviceId)) { sendJson(res, 400, { ok: false, error: "invalid deviceId" }); return; }
      try {
        sendJson(res, 200, { ok: true, device: replaceDeviceMedia(deviceId, clips) });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message || error) });
      }
      return;
    }

    // Run-state endpoints — /run actually starts the ported automation engine (see
    // adb-automation/run-service.mjs); the frontend sends this device's current
    // settings/text-pools/selected-media in the body since this bridge process has no
    // access to the browser's localStorage where device-settings-store.ts keeps them.
    if (req.method === "POST" && url.pathname === "/run-all") {
      const body = await readJsonBody(req).catch(() => ({}));
      const inputDevices = Array.isArray(body.devices) ? body.devices : [];
      const capacity = appiumPortCapacity();
      if (!inputDevices.length || inputDevices.length > capacity.maxDevices) {
        sendJson(res, 400, { ok: false, error: `devices must contain between 1 and ${capacity.maxDevices} entries` });
        return;
      }
      const unique = new Map();
      for (const input of inputDevices) {
        const deviceId = String(input?.deviceId || "").trim();
        if (isValidSerial(deviceId) && !unique.has(deviceId)) unique.set(deviceId, input);
      }
      const liveDevices = new Set((await listDevices()).filter((device) => device.state === "device").map((device) => device.serial));
      const eligibleIds = [...unique.keys()].filter((deviceId) => liveDevices.has(deviceId));
      reserveAppiumPorts(eligibleIds);
      const startableIds = eligibleIds.filter((deviceId) => !isDeviceRunning(deviceId));
      const cohort = createRunCohort(startableIds);
      // Boot all Appium pool processes in the background while device runs are registered.
      // getUi2Driver() will join the same per-port promises, so this never spawns duplicates.
      void prewarmAppiumForDevices(startableIds).catch((error) => {
        console.error(`[adb-bridge] Appium batch prewarm failed: ${error?.message || error}`);
      });
      const results = [];
      for (const [deviceId, input] of unique) {
        if (!liveDevices.has(deviceId)) {
          results.push({ deviceId, status: "failed", error: "Device is not online" });
          continue;
        }
        if (isDeviceRunning(deviceId)) {
          results.push({ deviceId, status: "already-running", ...getDeviceRunState(deviceId) });
          continue;
        }
        try {
          const state = startAutomationRun(deviceId, { ...input, appBaseUrl: body.appBaseUrl, cohort });
          results.push({ ...state, status: "started" });
        } catch (error) {
          cohort.markSkipped(deviceId);
          results.push({ deviceId, status: "failed", error: String(error?.message || error) });
        }
      }
      sendJson(res, 200, {
        ok: true,
        results,
        summary: {
          requested: inputDevices.length,
          unique: unique.size,
          started: results.filter((result) => result.status === "started").length,
          alreadyRunning: results.filter((result) => result.status === "already-running").length,
          failed: results.filter((result) => result.status === "failed").length,
        },
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/run") {
      const body = await readJsonBody(req).catch(() => ({}));
      const deviceId = String(body.deviceId || "").trim();
      if (!isValidSerial(deviceId)) {
        sendJson(res, 400, { ok: false, error: "invalid deviceId" });
        return;
      }
      if (isDeviceRunning(deviceId)) {
        sendJson(res, 409, { ok: false, error: "Device is already running" });
        return;
      }
      try {
        sendJson(res, 200, { ok: true, ...startAutomationRun(deviceId, body) });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error.message || error) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/stop") {
      const body = await readJsonBody(req).catch(() => ({}));
      const deviceId = String(body.deviceId || "").trim();
      if (!isValidSerial(deviceId)) {
        sendJson(res, 400, { ok: false, error: "invalid deviceId" });
        return;
      }
      // A completed/failed run is already stopped. Do not create a stale stop token or append
      // a misleading stop line merely because the page had not polled terminal state yet.
      if (isDeviceRunning(deviceId)) {
        requestDeviceStop(deviceId);
        pushDeviceLog(deviceId, "ได้รับคำสั่งหยุด — กำลังหยุดที่ขั้นตอนปัจจุบัน");
      }
      sendJson(res, 200, { ok: true, deviceId, ...getDeviceRunState(deviceId) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/stop-all") {
      const body = await readJsonBody(req).catch(() => ({}));
      const deviceIds = Array.isArray(body.deviceIds) ? body.deviceIds.filter(isValidSerial) : [];
      for (const deviceId of deviceIds) {
        if (isDeviceRunning(deviceId)) {
          requestDeviceStop(deviceId);
          pushDeviceLog(deviceId, "ได้รับคำสั่งหยุด — กำลังหยุดที่ขั้นตอนปัจจุบัน");
        }
      }
      sendJson(res, 200, { ok: true, deviceIds });
      return;
    }
    const statusMatch = url.pathname.match(/^\/status\/([^/]+)$/);
    if (req.method === "GET" && statusMatch) {
      const deviceId = decodeURIComponent(statusMatch[1]);
      sendJson(res, 200, { ok: true, deviceId, ...getDeviceRunState(deviceId) });
      return;
    }
    const logsMatch = url.pathname.match(/^\/logs\/([^/]+)$/);
    if (req.method === "GET" && logsMatch) {
      const deviceId = decodeURIComponent(logsMatch[1]);
      sendJson(res, 200, { ok: true, deviceId, logs: deviceLogs.get(deviceId) || [] });
      return;
    }

    sendJson(res, 404, { ok: false, error: "not found" });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message || error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[adb-bridge] listening on http://${HOST}:${PORT}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  await closeAllUi2Drivers().catch(() => {});
  stopAllAppiumServers();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
