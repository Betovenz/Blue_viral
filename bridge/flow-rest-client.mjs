// Direct Google Flow REST client for the parts that still go through labs.google / aisandbox-pa:
// session, project creation, reference upload, image generation and image polling, credits.
// A request-for-request port of Automate Tik's lib/flow-suite/server/flow-client.js (itself a
// port of BlueSPite's), which runs these calls in production today. It replaces the Python
// adapter + compiled labs_generate.pyc this Bridge used to shell out to, so nothing here is
// opaque any more and no Python runtime is needed for Flow.
//
// Video generation does NOT live here: Flow's captcha-gated video endpoints refuse every token
// since 2026-09, so video goes through the Flow page itself (Extension, batchexecute).
//
// Auth: labs.google endpoints (session, createProject, media redirect) are Cookie-authenticated
// with the cookie the Extension harvests; aisandbox-pa endpoints take the Bearer access_token
// the session call returns and need no cookie.

import crypto from "node:crypto";

export const SANDBOX_BASE = "https://aisandbox-pa.googleapis.com/v1";
const SESSION_URL = "https://labs.google/fx/api/auth/session";
const CREATE_PROJECT_URL = "https://labs.google/fx/api/trpc/project.createProject";
const MEDIA_REDIRECT_URL = "https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=";
// Flow's own public web API key for the credits endpoint, as carried by the reference engine
// (triple_bot_app.labs.CREDIT_URLS). It is a browser-side key, not a secret.
const CREDITS_URL = "https://aisandbox-pa.googleapis.com/v1/credits?key=AIzaSyBtrm0o5ab1c-Ec8ZuLcGt3oJAA5VWt3pY";
const TOOL = "PINHOLE";
// A real Chrome UA - the exact string the reference client sends. Node's default fetch UA reads
// as "node" to the server, which these endpoints have no reason to trust.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const IMAGE_POLL_INTERVAL_MS = 2_000;
const IMAGE_POLL_TIMEOUT_MS = 300_000;
const SESSION_CACHE_TTL_MS = 5 * 60_000;

const ASPECT_TO_IMAGE_RATIO = Object.freeze({
  portrait: "IMAGE_ASPECT_RATIO_PORTRAIT",
  landscape: "IMAGE_ASPECT_RATIO_LANDSCAPE",
  square: "IMAGE_ASPECT_RATIO_SQUARE",
});

function randomSeed() {
  return Math.floor(Math.random() * 1_000_000);
}

export function normalizedSeed(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : randomSeed();
}

// A missing input is proven to fail BEFORE any provider request, so the engine may retry it
// freely - the same contract the Python adapter expressed with submitState.
function required(value, label) {
  if (typeof value === "string" ? !value.trim() : !value) {
    const error = new Error(`${label} is required before submit`);
    error.safeToRetry = true;
    error.submitState = "before_http_submit";
    throw error;
  }
}

function sessionId() {
  return `;${Date.now()}`;
}

function clientContext(recaptchaToken, projectId) {
  return {
    projectId,
    tool: TOOL,
    sessionId: sessionId(),
    recaptchaContext: { token: recaptchaToken, applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB" },
  };
}

function sandboxHeaders(accessToken) {
  return {
    authorization: `Bearer ${accessToken}`,
    "content-type": "text/plain;charset=UTF-8",
    accept: "*/*",
  };
}

// Deep-search a nested tRPC/JSON response for the first value at `key` - tRPC wraps payloads as
// {result:{data:{json:{...}}}} and the sandbox responses nest similarly.
export function deepFind(value, key) {
  if (value && typeof value === "object") {
    if (!Array.isArray(value) && value[key] !== undefined && value[key] !== null && value[key] !== "") return value[key];
    for (const nested of Object.values(value)) {
      const found = deepFind(nested, key);
      if (found !== undefined && found !== null && found !== "") return found;
    }
  }
  return undefined;
}

// Fields that carry a human-readable failure reason, checked first - raiMediaFilteredReason(s)
// is Flow's own content-safety filter rejecting the request.
const FAILURE_REASON_KEYS = ["raiMediaFilteredReasons", "raiMediaFilteredReason", "failureReason", "errorMessage", "mediaGenerationStatusReason"];
const REASON_KEY_HINTS = ["reason", "filtered", "failure", "error", "rejected", "blocked"];

function reasonLikeItems(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) reasonLikeItems(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const low = key.toLowerCase();
      if (REASON_KEY_HINTS.some((hint) => low.includes(hint)) && (typeof nested === "string" || Array.isArray(nested))) out.push([key, nested]);
      reasonLikeItems(nested, out);
    }
  }
  return out;
}

