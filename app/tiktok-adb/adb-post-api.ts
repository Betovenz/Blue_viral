"use client";

// Thin fetch wrappers for the /tiktok-adb page's ADB Bridge endpoints added to back
// real post-schedule persistence, used-media history, and per-device run state — ports
// of the reference app's /api/post-schedules, /api/post-history/used-media, /api/run,
// /api/stop, /api/stop-all, /api/status/:deviceId.

import { localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";

export type PostSchedule = {
  enabled: boolean;
  times: string[];
  mediaType: "auto" | "image" | "video";
  captionText: string;
  selectionMode: "manual_order" | "shuffle_per_cycle" | "sequential";
  selectedMediaOrder: string[];
  manualOrderLimit: number;
  stopWhenManualOrderDone: boolean;
  postReturnToNormalLoop: boolean;
  postReturnWaitMs: number;
  updatedAt?: string;
};

export type UsedMedia = { received: string[]; posted: string[]; used: string[]; updatedAt: string | null };

export async function fetchSchedule(deviceId: string): Promise<PostSchedule | null> {
  const res = await localAdbBridgeFetch(`/post-schedules/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; schedule?: PostSchedule | null };
  return data.ok ? data.schedule ?? null : null;
}

// Every device's saved schedule, not just the ones shown on this page. Distribution needs the
// full picture: a clip parked in some other device's queue is already spoken for, even if that
// device is not currently selected or even visible here.
export async function fetchAllSchedules(): Promise<Record<string, PostSchedule>> {
  const res = await localAdbBridgeFetch("/post-schedules");
  // The store nests them under "devices" (readSchedules returns { devices: {...} }).
  const data = await res.json() as { ok?: boolean; devices?: Record<string, PostSchedule> };
  return data.ok ? data.devices || {} : {};
}

export async function saveSchedule(deviceId: string, patch: Partial<PostSchedule>): Promise<PostSchedule | null> {
  const res = await localAdbBridgeFetch("/post-schedules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId, ...patch }),
  });
  const data = await res.json() as { ok?: boolean; schedule?: PostSchedule; error?: string };
  if (!data.ok) throw new Error(data.error || "บันทึกตารางเวลาไม่สำเร็จ");
  return data.schedule ?? null;
}

export async function fetchUsedMediaForDevice(deviceId: string): Promise<UsedMedia> {
  const res = await localAdbBridgeFetch(`/post-history/used-media/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean } & Partial<UsedMedia>;
  return {
    received: data.received || [],
    posted: data.posted || [],
    used: data.used || data.posted || [],
    updatedAt: data.updatedAt || null,
  };
}

export async function fetchUsedMediaMap(): Promise<Record<string, UsedMedia>> {
  const res = await localAdbBridgeFetch("/post-history/used-media");
  const data = await res.json() as { ok?: boolean; usedMedia?: Record<string, UsedMedia> };
  return data.ok ? data.usedMedia || {} : {};
}

export type RunDevicePayload = {
  settings: Record<string, unknown>;
  captionPoolText: string;
  searchPoolText: string;
  commentPoolText: string;
};

// appBaseUrl is required — the bridge process has no access to the browser's localStorage
// (where device-settings-store.ts keeps per-device settings), and it needs a real base URL
// to fetch /api/results itself when resolving selected media to download.
export async function runDevice(deviceId: string, payload: RunDevicePayload): Promise<{ running: boolean; startedAt: string | null }> {
  const res = await localAdbBridgeFetch("/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId, appBaseUrl: window.location.origin, ...payload }),
  });
  const data = await res.json() as { ok?: boolean; running?: boolean; startedAt?: string | null; error?: string };
  if (!data.ok) throw new Error(data.error || "เริ่มงานไม่สำเร็จ");
  return { running: Boolean(data.running), startedAt: data.startedAt ?? null };
}

export type RunAllDeviceResult = {
  deviceId: string;
  status: "started" | "already-running" | "failed";
  running?: boolean;
  startedAt?: string | null;
  error?: string;
};

export async function runAllDevices(
  devices: { deviceId: string; payload: RunDevicePayload }[],
): Promise<RunAllDeviceResult[]> {
  const res = await localAdbBridgeFetch("/run-all", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      appBaseUrl: window.location.origin,
      devices: devices.map(({ deviceId, payload }) => ({ deviceId, ...payload })),
    }),
  });
  const data = await res.json() as { ok?: boolean; results?: RunAllDeviceResult[]; error?: string };
  if (!data.ok || !Array.isArray(data.results)) throw new Error(data.error || "เริ่มงานทุกเครื่องไม่สำเร็จ");
  return data.results;
}

export async function stopDevice(deviceId: string): Promise<void> {
  const res = await localAdbBridgeFetch("/stop", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId }),
  });
  const data = await res.json() as { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(data.error || "หยุดงานไม่สำเร็จ");
}

export async function stopAllDevices(deviceIds: string[]): Promise<void> {
  const res = await localAdbBridgeFetch("/stop-all", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceIds }),
  });
  const data = await res.json() as { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(data.error || "หยุดทุกเครื่องไม่สำเร็จ");
}

export async function fetchDeviceStatus(deviceId: string): Promise<{ running: boolean; startedAt: string | null }> {
  const res = await localAdbBridgeFetch(`/status/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; running?: boolean; startedAt?: string | null };
  return { running: Boolean(data.running), startedAt: data.startedAt ?? null };
}

export async function fetchDeviceLogs(deviceId: string): Promise<{ at: string; message: string }[]> {
  const res = await localAdbBridgeFetch(`/logs/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; logs?: { at: string; message: string }[] };
  return data.ok ? data.logs || [] : [];
}
