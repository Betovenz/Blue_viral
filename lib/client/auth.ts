"use client";

// Client-side session helper for the local login/session bridge routes (bridge/auth-store.mjs,
// wired into bridge/server.mjs — ported from BKode_tiktok_ADB's authService.js). The bridge
// issues a bearer token instead of the reference's HttpOnly cookie, since the web app and the
// bridge are different origins/ports here; the token is held the same way every other
// per-machine setting in this app already is — localStorage, not a cookie.

import { localBridgeFetch } from "./local-bridge";

const TOKEN_KEY = "blue-viral-auth-token";
const USER_KEY = "blue-viral-auth-user";

export type AuthUser = { id: string; username: string };

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): AuthUser | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) as AuthUser : null;
  } catch {
    return null;
  }
}

function persistSession(token: string, user: AuthUser) {
  window.localStorage.setItem(TOKEN_KEY, token);
  window.localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(TOKEN_KEY);
  window.localStorage.removeItem(USER_KEY);
}

export async function login(username: string, password: string): Promise<{ ok: true; user: AuthUser } | { ok: false; error: string }> {
  try {
    const res = await localBridgeFetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const payload = await res.json() as { ok?: boolean; token?: string; user?: AuthUser; error?: string };
    if (!payload.ok || !payload.token || !payload.user) return { ok: false, error: payload.error || "เข้าสู่ระบบไม่สำเร็จ" };
    persistSession(payload.token, payload.user);
    return { ok: true, user: payload.user };
  } catch {
    return { ok: false, error: "ระบบภายใน Blue Viral ยังไม่พร้อม กรุณาปิดโปรแกรมแล้วเปิดใหม่ จากนั้นลองเข้าสู่ระบบอีกครั้ง" };
  }
}

export async function logout(): Promise<void> {
  const token = getToken();
  clearSession();
  if (!token) return;
  try {
    await localBridgeFetch("/api/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  } catch { /* best-effort — the token is already cleared locally either way */ }
}

// Returns the signed-in user, or null if there's genuinely no valid session. If the bridge
// itself just isn't reachable yet (e.g. still starting up), falls back to the locally cached
// user instead of forcing a logout — matches how every other page here treats a temporarily
// offline bridge as "not ready", not "the user did something wrong".
export async function verifySession(): Promise<AuthUser | null> {
  const token = getToken();
  if (!token) return null;
  try {
    const res = await localBridgeFetch("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } });
    const payload = await res.json() as { ok?: boolean; user?: AuthUser };
    if (!payload.ok || !payload.user) {
      clearSession();
      return null;
    }
    return payload.user;
  } catch {
    return getStoredUser();
  }
}
