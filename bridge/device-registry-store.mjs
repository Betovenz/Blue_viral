// Per-device nickname / career / gender / authorization for the Device Manager page.
//
// This used to live only in the browser's localStorage, which is keyed by ORIGIN. Every change
// of origin threw the whole registry away - a different port, localhost vs 127.0.0.1, a rebuilt
// or repackaged app - and because the page keys entries by ADB serial, the same phones then came
// back as brand-new unconfigured devices. Keeping it next to the other Bridge stores (same
// %LOCALAPPDATA%\Blue Viral\ convention as adb-post-store.mjs) makes it survive all of that.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const baseDir = path.resolve(process.env.BLUE_VIRAL_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral"));
const registryFile = path.resolve(process.env.BLUE_VIRAL_DEVICE_REGISTRY_FILE
  || path.join(baseDir, "device-registry.json"));

const MAX_TEXT = 80;
const MAX_CAREER = 60;
const MAX_DEVICES = 500;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8" });
  fs.renameSync(temporary, file);
}

function text(value, limit = MAX_TEXT) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

// Serials come from `adb devices` and are echoed straight back into a JSON object key, so they
// are constrained rather than trusted: no path separators, no traversal, nothing exotic.
function safeSerial(value) {
  const serial = String(value || "").trim();
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(serial) ? serial : "";
}

function normalizeEntry(raw = {}) {
  const authorized = raw.authorized === true;
  const orderNumber = Number.isInteger(raw.orderNumber) && raw.orderNumber > 0 ? raw.orderNumber : null;
  return {
    nickname: text(raw.nickname),
    career: text(raw.career, MAX_CAREER),
    gender: raw.gender === "male" || raw.gender === "female" ? raw.gender : "",
    authorized,
    // An unauthorized device is never listed for posting and holds no order number, so those
    // two are derived here instead of being trusted from whatever the client sent.
    shownOnPost: authorized && raw.shownOnPost !== false,
    orderNumber: authorized ? orderNumber : null,
    updatedAt: text(raw.updatedAt, 40) || new Date().toISOString(),
  };
}

function readAll() {
  const stored = readJson(registryFile, null);
  const devices = stored && typeof stored === "object" && stored.devices && typeof stored.devices === "object"
    ? stored.devices
    : {};
  const out = {};
  for (const [serial, entry] of Object.entries(devices)) {
    const key = safeSerial(serial);
    if (key && entry && typeof entry === "object") out[key] = normalizeEntry(entry);
  }
  return out;
}

export function listDeviceRegistry() {
  return { devices: readAll() };
}

export function saveDeviceRegistry(serial, patch = {}) {
  const key = safeSerial(serial);
  if (!key) throw new Error("device serial is invalid");
  const devices = readAll();
  const next = normalizeEntry({ ...(devices[key] || {}), ...patch, updatedAt: new Date().toISOString() });
  devices[key] = next;
  writeJson(registryFile, { version: 1, devices });
  return next;
}

export function removeDeviceRegistryEntry(serial) {
  const key = safeSerial(serial);
  if (!key) throw new Error("device serial is invalid");
  const devices = readAll();
  if (!(key in devices)) return false;
  delete devices[key];
  writeJson(registryFile, { version: 1, devices });
  return true;
}

// Used once by the browser to hand over whatever localStorage still holds. Existing server-side
// entries WIN: the file is the record of truth once it has one, so a stale browser copy can never
// overwrite a device that was configured on this machine more recently.
export function importDeviceRegistry(incoming = {}) {
  const devices = readAll();
  let imported = 0;
  for (const [serial, entry] of Object.entries(incoming).slice(0, MAX_DEVICES)) {
    const key = safeSerial(serial);
    if (!key || devices[key] || !entry || typeof entry !== "object") continue;
    devices[key] = normalizeEntry(entry);
    imported += 1;
  }
  if (imported > 0) writeJson(registryFile, { version: 1, devices });
  return { imported, devices };
}

export const DEVICE_REGISTRY_FILE = registryFile;
