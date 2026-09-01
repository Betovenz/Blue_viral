export const PROTOCOL_VERSION = 4;
export const EXTENSION_ROLE = "tiktok";
export const DEFAULT_PORT = 22222;
export const PORT_SCAN_SPAN = 100;
export const MAX_MESSAGE_BYTES = 64 * 1024;

export const MSG = Object.freeze({
  EXT_HELLO: "ext.hello",
  EXT_STATUS: "ext.status",
  EXT_RESULT: "ext.result",
  EXT_ERROR: "ext.error",
  COMMAND: "ext.command",
  EXT_PING: "ext.ping",
  EXT_PONG: "ext.pong",
});

export const ACTION = Object.freeze({
  PING: "ping",
  STATUS: "status",
  SCAN_TIKTOK_PROFILE: "scanTikTokProfile",
  PUBLISH_TIKTOK: "publishTikTok",
});

export const REQUIRED_TIKTOK_CAPABILITIES = Object.freeze(Object.values(ACTION));

const INBOUND_TYPES = new Set([MSG.COMMAND, MSG.EXT_PING, MSG.EXT_PONG]);
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function envelope(type, jobId = null, data = {}) {
  return { v: PROTOCOL_VERSION, type, jobId: jobId ?? null, data: isRecord(data) ? data : {} };
}

export function validateInboundEnvelope(value) {
  if (!isRecord(value)) return { ok: false, error: "message must be an object" };
  if (value.v !== PROTOCOL_VERSION) return { ok: false, error: "unsupported protocol version" };
  if (!INBOUND_TYPES.has(value.type)) return { ok: false, error: "message type is not allowed" };
  if (value.jobId !== null && value.jobId !== undefined
    && (typeof value.jobId !== "string" || !JOB_ID_PATTERN.test(value.jobId))) {
    return { ok: false, error: "invalid jobId" };
  }
  if (!isRecord(value.data)) return { ok: false, error: "data must be an object" };
  return { ok: true, value: envelope(value.type, value.jobId, value.data) };
}

async function storedPort() {
  try {
    const { port } = await chrome.storage.local.get("port");
    if (Number.isInteger(port) && port >= DEFAULT_PORT && port <= DEFAULT_PORT + PORT_SCAN_SPAN) return port;
  } catch {}
  return null;
}

function compatibleHealth(payload) {
  return isRecord(payload)
    && String(payload.service || "").toLowerCase() === "blue-viral"
    && Number(payload.protocolVersion ?? payload.protocol_version) === PROTOCOL_VERSION
    && String(payload.extensionVersions?.[EXTENSION_ROLE] || "") === chrome.runtime.getManifest().version;
}

async function healthInfo(port) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 900);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: "GET", cache: "no-store", credentials: "omit", signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!compatibleHealth(payload)) return null;
    const startedAt = Date.parse(String(payload.startedAt || ""));
    return { port, startedAt: Number.isFinite(startedAt) ? startedAt : 0 };
  } catch { return null; }
  finally { clearTimeout(timeout); }
}

export async function discoverPort() {
  const known = await storedPort();
  const candidates = Array.from({ length: PORT_SCAN_SPAN + 1 }, (_, index) => DEFAULT_PORT + index);
  const matches = (await Promise.all(candidates.map(healthInfo))).filter(Boolean);
  matches.sort((left, right) => right.startedAt - left.startedAt
    || Number(right.port === known) - Number(left.port === known)
    || left.port - right.port);
  const found = matches[0]?.port ?? null;
  if (found !== null) {
    try { await chrome.storage.local.set({ port: found }); } catch {}
  }
  return found;
}

export async function resolveWsUrl() {
  const port = await discoverPort();
  return port === null ? null : `ws://127.0.0.1:${port}/ws/extension`;
}
