export const PROTOCOL_VERSION = 4;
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
  ENSURE_FLOW_TAB: "ensureFlowTab",
  HARVEST_LABS: "harvestLabs",
  MINT_CAPTCHA: "mintCaptcha",
  REFRESH_CAPTCHA: "refreshCaptcha",
  CONNECT_PROVIDER: "connectProvider",
  GENERATE_GROK: "generateGrok",
  SCAN_TIKTOK_PROFILE: "scanTikTokProfile",
  PUBLISH_TIKTOK: "publishTikTok",
  // Flow moved to flow.google.com's batchexecute RPC. Two ways to drive it, both shipped so
  // they can be compared on the real account:
  //   A) FLOW_ROOM_CREATE - the Extension performs the whole call inside the Flow page.
  //   B) FLOW_WEB_TOKENS  - the Extension only reads the page's at/f.sid/bl and the Bridge
  //      performs the call, which is how the old labs.google integration worked.
  FLOW_ROOM_CREATE: "flowRoomCreate",
  FLOW_WEB_TOKENS: "flowWebTokens",
  // Video generation through the same batchexecute RPC, minted and posted INSIDE the Flow page
  // (mode A). The old labs.google REST path refuses page-minted tokens now - see
  // lib/flow-batchexecute.js.
  FLOW_VIDEO_SUBMIT: "flowVideoSubmit",
  FLOW_MEDIA_POLL: "flowMediaPoll",
});

export const REQUIRED_FLOW_CAPABILITIES = Object.freeze([
  ACTION.PING,
  ACTION.STATUS,
  ACTION.ENSURE_FLOW_TAB,
  ACTION.HARVEST_LABS,
  ACTION.MINT_CAPTCHA,
  ACTION.REFRESH_CAPTCHA,
  ACTION.CONNECT_PROVIDER,
  ACTION.GENERATE_GROK,
  ACTION.SCAN_TIKTOK_PROFILE,
  ACTION.PUBLISH_TIKTOK,
  ACTION.FLOW_ROOM_CREATE,
  ACTION.FLOW_WEB_TOKENS,
  ACTION.FLOW_VIDEO_SUBMIT,
  ACTION.FLOW_MEDIA_POLL,
]);

export const PROVIDER = Object.freeze({
  GOOGLE_FLOW: "google_flow",
  GROK: "grok",
  TIKTOK: "tiktok",
});

const INBOUND_TYPES = new Set([MSG.COMMAND, MSG.EXT_PING, MSG.EXT_PONG]);
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function envelope(type, jobId = null, data = {}) {
  return {
    v: PROTOCOL_VERSION,
    type,
    jobId: jobId ?? null,
    data: isRecord(data) ? data : {},
  };
}

export function validateInboundEnvelope(value) {
  if (!isRecord(value)) return { ok: false, error: "message must be an object" };
  if (value.v !== PROTOCOL_VERSION) return { ok: false, error: "unsupported protocol version" };
  if (!INBOUND_TYPES.has(value.type)) return { ok: false, error: "message type is not allowed" };
  if (value.jobId !== null && value.jobId !== undefined) {
    if (typeof value.jobId !== "string" || !JOB_ID_PATTERN.test(value.jobId)) {
      return { ok: false, error: "invalid jobId" };
    }
  }
  if (!isRecord(value.data)) return { ok: false, error: "data must be an object" };
  return { ok: true, value: envelope(value.type, value.jobId, value.data) };
}

async function storedPort() {
  try {
    const { port } = await chrome.storage.local.get("port");
    if (Number.isInteger(port) && port >= DEFAULT_PORT && port <= DEFAULT_PORT + PORT_SCAN_SPAN) {
      return port;
    }
  } catch {
    // Storage can be unavailable during early service-worker startup.
  }
  return null;
}

function compareVersions(left, right) {
  const parse = (value) => String(value || "").trim().split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function compatibleHealth(payload) {
  if (!isRecord(payload)) return false;
  const service = String(payload.service || "").toLowerCase();
  const version = payload.protocolVersion ?? payload.protocol_version;
  const expectedExtensionVersion = String(payload.extensionVersion || "");
  if (service !== "blue-viral" || Number(version) !== PROTOCOL_VERSION) return false;

  const own = chrome.runtime.getManifest().version;
  // A Bridge that advertises a floor supports a RANGE of Extension builds, so this one only has
  // to sit inside it. Without that field the Bridge is older than this check and still expects an
  // exact match, so fall back to equality rather than optimistically connecting to it.
  const minimum = String(payload.extensionVersionMinimum || "");
  if (minimum && /^\d+(?:\.\d+)*$/.test(own) && /^\d+(?:\.\d+)*$/.test(minimum) && /^\d+(?:\.\d+)*$/.test(expectedExtensionVersion)) {
    return compareVersions(own, minimum) >= 0 && compareVersions(own, expectedExtensionVersion) <= 0;
  }
  return expectedExtensionVersion === own;
}

async function healthInfo(port) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 900);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!compatibleHealth(payload)) return null;
    const startedAt = Date.parse(String(payload.startedAt || ""));
    return {
      port,
      startedAt: Number.isFinite(startedAt) ? startedAt : 0,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function discoverPort() {
  const known = await storedPort();
  const candidates = [];
  for (let port = DEFAULT_PORT; port <= DEFAULT_PORT + PORT_SCAN_SPAN; port += 1) {
    candidates.push(port);
  }
  const matches = (await Promise.all(candidates.map(healthInfo))).filter(Boolean);
  // More than one Blue Viral instance can be running on different ports. The Extension
  // must follow the instance that was opened most recently (normally the Portable the user
  // is looking at), rather than staying pinned to a healthy but older saved Bridge port.
  matches.sort((left, right) => (
    right.startedAt - left.startedAt
    || Number(right.port === known) - Number(left.port === known)
    || left.port - right.port
  ));
  const found = matches[0]?.port ?? null;
  if (found !== null) {
    try {
      await chrome.storage.local.set({ port: found });
    } catch {
      // Discovery still succeeds if persistence fails.
    }
  }
  return found;
}

export async function resolveWsUrl() {
  const port = await discoverPort();
  return port === null ? null : `ws://127.0.0.1:${port}/ws/extension`;
}
