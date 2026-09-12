"use client";

// Per-device settings/text storage for the /tiktok-adb page — a client-side port of the
// reference app's settings_{deviceId} / captionRaw_{deviceId} / searchRaw_{deviceId} /
// commentRaw_{deviceId} localStorage keys (see docs comparison against
// C:\Users\Blue\Documents\Blue BKODE\BKode_tiktok_ADB\ui\app.js). Every device gets its own
// independent copy of F1/F2/Post settings, delay tiers, and caption/search/comment text —
// switching the current device must never bleed one device's values into another's.

export type DeviceSettings = {
  f1Enabled: boolean;
  f1AddCount: number;
  f1Repeat: number;
  f1Cooldown: number;
  f1WarmupFeed: number | "";
  f1MinWatch: number;
  f1MaxWatch: number;
  f2Enabled: boolean;
  f2WaitAfterF1: number;
  f2AddCount: number;
  f2Repeat: number;
  f2Cooldown: number;
  f2WarmupFeed: number | "";
  f2MinWatch: number;
  f2MaxWatch: number;
  postEnabled: boolean;
  randomOn: boolean;
  useDefaultHashtagPool: boolean;
  delayShort: number;
  delayMed: number;
  delayLong: number;
};

// selectedMediaOrder deliberately lives server-side only (bridge/adb-post-store.mjs, via
// the /post-schedules endpoints) — it's the same field the distribute/apply-all/clear logic
// reads and writes, so there is exactly one source of truth for "which files this device
// will post," not a local copy that could drift from what's actually saved.
export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  f1Enabled: true, f1AddCount: 30, f1Repeat: 1, f1Cooldown: 20, f1WarmupFeed: 10, f1MinWatch: 15, f1MaxWatch: 30,
  f2Enabled: true, f2WaitAfterF1: 10, f2AddCount: 30, f2Repeat: 100, f2Cooldown: 20, f2WarmupFeed: 10, f2MinWatch: 15, f2MaxWatch: 30,
  postEnabled: true, randomOn: false, useDefaultHashtagPool: true,
  delayShort: 800, delayMed: 1200, delayLong: 1500,
};

function settingsKey(serial: string) {
  return `adb-settings:${serial}`;
}

export function readDeviceSettings(serial: string | null): DeviceSettings {
  if (!serial || typeof window === "undefined") return DEFAULT_DEVICE_SETTINGS;
  try {
    const raw = window.localStorage.getItem(settingsKey(serial));
    if (!raw) return DEFAULT_DEVICE_SETTINGS;
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_DEVICE_SETTINGS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return DEFAULT_DEVICE_SETTINGS;
  }
}

export function writeDeviceSettings(serial: string | null, patch: Partial<DeviceSettings>): DeviceSettings {
  const next = { ...readDeviceSettings(serial), ...patch };
  if (serial && typeof window !== "undefined") {
    try { window.localStorage.setItem(settingsKey(serial), JSON.stringify(next)); } catch { /* storage unavailable */ }
  }
  return next;
}

export type DeviceTextKind = "caption" | "search" | "comment";

function textKey(kind: DeviceTextKind, serial: string) {
  return `adb-${kind}Raw:${serial}`;
}

export function readDeviceText(kind: DeviceTextKind, serial: string | null): string {
  if (!serial || typeof window === "undefined") return "";
  try { return window.localStorage.getItem(textKey(kind, serial)) || ""; } catch { return ""; }
}

export function writeDeviceText(kind: DeviceTextKind, serial: string | null, value: string): void {
  if (!serial || typeof window === "undefined") return;
  try { window.localStorage.setItem(textKey(kind, serial), value); } catch { /* storage unavailable */ }
}

// addPresetToAllDevices port: appends dedup'd (case-insensitive) preset lines to every
// known device's saved text, not just the current one.
export function appendPresetToAllDevices(kind: DeviceTextKind, deviceSerials: string[], presetLines: string[]): number {
  let touched = 0;
  for (const serial of deviceSerials) {
    const existingRaw = readDeviceText(kind, serial);
    const existingLines = existingRaw.split("\n").map((line) => line.trim()).filter(Boolean);
    const existingLower = new Set(existingLines.map((line) => line.toLowerCase()));
    const additions = presetLines.filter((line) => line.trim() && !existingLower.has(line.trim().toLowerCase()));
    if (!additions.length) continue;
    writeDeviceText(kind, serial, [...existingLines, ...additions].join("\n"));
    touched += 1;
  }
  return touched;
}
