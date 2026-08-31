"use client";

// Thin fetch wrappers for the /tiktok-adb page's ADB Bridge endpoints added to back
// real post-schedule persistence, used-media history, and per-device run state — ports
// of the reference app's /api/post-schedules, /api/post-history/used-media, /api/run,
// /api/stop, /api/stop-all, /api/status/:deviceId.

const ADB_BRIDGE_URL = "http://127.0.0.1:23480";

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
  const res = await fetch(`${ADB_BRIDGE_URL}/post-schedules/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; schedule?: PostSchedule | null };
  return data.ok ? data.schedule ?? null : null;
}

export async function saveSchedule(deviceId: string, patch: Partial<PostSchedule>): Promise<PostSchedule | null> {
  const res = await fetch(`${ADB_BRIDGE_URL}/post-schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId, ...patch }),
  });
  const data = await res.json() as { ok?: boolean; schedule?: PostSchedule; error?: string };
  if (!data.ok) throw new Error(data.error || "บันทึกตารางเวลาไม่สำเร็จ");
  return data.schedule ?? null;
}

export async function fetchUsedMediaForDevice(deviceId: string): Promise<UsedMedia> {
  const res = await fetch(`${ADB_BRIDGE_URL}/post-history/used-media/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean } & Partial<UsedMedia>;
  return {
    received: data.received || [],
    posted: data.posted || [],
    used: data.used || data.posted || [],
    updatedAt: data.updatedAt || null,
  };
}

export async function fetchUsedMediaMap(): Promise<Record<string, UsedMedia>> {
  const res = await fetch(`${ADB_BRIDGE_URL}/post-history/used-media`);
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
  const res = await fetch(`${ADB_BRIDGE_URL}/run`, {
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
  const res = await fetch(`${ADB_BRIDGE_URL}/run-all`, {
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
  const res = await fetch(`${ADB_BRIDGE_URL}/stop`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId }),
  });
  const data = await res.json() as { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(data.error || "หยุดงานไม่สำเร็จ");
}

export async function stopAllDevices(deviceIds: string[]): Promise<void> {
  const res = await fetch(`${ADB_BRIDGE_URL}/stop-all`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceIds }),
  });
  const data = await res.json() as { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(data.error || "หยุดทุกเครื่องไม่สำเร็จ");
}

export async function fetchDeviceStatus(deviceId: string): Promise<{ running: boolean; startedAt: string | null }> {
  const res = await fetch(`${ADB_BRIDGE_URL}/status/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; running?: boolean; startedAt?: string | null };
  return { running: Boolean(data.running), startedAt: data.startedAt ?? null };
}

export async function fetchDeviceLogs(deviceId: string): Promise<{ at: string; message: string }[]> {
  const res = await fetch(`${ADB_BRIDGE_URL}/logs/${encodeURIComponent(deviceId)}`);
  const data = await res.json() as { ok?: boolean; logs?: { at: string; message: string }[] };
  return data.ok ? data.logs || [] : [];
}
