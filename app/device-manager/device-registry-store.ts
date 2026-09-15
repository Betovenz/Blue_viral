"use client";

// Per-device nickname / career / gender / authorization + "show on the /tiktok-adb page" flag,
// managed from the Device Manager page and read by tiktok-adb-client.tsx and history-client.tsx.
//
// THE RECORD OF TRUTH IS THE BRIDGE, not the browser. This used to be localStorage only, which
// is keyed by ORIGIN: a different port, localhost vs 127.0.0.1, or a repackaged build gave the
// page an empty store, and since entries are keyed by ADB serial the very same phones came back
// as brand-new unconfigured devices every time. The Bridge keeps the file next to its other
// stores (%LOCALAPPDATA%\Blue Viral\device-registry.json), so it survives all of that.
//
// Reads stay SYNCHRONOUS because they happen inside render, filters and sort comparators.
// hydrateDeviceRegistry() fills an in-memory cache once per page load; writes update that cache
// immediately and are pushed to the Bridge in the background, so the UI never waits on a request.

// Same vocabulary the rest of the app already uses for projects and characters
// ("male" | "female"), so a device's gender can be compared against a Final video's without
// translating between two sets of words. "" means the device accepts either.
import { localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";

export type DeviceGender = "" | "male" | "female";

// Talks to the ADB bridge directly. The registry used to go through the app's /api/device-registry
// proxy to the Extension bridge, so whenever that bridge was offline every save was silently
// lost and the phone existed only in this browser. The ADB bridge is the process that actually
// uses the registry and is up whenever phones are, so it owns the file now.
const registryFetch = (path: string, init?: RequestInit) => localAdbBridgeFetch(`/device-registry${path}`, init);

export type DeviceRegistryEntry = {
  nickname: string;
  gender: DeviceGender;
  // Free-typed occupation for this phone. Deliberately NOT tied to Auto Play's career catalog
  // (lib/data/career-library.mjs): the operator types whatever they want, same as the nickname.
  // Empty means "not set" and the card says so rather than inventing one.
  career: string;
  authorized: boolean;
  shownOnPost: boolean;
  orderNumber: number | null;
};

const DEFAULT_ENTRY: DeviceRegistryEntry = { nickname: "", gender: "", career: "", authorized: false, shownOnPost: false, orderNumber: null };

const MAX_CAREER_LENGTH = 60;
const LEGACY_KEY_PREFIX = "adb-device:";

const cache = new Map<string, DeviceRegistryEntry>();
let hydrated = false;
let hydrating: Promise<void> | null = null;

function normalize(parsed: Record<string, unknown> | null | undefined): DeviceRegistryEntry {
  if (!parsed || typeof parsed !== "object") return DEFAULT_ENTRY;
  const authorized = typeof parsed.authorized === "boolean" ? parsed.authorized : true;
  return {
    ...DEFAULT_ENTRY,
    ...parsed,
    nickname: typeof parsed.nickname === "string" ? parsed.nickname : "",
    // Entries written before this field existed have no career at all, and a non-string
    // would break the card's trim()/length checks - normalize both to "".
    career: typeof parsed.career === "string" ? parsed.career.slice(0, MAX_CAREER_LENGTH) : "",
    // Anything else - absent (entries written before this field), or a stray value - reads as
    // "either", which is the permissive default.
    gender: parsed.gender === "male" || parsed.gender === "female" ? parsed.gender : "",
    authorized,
    shownOnPost: authorized && parsed.shownOnPost !== false,
    // Free-form: any positive number the operator types, duplicates allowed. It is a sort
    // key for display only, NOT a position that has to run 1..N without gaps.
    orderNumber: Number.isInteger(parsed.orderNumber) && (parsed.orderNumber as number) > 0 ? parsed.orderNumber as number : null,
  };
}

// Everything the browser still holds from before the Bridge became the record of truth.
function readLegacyLocalStorage(): Record<string, DeviceRegistryEntry> {
  const out: Record<string, DeviceRegistryEntry> = {};
  if (typeof window === "undefined") return out;
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith(LEGACY_KEY_PREFIX)) continue;
      const serial = key.slice(LEGACY_KEY_PREFIX.length);
      if (!serial) continue;
      try {
        out[serial] = normalize(JSON.parse(window.localStorage.getItem(key) || "null"));
      } catch { /* a corrupt row must not stop the rest of the migration */ }
    }
  } catch { /* storage unavailable */ }
  return out;
}

/**
 * Loads the registry from the Bridge into the in-memory cache. Safe to call from every page and
 * as often as you like: the work happens once and concurrent callers share it.
 */
export async function hydrateDeviceRegistry(): Promise<void> {
  if (hydrated) return;
  if (hydrating) return hydrating;
  hydrating = (async () => {
    try {
      // Hand over anything the browser still has BEFORE reading back, so a first run after the
      // move keeps the devices that were configured while this was localStorage-only. The Bridge
      // never overwrites an entry it already has, so this can be repeated harmlessly.
      const legacy = readLegacyLocalStorage();
      if (Object.keys(legacy).length > 0) {
        await registryFetch("/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ devices: legacy }),
        }).catch(() => null);
      }
      const response = await registryFetch("", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; data?: { devices?: Record<string, unknown> } };
      const devices = payload?.data?.devices;
      if (response.ok && payload.ok && devices && typeof devices === "object") {
        cache.clear();
        for (const [serial, entry] of Object.entries(devices)) cache.set(serial, normalize(entry as Record<string, unknown>));
        hydrated = true;
      }
    } catch {
      // Bridge down: fall back to whatever the browser still holds rather than showing every
      // device as unconfigured. Not marked hydrated, so the next call tries the Bridge again.
      for (const [serial, entry] of Object.entries(readLegacyLocalStorage())) cache.set(serial, entry);
    } finally {
      hydrating = null;
    }
  })();
  return hydrating;
}

export function readDeviceRegistry(serial: string | null): DeviceRegistryEntry {
  if (!serial) return DEFAULT_ENTRY;
  return cache.get(serial) || DEFAULT_ENTRY;
}

export function writeDeviceRegistry(serial: string | null, patch: Partial<DeviceRegistryEntry>): DeviceRegistryEntry {
  const next = { ...readDeviceRegistry(serial), ...patch };
  next.career = String(next.career || "").trim().slice(0, MAX_CAREER_LENGTH);
  if (!next.authorized) {
    next.shownOnPost = false;
    next.orderNumber = null;
  }
  if (serial) {
    cache.set(serial, next);
    // Fire-and-forget: the cache is already correct, so the UI must not wait on the round trip.
    void registryFetch("", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serial, entry: next }),
    }).catch(() => null);
    // Keep the browser copy in step purely as the offline fallback above.
    try { window.localStorage.setItem(`${LEGACY_KEY_PREFIX}${serial}`, JSON.stringify(next)); } catch { /* storage unavailable */ }
  }
  return next;
}

export function removeDeviceRegistry(serial: string | null) {
  if (!serial) return;
  cache.delete(serial);
  void registryFetch(`?serial=${encodeURIComponent(serial)}`, { method: "DELETE" }).catch(() => null);
  try { window.localStorage.removeItem(`${LEGACY_KEY_PREFIX}${serial}`); } catch { /* storage unavailable */ }
}