export function failureReason(data) {
  const parts = [];
  const seen = new Set();
  const add = (key, value) => {
    if (seen.has(key) || value === null || value === undefined || value === "") return;
    let text;
    if (Array.isArray(value)) text = value.filter((entry) => entry !== null && entry !== "").map(String).join(", ");
    else if (value && typeof value === "object") text = String(value.message || JSON.stringify(value));
    else text = String(value);
    text = text.trim();
    if (text) { seen.add(key); parts.push(`${key}=${text}`); }
  };
  for (const key of FAILURE_REASON_KEYS) add(key, deepFind(data, key));
  for (const [key, value] of reasonLikeItems(data)) add(key, value);
  return parts.join(" · ");
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Queue runner stopped"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Queue runner stopped")); }, { once: true });
  });
}

async function tracedFetch(label, url, options = {}) {
  try {
    return await fetch(url, options);
  } catch (error) {
    const message = error?.name === "AbortError" ? "Queue runner stopped" : String(error?.message || error);
    throw new Error(`[${label}] ${url} failed: ${message}`);
  }
}

// ---- cookies -------------------------------------------------------------------------------

// The Extension hands the harvested cookies over as a JSON capture (an array of cookie objects);
// older stores already hold a plain "name=value; ..." header. Both become a header here.
function cookieHeaderFrom(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (!text.startsWith("[")) return text;
  let rows;
  try { rows = JSON.parse(text); } catch { return text; }
  if (!Array.isArray(rows)) return text;
  const pairs = rows
    .filter((row) => row && typeof row === "object" && typeof row.name === "string" && row.name && typeof row.value === "string")
    .map((row) => `${row.name}=${row.value}`);
  return pairs.join("; ");
}

// Same order the reference used: the combined labs + Google SSO cookie first, then labs-only -
// the richer cookie can be present and still be rejected.
export function cookieHeaderCandidates(account) {
  const candidates = [account?.flowCookieInject, account?.flowCookie, account?.cookie]
    .map(cookieHeaderFrom)
    .filter(Boolean);
  return [...new Set(candidates)];
}

// ---- session -------------------------------------------------------------------------------

export async function getAccessToken(cookieHeader, signal) {
  if (!cookieHeader) throw new Error("no cookie to authenticate with");
  const res = await tracedFetch("session", SESSION_URL, {
    signal,
    headers: { cookie: cookieHeader, "user-agent": UA, accept: "application/json", referer: "https://labs.google/fx/tools/flow" },
  });
  if (res.status === 401 || res.status === 403) throw new Error("labs.google session cookie rejected (signed out or expired)");
  if (res.status >= 400) throw new Error(`session HTTP ${res.status}`);
  const data = await res.json().catch(() => { throw new Error("session response was not JSON"); });
  const token = data?.access_token;
  if (!token) {
    // Cookie NAMES only - enough to tell a wrong-shape harvest from a genuinely signed-out
    // profile. Never log a value: the session token is a live credential.
    const names = String(cookieHeader).split(";").map((part) => part.split("=")[0].trim()).filter((name) => /^[A-Za-z0-9_.-]+$/.test(name));
    throw new Error(`no access_token in labs.google session (signed out?) - cookies sent: [${names.join(", ")}]`);
  }
  return token;
}

const sessionCache = new Map();

