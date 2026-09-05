const ADB_BRIDGE_PORT_START = 23_480;
const ADB_BRIDGE_PORT_END = 23_580;

let adbBaseUrlPromise: Promise<string> | null = null;

async function discoverAdbBridgeBaseUrl() {
  const currentAppPort = Number(window.location.port || (window.location.protocol === "https:" ? 443 : 80));
  const attempts = Array.from(
    { length: ADB_BRIDGE_PORT_END - ADB_BRIDGE_PORT_START + 1 },
    (_, index) => ADB_BRIDGE_PORT_START + index,
  ).map(async (port) => {
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const response = await fetch(`${baseUrl}/health`, {
        cache: "no-store",
        signal: AbortSignal.timeout(800),
      });
      if (!response.ok) return null;
      const health = await response.json() as {
        ok?: boolean;
        service?: string;
        appPort?: number;
      };
      return health.ok === true
        && health.service === "blue-viral-adb"
        && health.appPort === currentAppPort
        ? baseUrl
        : null;
    } catch {
      return null;
    }
  });
  const matches = await Promise.all(attempts);
  const baseUrl = matches.find((value): value is string => Boolean(value));
  if (!baseUrl) throw new Error("ระบบ ADB ภายในยังไม่พร้อม กรุณาปิดโปรแกรมแล้วเปิดใหม่");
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
