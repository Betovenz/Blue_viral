"use client";

// Fetch wrappers for the ADB Bridge's Auto React endpoints (bridge/adb-bridge.mjs, backed by
// bridge/adb-automation/auto-react-runner.mjs). appBaseUrl travels with every call that needs
// the library: the Bridge process fetches /api/results itself to resolve clips.

import { localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";

export type AutoReactSettings = {
  f1PerRound: number; f1WarmupFeed: number; f1MinWatch: number; f1MaxWatch: number;
  f2PerRound: number; f2WaitAfterF1: number; f2WarmupFeed: number; f2MinWatch: number; f2MaxWatch: number;
  staggerMinMinutes: number; staggerMaxMinutes: number; maxRetries: number;
  delayShort: number; delayMed: number; delayLong: number;
  captionPool: string; searchPool: string; commentPool: string;
};

export type AutoReactClip = { id: string; title: string; status: "pending" | "posted" | "skipped"; postedAt: string | null };
export type AutoReactFlow = { inRound: number; perRound: number; rounds: number; extraRounds: number; total: number; target: number };
export type AutoReactPhase = "queue" | "waiting" | "post" | "f1" | "f2" | "done" | "stopped" | "offline";
export type AutoReactDevice = {
  serial: string; name: string; career: string; gender: string; online: boolean;
  phase: AutoReactPhase; loop: number; loops: number; media: AutoReactClip[];
  post: { done: number; target: number }; f1: AutoReactFlow; f2: AutoReactFlow;
  retries: { post: number; f1: number; f2: number };
  startAt: string | null; nextPostAt: string | null; startedAt: string | null; finishedAt: string | null;
  lastMessage: string; lastError: string;
};
export type AutoReactSummary = {
  posted: number; postTarget: number; f1Total: number; f1Target: number; f2Total: number; f2Target: number;
  online: number; total: number; done: number;
  nextPost: { deviceId: string; at: string; name: string } | null;
};
export type AutoReactRun = {
  id: string; status: "running" | "completed" | "stopped" | "interrupted";
  startedAt: string; finishedAt: string | null; clipsPerDevice: number; intervalMinutes: number;
  order: string[]; devices: Record<string, AutoReactDevice>; summary: AutoReactSummary;
};
export type BridgeDeviceRow = {
  serial: string; udid: string; model: string | null; name: string; career: string; gender: string;
  orderNumber: number | null; online: boolean; state: "device" | "unauthorized" | "offline"; eligible: boolean;
};
export type LibraryClip = { id: string; title: string; gender: string; career: string; durationSeconds: number | null; outputUrl: string };
export type AutoReactPlan = {
  clipsPerDevice: number; libraryCount: number; assignedCount: number; unassignedCount: number; shortDevices: string[];
  devices: (BridgeDeviceRow & { clips: LibraryClip[] })[];
};

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await localAdbBridgeFetch(path, init);
  const data = await res.json() as T & { ok?: boolean; error?: string };
  if (!data.ok) throw new Error(data.error || "ADB Bridge ตอบกลับผิดพลาด");
  return data;
}
const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function fetchAutoReact() {
  return json<{ settings: AutoReactSettings; run: AutoReactRun | null; devices: BridgeDeviceRow[] }>("/auto-react");
}
export function saveAutoReactSettings(patch: Partial<AutoReactSettings>) {
  return json<{ settings: AutoReactSettings }>("/auto-react/settings", post(patch));
}
export function previewAutoReact(clipsPerDevice: number, intervalMinutes: number) {
  return json<{ plan: AutoReactPlan; offline: string[] }>("/auto-react/preview", post({ clipsPerDevice, intervalMinutes, appBaseUrl: window.location.origin }));
}
export function startAutoReact(clipsPerDevice: number, intervalMinutes: number) {
  return json<{ run: AutoReactRun }>("/auto-react/start", post({ clipsPerDevice, intervalMinutes, appBaseUrl: window.location.origin }));
}
export function stopAutoReact() {
  return json<{ run: AutoReactRun | null }>("/auto-react/stop", post({}));
}
export function fetchUnpostedLibrary() {
  return json<{ clips: LibraryClip[] }>(`/auto-react/library?appBaseUrl=${encodeURIComponent(window.location.origin)}`);
}
export function replaceDeviceMedia(deviceId: string, clips: { id: string; title: string }[]) {
  return json<{ device: AutoReactDevice }>("/auto-react/device-media", post({ deviceId, clips }));
}
