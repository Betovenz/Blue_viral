import { localBridgeFetch } from "./local-bridge";

let adbBaseUrlPromise: Promise<string> | null = null;

async function discoverAdbBridgeBaseUrl() {
  const bridgeResponse = await localBridgeFetch("/api/health", { cache: "no-store" });
  if (!bridgeResponse.ok) throw new Error("Local Bridge ไม่ทำงาน");
  const bridgeHealth = await bridgeResponse.json() as { adbPort?: number; appPort?: number };
  const port = Number(bridgeHealth.adbPort);
  const currentAppPort = Number(window.location.port || (window.location.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || bridgeHealth.appPort !== currentAppPort) {
    throw new Error("ADB Bridge ไม่ตรงกับหน้าต่าง Blue Viral นี้");
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const response = await fetch(`${baseUrl}/health`, { cache: "no-store", signal: AbortSignal.timeout(2_000) });
  if (!response.ok) throw new Error("ADB Bridge ไม่ทำงาน");
  const health = await response.json() as { ok?: boolean; service?: string; appPort?: number };
  if (health.ok !== true || health.service !== "blue-viral-adb" || health.appPort !== currentAppPort) {
    throw new Error("ADB Bridge ไม่ตรงกับหน้าต่าง Blue Viral นี้");
  }
  return baseUrl;
}

export async function localAdbBridgeBaseUrl() {
  adbBaseUrlPromise ||= discoverAdbBridgeBaseUrl();
  return adbBaseUrlPromise;
}

export async function localAdbBridgeFetch(path: string, init?: RequestInit) {
  try {
    const baseUrl = await localAdbBridgeBaseUrl();
    return await fetch(`${baseUrl}${path}`, init);
  } catch {
    adbBaseUrlPromise = null;
    const baseUrl = await localAdbBridgeBaseUrl();
    return fetch(`${baseUrl}${path}`, init);
  }
}