// One live session per account, reused for a few minutes. Every cookie candidate is tried in
// order; the first that yields an access token wins.
export async function openFlowSession(account, signal, { force = false } = {}) {
  const candidates = cookieHeaderCandidates(account);
  if (!candidates.length) throw new Error("Flow account has no harvested labs.google cookie - connect Flow again");
  const key = `${account?.installId || ""}:${crypto.createHash("sha256").update(candidates.join("\n")).digest("hex")}`;
  const cached = sessionCache.get(key);
  if (!force && cached && Date.now() - cached.at < SESSION_CACHE_TTL_MS) return cached.session;
  let lastError = null;
  for (const cookieHeader of candidates) {
    try {
      const accessToken = await getAccessToken(cookieHeader, signal);
      const session = { accessToken, cookieHeader };
      sessionCache.set(key, { at: Date.now(), session });
      return session;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError || new Error("labs.google session could not be opened");
}

export function forgetFlowSession(account) {
  const candidates = cookieHeaderCandidates(account);
  sessionCache.delete(`${account?.installId || ""}:${crypto.createHash("sha256").update(candidates.join("\n")).digest("hex")}`);
}

// ---- project -------------------------------------------------------------------------------

export async function createProject(cookieHeader, title, signal) {
  required(cookieHeader, "cookieHeader");
  const res = await tracedFetch("createProject", CREATE_PROJECT_URL, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json", accept: "*/*", origin: "https://labs.google",
      referer: "https://labs.google/fx/tools/flow", "user-agent": UA, cookie: cookieHeader,
    },
    body: JSON.stringify({ json: { projectTitle: title || "Blue Viral", toolName: TOOL } }),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`labs.google session rejected creating a project (HTTP ${res.status})`);
  if (res.status >= 400) throw new Error(`create project HTTP ${res.status}`);
  const data = await res.json().catch(() => { throw new Error("create project response was not JSON"); });
  const projectId = deepFind(data, "projectId");
  if (!projectId) throw new Error("create project returned no projectId");
  return String(projectId);
}

// ---- sandbox POST --------------------------------------------------------------------------

async function sandboxPost(label, url, accessToken, body, signal) {
  const res = await tracedFetch(label, url, { method: "POST", signal, headers: sandboxHeaders(accessToken), body: JSON.stringify(body) });
  const text = await res.text();
  if (res.status === 401) throw new Error("labs.google session expired (HTTP 401)");
  // 403 stays neutral: the engine resubmits only when the body itself says the reCAPTCHA
  // evaluation failed, never on a bare 403 (which can mean a revoked session or blocked room).
  if (res.status === 403) throw new Error(`HTTP 403: ${text.slice(0, 300)}`);
  if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("sandbox response was not JSON");
  }
}

// ---- upload --------------------------------------------------------------------------------

// No reCAPTCHA for this one. `imageUrl` may be a local Bridge media url or any https image.
export async function uploadReferenceImage(accessToken, projectId, imageUrl, signal) {
  required(accessToken, "accessToken");
  required(projectId, "projectId");
  required(imageUrl, "reference image url");
  const imageRes = await tracedFetch("fetchReferenceImage", imageUrl, { signal });
  if (!imageRes.ok) throw new Error(`reference image could not be loaded (HTTP ${imageRes.status}): ${imageUrl}`);
  const imageBytes = Buffer.from(await imageRes.arrayBuffer()).toString("base64");
  const data = await sandboxPost("uploadImage", `${SANDBOX_BASE}/flow/uploadImage`, accessToken, {
    clientContext: { projectId, tool: TOOL },
    imageBytes,
  }, signal);
  const name = data?.media?.name || deepFind(data, "name");
  if (!name) throw new Error("uploadImage returned no media name");
  return String(name);
}

// ---- image ---------------------------------------------------------------------------------

/**
 * Submit an image generation. Reference mediaIds are the uploaded-image ids uploadReferenceImage
 * returns (the character likeness). Flow answers with either an immediate signed url or an
 * accepted media/workflow checkpoint; the caller persists that checkpoint and polls
 * media.getMediaUrlRedirect until the image is ready.
 */
export async function generateImage({ accessToken, projectId, recaptchaToken, prompt, aspect = "portrait", model, referenceMediaIds = [], seed: requestedSeed, signal }) {
  required(accessToken, "accessToken");
  required(projectId, "projectId");
  required(recaptchaToken, "recaptchaToken");
  required(prompt, "prompt");
  required(model, "image model");
  const seed = normalizedSeed(requestedSeed);
  const imageInputs = referenceMediaIds.filter(Boolean).map((name) => ({ imageInputType: "IMAGE_INPUT_TYPE_REFERENCE", name }));
  const ctx = clientContext(recaptchaToken, projectId);
  const body = {
    clientContext: ctx,
    mediaGenerationContext: { batchId: crypto.randomUUID() },
    useNewMedia: true,
    requests: [{
      clientContext: ctx,
      imageModelName: model,
      imageAspectRatio: ASPECT_TO_IMAGE_RATIO[aspect] || ASPECT_TO_IMAGE_RATIO.portrait,
      structuredPrompt: { parts: [{ text: prompt }] },
      seed,
      imageInputs,
    }],
  };
  const data = await sandboxPost("generateImage", `${SANDBOX_BASE}/projects/${encodeURIComponent(projectId)}/flowMedia:batchGenerateImages`, accessToken, body, signal);
  const url = String(deepFind(data, "fifeUrl") || "").trim();
  const media = Array.isArray(data?.media) ? data.media[0] : data?.media;
  const mediaId = String(media?.name || media?.mediaId || deepFind(data, "mediaId") || deepFind(data, "name") || "").trim();
  const workflowId = String(deepFind(data, "workflowId") || deepFind(data, "workflowName") || "").trim();
  if (!url && !mediaId) {
    const reason = failureReason(data) || (data && typeof data === "object" ? `response shape: ${Object.keys(data).sort().join(", ") || "empty"}` : "");
    throw new Error(`Flow returned no image checkpoint${reason ? ` - ${reason}` : ""}`);
  }
  return { mediaId, pendingMediaName: mediaId, workflowId, seed, url };
}

/** Resolve one media name to its signed url. Empty means the artifact is not ready yet. */
export async function resolveMediaUrl(cookieHeader, mediaName, signal) {
  required(cookieHeader, "cookieHeader");
  required(mediaName, "mediaName");
  const endpoint = MEDIA_REDIRECT_URL + encodeURIComponent(mediaName);
  const res = await tracedFetch("resolveUrl", endpoint, {
    signal,
    redirect: "manual",
    headers: { cookie: cookieHeader, "user-agent": UA, accept: "*/*", referer: "https://labs.google/fx/tools/flow" },
  });
  const location = res.headers.get("location");
  if (location) {
    res.body?.cancel?.();
    return new URL(location, endpoint).href;
  }
  if (res.status === 401 || res.status === 403) throw new Error(`labs.google media session rejected (HTTP ${res.status})`);
  if (!res.ok) {
    res.body?.cancel?.();
    return "";
  }
  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  if (res.url && res.url !== endpoint && !contentType.includes("application/json")) {
    res.body?.cancel?.();
    return res.url;
  }
  res.body?.cancel?.();
  return "";
}

export async function pollImageResult({ cookieHeader, checkpoint, signal, intervalMs = IMAGE_POLL_INTERVAL_MS, timeoutMs = IMAGE_POLL_TIMEOUT_MS }) {
  const mediaName = String(checkpoint?.pendingMediaName || checkpoint?.mediaId || "").trim();
  required(mediaName, "image checkpoint mediaName");
  const deadline = Date.now() + Math.max(1_000, Number(timeoutMs) || IMAGE_POLL_TIMEOUT_MS);
  for (;;) {
    const url = await resolveMediaUrl(cookieHeader, mediaName, signal);
    if (url) return { ...checkpoint, mediaId: checkpoint?.mediaId || mediaName, pendingMediaName: mediaName, url };
    if (Date.now() >= deadline) {
      const error = new Error(`Flow image ${mediaName} did not become ready within ${Math.round(timeoutMs / 1000)} seconds; the accepted checkpoint is kept`);
      error.code = "FLOW_ACCEPTED_UNRESOLVED";
      error.acceptedCheckpoint = true;
      throw error;
    }
    await sleep(Math.max(250, Number(intervalMs) || IMAGE_POLL_INTERVAL_MS), signal);
  }
}

// ---- credits -------------------------------------------------------------------------------

export async function getCredits(accessToken, signal) {
  required(accessToken, "accessToken");
  const res = await tracedFetch("credits", CREDITS_URL, {
    signal,
    headers: { accept: "*/*", authorization: `Bearer ${accessToken}`, origin: "https://labs.google", referer: "https://labs.google/", "user-agent": UA },
  });
  if (res.status === 401 || res.status === 403) {
    const error = new Error("FLOW_CREDIT_SESSION_EXPIRED");
    error.code = "FLOW_CREDIT_SESSION_EXPIRED";
    throw error;
  }
  if (res.status >= 400) throw new Error(`Google Flow credit lookup failed (HTTP ${res.status})`);
  const data = await res.json().catch(() => { throw new Error("Google Flow credit response is not JSON"); });
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Google Flow credit response is not an object");
  // The public balance is the top-level `credits` field; a valid response without it is zero.
  const credits = data.credits === null || data.credits === undefined ? 0 : data.credits;
  if (typeof credits === "boolean" || !Number.isFinite(Number(credits)) || Number(credits) < 0) throw new Error("Google Flow returned invalid credits");
  const subscription = data.subscriptionCredits;
  if (subscription !== null && subscription !== undefined && (typeof subscription === "boolean" || !Number.isFinite(Number(subscription)) || Number(subscription) < 0)) {
    throw new Error("Google Flow returned invalid subscription credits");
  }
  const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return {
    credits: Math.trunc(Number(credits)),
    subscriptionCredits: subscription === null || subscription === undefined ? null : Math.trunc(Number(subscription)),
    userPaygateTier: text(data.userPaygateTier),
    sku: text(data.sku),
    serviceTier: text(data.serviceTier),
  };
}
