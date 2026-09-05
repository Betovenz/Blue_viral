"use client";

// Per-device nickname + "show on the /tiktok-adb page" flag — managed from the Device
// Manager page, read by tiktok-adb-client.tsx to decide which live-scanned ADB devices
// actually render as chips there. Same localStorage-per-serial convention as
// device-settings-store.ts (adb-settings:${serial}), just a different key prefix.

export type DeviceRegistryEntry = {
  nickname: string;
  // Free-typed occupation for this phone. Deliberately NOT tied to Auto Play's career catalog
  // (lib/data/career-library.mjs): the operator types whatever they want, same as the nickname.
  // Empty means "not set" and the card says so rather than inventing one.
  career: string;
  authorized: boolean;
  shownOnPost: boolean;
  orderNumber: number | null;
};

const DEFAULT_ENTRY: DeviceRegistryEntry = { nickname: "", career: "", authorized: false, shownOnPost: false, orderNumber: null };

const MAX_CAREER_LENGTH = 60;

function registryKey(serial: string) {
  return `adb-device:${serial}`;
}

export function readDeviceRegistry(serial: string | null): DeviceRegistryEntry {
  if (!serial || typeof window === "undefined") return DEFAULT_ENTRY;
  try {
    const raw = window.localStorage.getItem(registryKey(serial));
    if (!raw) return DEFAULT_ENTRY;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_ENTRY;
    // Before the authorization list existed, any stored device was already managed through
    // Device Manager. Preserve that intent once, while fresh devices stay unapproved.
    const authorized = typeof parsed.authorized === "boolean" ? parsed.authorized : true;
    return {
      ...DEFAULT_ENTRY,
      ...parsed,
      // Entries written before this field existed have no career at all, and a non-string
      // would break the card's trim()/length checks - normalize both to "".
      career: typeof parsed.career === "string" ? parsed.career.slice(0, MAX_CAREER_LENGTH) : "",
      authorized,
      shownOnPost: authorized && parsed.shownOnPost !== false,
      orderNumber: Number.isInteger(parsed.orderNumber) && parsed.orderNumber > 0 ? parsed.orderNumber : null,
    };
  } catch {
    return DEFAULT_ENTRY;
  }
}

export function writeDeviceRegistry(serial: string | null, patch: Partial<DeviceRegistryEntry>): DeviceRegistryEntry {
  const next = { ...readDeviceRegistry(serial), ...patch };
  next.career = String(next.career || "").trim().slice(0, MAX_CAREER_LENGTH);
  if (!next.authorized) {
    next.shownOnPost = false;
    next.orderNumber = null;
  }
  if (serial && typeof window !== "undefined") {
    try { window.localStorage.setItem(registryKey(serial), JSON.stringify(next)); } catch { /* storage unavailable */ }
  }
  return next;
}

export function removeDeviceRegistry(serial: string | null) {
  if (!serial || typeof window === "undefined") return;
  try { window.localStorage.removeItem(registryKey(serial)); } catch { /* storage unavailable */ }
}
