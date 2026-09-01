"use client";

import { useSyncExternalStore } from "react";
import { localBridgeFetch } from "./local-bridge";
import { normalizeFlowAccountStatus } from "./flow-account-status.mjs";

export type FlowAccountStatusSnapshot = {
  state: "checking" | "ready";
  connected: boolean;
  authenticated: boolean;
  sessionState: "authenticated" | "needs_login" | "login_required" | "expired" | "offline" | "unsupported" | "unavailable";
  accountIdentifier: string | null;
  remainingCredits: number | null;
  subscriptionCredits: number | null;
  userPaygateTier: string | null;
  sku: string | null;
  serviceTier: string | null;
  checkedAt: string | null;
  freshness: "live" | "cached" | "unavailable";
};

const INITIAL = normalizeFlowAccountStatus(null, "checking") as FlowAccountStatusSnapshot;
let snapshot = INITIAL;
let timer: ReturnType<typeof setInterval> | null = null;
let requestInFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: FlowAccountStatusSnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

async function performFlowAccountRefresh(force: boolean) {
  try {
    const response = await localBridgeFetch(`/api/flow/account-status${force ? "?refresh=1" : ""}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Flow account status unavailable");
    const payload = await response.json() as { ok?: boolean; data?: unknown };
    if (payload.ok !== true || !payload.data) throw new Error("Flow account status unavailable");
    publish(normalizeFlowAccountStatus(payload.data) as FlowAccountStatusSnapshot);
  } catch {
    publish(normalizeFlowAccountStatus({ connected: false, authenticated: false, sessionState: "offline" }) as FlowAccountStatusSnapshot);
  }
}

export function refreshFlowAccountStatus(event?: Event, forceRefresh = false) {
  const force = forceRefresh || event?.type === "focus" || event?.type === "visibilitychange" || event?.type === "blue-viral:generation-completed";
  if (requestInFlight && !force) return requestInFlight;

  // Activating the Flow tab fires focus/visibility refreshes. A forced refresh requested by
  // Connect must queue behind any poll already in flight instead of being silently discarded.
  const previous = requestInFlight;
  const task = previous
    ? previous.catch(() => {}).then(() => performFlowAccountRefresh(true))
    : performFlowAccountRefresh(force);
  requestInFlight = task;
  return task.finally(() => {
    if (requestInFlight === task) requestInFlight = null;
  });
}

export async function connectFlowProvider() {
  const response = await localBridgeFetch("/api/flow/connect", {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ interactive: true }),
  });
  const payload = await response.json().catch(() => null) as {
    ok?: boolean;
    accountStatus?: unknown;
    error?: { code?: string };
  } | null;
  if (!response.ok || payload?.ok !== true) {
    const code = typeof payload?.error?.code === "string" ? payload.error.code : "";
    if (code === "EXTENSION_NOT_CONNECTED") throw new Error("กรุณาเปิด Local Bridge และ Extension ก่อนเชื่อม Google Flow");
    if (code === "FLOW_LOGIN_REQUIRED") throw new Error("เปิด Google Flow แล้ว กรุณาเข้าสู่ระบบและกด Refresh");
    throw new Error("ไม่สามารถเปิด Google Flow ผ่าน Extension ได้ กรุณาตรวจสอบ Bridge แล้วลองใหม่");
  }
  // The connect response already contains a freshly invalidated account status. Publish it
  // immediately so returning focus to the WebView updates the Sidebar without waiting for a
  // second request (which may be queued behind the focus poll).
  if (payload.accountStatus) {
    publish(normalizeFlowAccountStatus(payload.accountStatus) as FlowAccountStatusSnapshot);
  } else {
    await refreshFlowAccountStatus(undefined, true);
  }
  return snapshot;
}

function refreshWhenVisible(event: Event) {
  if (document.visibilityState === "visible") void refreshFlowAccountStatus(event, true);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshFlowAccountStatus();
    timer = setInterval(() => void refreshFlowAccountStatus(), 30_000);
    window.addEventListener("blue-viral:generation-completed", refreshFlowAccountStatus);
    window.addEventListener("focus", refreshFlowAccountStatus);
    document.addEventListener("visibilitychange", refreshWhenVisible);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (timer) clearInterval(timer);
      timer = null;
      window.removeEventListener("blue-viral:generation-completed", refreshFlowAccountStatus);
      window.removeEventListener("focus", refreshFlowAccountStatus);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    }
  };
}

export function useFlowAccountStatus() {
  return useSyncExternalStore(subscribe, () => snapshot, () => INITIAL);
}
