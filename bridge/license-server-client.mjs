// The real License Server, so login works on ANY way the Bridge gets started - not only when
// it inherits FLOWBLUE_LICENSE_SERVER_URL from scripts/start-app.ps1. The old default was
// 127.0.0.1:3100, which is only correct on the server host itself, so any restart outside that
// launcher silently pointed login at a machine that isn't running one and the login screen
// said "เชื่อมต่อระบบหลังบ้านไม่ได้ (http://127.0.0.1:3100)".
// Set FLOWBLUE_LICENSE_SERVER_URL to override (self-hosting, or running on the server itself).
const DEFAULT_LICENSE_SERVER_URL = "http://103.91.190.195:3100";
const REQUEST_TIMEOUT_MS = Number(process.env.FLOWBLUE_LICENSE_TIMEOUT_MS || 8000);

function baseUrl() {
  return String(
    process.env.FLOWBLUE_LICENSE_SERVER_URL
      || process.env.FLOWBLUE_ADMIN_API_URL
      || DEFAULT_LICENSE_SERVER_URL,
  ).trim().replace(/\/+$/, "");
}

export function isEnabled() {
  return String(process.env.FLOWBLUE_AUTH_MODE || "remote").trim().toLowerCase() !== "local";
}

function errorMessage(data, fallback) {
  return String(data?.error || data?.message || fallback || "เชื่อมต่อระบบหลังบ้านไม่ได้");
}

function absoluteAssetUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^https?:\/\//i.test(text) || text.startsWith("data:")) return text;
  return text.startsWith("/") ? `${baseUrl()}${text}` : text;
}

function normalizeAnnouncement(item) {
  return {
    ...item,
    imageUrl: absoluteAssetUrl(item?.imageUrl),
  };
}

async function requestJson(pathname, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const headers = {
    Accept: "application/json",
    ...(options.headers || {}),
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  try {
    const response = await fetch(`${baseUrl()}${pathname}`, {
      method: options.method || "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      return { ok: false, status: response.status || 500, error: errorMessage(data, "เชื่อมต่อระบบหลังบ้านไม่สำเร็จ"), data };
    }
    return { ok: true, status: response.status, data };
  } catch (error) {
    return {
      ok: false,
      status: error?.name === "AbortError" ? 504 : 503,
      error: error?.name === "AbortError"
        ? "ระบบหลังบ้านตอบช้าเกินไป"
        : `เชื่อมต่อระบบหลังบ้านไม่ได้ กรุณาเปิดหลังบ้านก่อน (${baseUrl()})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function login(username, password) {
  const result = await requestJson("/api/client/login", {
    method: "POST",
    body: { username, password },
  });
  if (!result.ok) return result;
  return {
    ok: true,
    token: result.data.token || "",
    maxAgeSeconds: Number(result.data.maxAgeSeconds || 12 * 60 * 60),
    user: result.data.user || null,
    package: result.data.package || null,
  };
}

export async function logout(token) {
  if (!token) return { ok: true };
  return requestJson("/api/client/logout", { method: "POST", token });
}

export async function me(token) {
  if (!token) return { ok: false, status: 401, error: "กรุณาเข้าสู่ระบบก่อน" };
  const result = await requestJson("/api/client/me", { token });
  if (!result.ok) return result;
  return { ok: true, user: result.data.user || null, package: result.data.package || null };
}

export async function registerDevice(token, deviceId, deviceName = "") {
  if (!token) return { ok: false, status: 401, error: "กรุณาเข้าสู่ระบบก่อน" };
  const result = await requestJson("/api/client/device/register", {
    method: "POST",
    token,
    body: { deviceId, deviceName },
  });
  return result.ok ? result.data : result;
}

export async function announcements(token = "") {
  const result = await requestJson("/api/client/announcements", token ? { token } : {});
  if (!result.ok) return result;
  return {
    ok: true,
    announcements: Array.isArray(result.data.announcements)
      ? result.data.announcements.map(normalizeAnnouncement)
      : [],
  };
}
