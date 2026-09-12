import { apiError, apiSuccess } from "@/app/api/_shared/http";
import { DataError } from "@/lib/data/errors";
import { localBridgeFetch } from "@/lib/client/local-bridge";

// Thin proxy to the Bridge's device registry. The registry has to live on disk next to the
// other Bridge stores rather than in the browser: localStorage is keyed by origin, so a port
// change or a repackaged build wiped every device's nickname/career/gender/authorization and
// the same phones came back as new ones.

function bridgeOrigin() {
  return String(process.env.BLUE_VIRAL_APP_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");
}

async function callBridge(path: string, init: RequestInit = {}) {
  const response = await localBridgeFetch(path, {
    cache: "no-store",
    ...init,
    headers: { Origin: bridgeOrigin(), ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) },
    signal: AbortSignal.timeout(5_000),
  });
  const payload = await response.json() as { ok?: boolean; data?: unknown; error?: string };
  if (!response.ok || !payload.ok) {
    throw new DataError(response.status === 403 ? 403 : 502, "BRIDGE_ERROR", payload.error || "device registry is unavailable");
  }
  return payload.data;
}

export async function GET() {
  try {
    return apiSuccess(await callBridge("/api/device-registry"));
  } catch (error) {
    return apiError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const input = await request.json() as { serial?: string; entry?: unknown };
    if (!input?.serial) throw new DataError(400, "VALIDATION_ERROR", "serial is required");
    return apiSuccess(await callBridge("/api/device-registry", { method: "PUT", body: JSON.stringify(input) }));
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request) {
  try {
    const input = await request.json() as { devices?: unknown };
    return apiSuccess(await callBridge("/api/device-registry/import", { method: "POST", body: JSON.stringify(input) }));
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const serial = new URL(request.url).searchParams.get("serial");
    if (!serial) throw new DataError(400, "VALIDATION_ERROR", "serial is required");
    return apiSuccess(await callBridge(`/api/device-registry?serial=${encodeURIComponent(serial)}`, { method: "DELETE" }));
  } catch (error) {
    return apiError(error);
  }
}
