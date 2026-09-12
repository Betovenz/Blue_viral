import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertStoryboardVideoCompatibility, isReferenceToVideoModel, resolveVideoConfig } from "../lib/pipeline/video-models.js";
import { assertFlowImageModel, FLOW_IMAGE_MODEL } from "../lib/pipeline/flow-image-model.js";

const SITE_KEY = "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV";
const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(BRIDGE_DIR, "..");
const PACKAGED_FLOW_MEDIA_ROOT = path.join(PROJECT_ROOT, "flow-media-runtime");
const FLOW_MEDIA_ROOT = path.resolve(process.env.BLUE_VIRAL_FLOW_REFERENCE_ROOT
  || (fs.existsSync(PACKAGED_FLOW_MEDIA_ROOT) ? PACKAGED_FLOW_MEDIA_ROOT : "C:/Users/Blue/Documents/AutoGT Pro"));
const FLOW_SCRIPT = path.join(BRIDGE_DIR, "flow-direct-adapter.py");
const MEDIA_CORE_JS = path.join(FLOW_MEDIA_ROOT, "lib", "media-core", "media-core.js");
const MEDIA_CORE_WASM = path.join(FLOW_MEDIA_ROOT, "lib", "media-core", "media-core.wasm");
const FLOW_HOSTS = new Set(["flow-content.google"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function cleanError(error) {
  return String(error?.message || error || "Flow request failed")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(access[_ -]?token|recaptcha(?:[_ -]?token)?|captcha|cookie(?:Inject)?|session|authorization)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1=[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token redacted]")
    .replace(/\b[A-Za-z0-9+/]{128,}={0,2}\b/g, "[secret redacted]")
    .replace(/[?&](?:token|sig|signature|key|auth)=[^&\s]+/gi, "?[redacted]")
    .slice(0, 800);
}

function requireText(value, name) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function validateProviderUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Flow returned an invalid media URL"); }
  if (url.protocol !== "https:" || !FLOW_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Flow returned media from a host that is not allowed");
  }
  return url;
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Flow media exceeds the size limit");
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("Flow media exceeds the size limit");
    return bytes;
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new Error("Flow media exceeds the size limit"); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function mediaExtension(mediaType, contentType, bytes) {
  const type = String(contentType || "").split(";")[0].toLowerCase();
  if (mediaType === "image") {
    if (type === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return ".png";
    if (type === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ".jpg";
    if (type === "image/webp" && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
    throw new Error("Flow image response has an unsupported MIME type");
  }
  if (!["video/mp4", "application/octet-stream"].includes(type) || bytes.subarray(4, 8).toString("ascii") !== "ftyp") {
    throw new Error("Flow video response is not a valid MP4");
  }
  return ".mp4";
}

export function mp4DurationSeconds(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const findBox = (start, end, wanted) => {
    let offset = start;
    while (offset + 8 <= end) {
      let size = buffer.readUInt32BE(offset);
      const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
      let header = 8;
      if (size === 1 && offset + 16 <= end) { size = Number(buffer.readBigUInt64BE(offset + 8)); header = 16; }
      if (size === 0) size = end - offset;
      if (!Number.isFinite(size) || size < header || offset + size > end) break;
      if (type === wanted) return { offset, size, header };
      offset += size;
    }
    return null;
  };
  const moov = findBox(0, buffer.length, "moov");
  if (!moov) throw new Error("MP4 is missing movie metadata");
  const mvhd = findBox(moov.offset + moov.header, moov.offset + moov.size, "mvhd");
  if (!mvhd) throw new Error("MP4 is missing duration metadata");
  const version = buffer[mvhd.offset + mvhd.header];
  const base = mvhd.offset + mvhd.header;
  const timescaleOffset = version === 1 ? base + 20 : base + 12;
  const durationOffset = version === 1 ? base + 24 : base + 16;
  const timescale = buffer.readUInt32BE(timescaleOffset);
  const duration = version === 1 ? Number(buffer.readBigUInt64BE(durationOffset)) : buffer.readUInt32BE(durationOffset);
  if (!timescale || !Number.isFinite(duration)) throw new Error("MP4 duration metadata is invalid");
  return duration / timescale;
}

export function durationToleranceSeconds(expectedSeconds) {
  const expected = Number(expectedSeconds);
  return Number.isFinite(expected) && expected > 0 ? Math.max(0.75, expected * 0.08) : 0;
}

export function isDurationWithinTolerance(actualSeconds, expectedSeconds) {
  const actual = Number(actualSeconds);
  const expected = Number(expectedSeconds);
  return Number.isFinite(actual) && actual > 0 && Number.isFinite(expected) && expected > 0
    && Math.abs(actual - expected) <= durationToleranceSeconds(expected);
}

export function isPlayableDuration(actualSeconds) {
  const actual = Number(actualSeconds);
  return Number.isFinite(actual) && actual > 0 && actual <= 3_600;
}

function assertMediaDuration(bytes, expectedSeconds, label = "Flow video") {
  const actual = mp4DurationSeconds(bytes);
  if (!isPlayableDuration(actual)) throw new Error(`${label} has invalid or zero duration`);
  return actual;
}

export function validateVideoFile(localFile, expectedSeconds, label = "Flow video") {
  if (!localFile || !fs.existsSync(localFile)) throw new Error(`${label} file is missing`);
  const bytes = fs.readFileSync(localFile);
  mediaExtension("video", "video/mp4", bytes);
  return assertMediaDuration(bytes, Number(expectedSeconds), label);
}

async function downloadMedia(mediaUrl, mediaType, jobId, mediaDir, mediaBaseUrl, signal, expectedDurationSeconds = null) {
  let current = validateProviderUrl(mediaUrl);
  let response;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    response = await fetch(current, { redirect: "manual", credentials: "omit", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    if (!REDIRECTS.has(response.status)) break;
    if (redirects === 3) throw new Error("Flow media redirected too many times");
    current = validateProviderUrl(new URL(response.headers.get("location") || "", current).toString());
  }
  if (!response?.ok) throw new Error(`Flow media download failed (HTTP ${response?.status || 0})`);
  const bytes = await readLimited(response, mediaType === "image" ? 30 * 1024 * 1024 : 250 * 1024 * 1024);
  const extension = mediaExtension(mediaType, response.headers.get("content-type"), bytes);
  const durationSeconds = mediaType === "video"
    ? assertMediaDuration(bytes, Number(expectedDurationSeconds), "Flow video")
    : null;
  const filename = `${String(jobId).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100)}-${mediaType}-${Date.now()}${extension}`;
  // Generated scene clips are Storyboard artifacts. Only a promoted
  // single-scene output or a completed merge belongs in the Final folder.
  const category = mediaType === "video" ? "storyboard" : String(jobId).includes("-character") ? "character" : "storyboard";
  const categoryDir = path.join(mediaDir, category);
  fs.mkdirSync(categoryDir, { recursive: true });
  const localFile = path.join(categoryDir, filename);
  fs.writeFileSync(localFile, bytes);
  return {
    localFile,
    localUrl: `${mediaBaseUrl}/media/${encodeURIComponent(category)}/${encodeURIComponent(filename)}`,
    filename: `${category}/${filename}`,
    durationSeconds,
  };
}

function runPython(payload, signal) {
  if (!fs.existsSync(FLOW_SCRIPT)) return Promise.reject(new Error("External Flow media reference is unavailable"));
  const localPython311 = path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", "Python311", "python.exe");
  let packagedArgs = [];
  try {
    const parsed = JSON.parse(process.env.BLUE_VIRAL_FLOW_ADAPTER_ARGS_JSON || "[]");
    if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) packagedArgs = parsed;
  } catch {
    packagedArgs = [];
  }
  const packagedExecutable = String(process.env.BLUE_VIRAL_FLOW_ADAPTER_EXECUTABLE || "").trim();
  const candidates = [
    ...(packagedExecutable ? [{ cmd: packagedExecutable, args: packagedArgs.length ? packagedArgs : ["--flow-adapter"] }] : []),
    ...(fs.existsSync(localPython311) ? [{ cmd: localPython311, args: [FLOW_SCRIPT] }] : []),
    { cmd: "py", args: ["-3.11", FLOW_SCRIPT] },
    { cmd: "python", args: [FLOW_SCRIPT] },
  ];
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = (previous) => {
      if (index >= candidates.length) return reject(previous || new Error("Python 3.11 is unavailable"));
      const candidate = candidates[index++];
      const child = spawn(candidate.cmd, candidate.args, { cwd: FLOW_MEDIA_ROOT, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timeout = setTimeout(() => child.kill(), 360_000);
      const abort = () => child.kill();
      signal.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", (error) => {
        clearTimeout(timeout); signal.removeEventListener("abort", abort);
        if (!settled) { settled = true; attempt(error); }
      });
      child.on("close", (code) => {
        clearTimeout(timeout); signal.removeEventListener("abort", abort);
        if (settled) return;
        settled = true;
        if (signal.aborted) return reject(new Error("Queue runner stopped"));
        let parsed;
        try { parsed = JSON.parse(stdout.trim() || "{}"); } catch { return reject(new Error("Flow backend returned invalid JSON")); }
        if (code !== 0 || parsed.ok === false) {
          const error = new Error(cleanError(parsed.error || stderr || `Flow backend exited ${code}`));
          error.code = typeof parsed.code === "string" ? parsed.code : "FLOW_BACKEND_FAILED";
          error.safeToRetry = parsed.safeToRetry === true;
          error.submitState = parsed.submitState === "before_http_submit" ? parsed.submitState : "unknown";
          return reject(error);
        }
        resolve(parsed);
      });
      child.stdin.end(JSON.stringify(payload));
    };
    attempt();
  });
}

async function directAccountContext(context) {
  if (typeof context.accountProvider !== "function") throw new Error("Flow account provider is unavailable");
  const account = await context.accountProvider(context.signal);
  if (!account?.installId) throw new Error("Flow account is not bound to a Chrome profile");
  const ensured = await context.extensionCommand(
    "ensureFlowTab",
    { provider: "google_flow" },
    45_000,
    account.installId,
    { signal: context.signal, reconnectGraceMs: 45_000 },
  );
  if (!ensured?.ok) throw new Error("Extension could not open the Flow tab for the selected account");
  return account;
}

function sessionPayload(account) {
  return {
    source: "google_labs",
    cookie: account.flowCookie || account.cookie || "",
    cookieInject: account.flowCookieInject || account.flowCookie || account.cookie || "",
  };
}

function sleep(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Queue runner stopped"));
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("Queue runner stopped"));
    }, { once: true });
  });
}

// Spaces out successive "create Flow project" calls by a random 4-8s gap, regardless of how
// many runners ask for a new room at the same moment — explicit product requirement, kept
// narrower than a general runner-start stagger (removed elsewhere to match the AutoGT Pro
// reference, which starts every job immediately). The first call in a batch is never
// delayed; only calls that land while another is still within its own gap wait their turn.
const CREATE_PROJECT_MIN_GAP_MS = 4_000;
const CREATE_PROJECT_MAX_GAP_MS = 8_000;
let createProjectTail = Promise.resolve(0);

function throttleCreateProject(signal) {
  const turn = createProjectTail.then(async (lastGrantedAt) => {
    if (signal?.aborted) throw new Error("Queue runner stopped");
    const gap = lastGrantedAt === 0
      ? 0
      : CREATE_PROJECT_MIN_GAP_MS + Math.random() * (CREATE_PROJECT_MAX_GAP_MS - CREATE_PROJECT_MIN_GAP_MS);
    const wait = Math.max(0, lastGrantedAt + gap - Date.now());
    if (wait > 0) await sleep(wait, signal);
    return Date.now();
  });
  createProjectTail = turn.catch(() => Date.now());
  return turn;
}

export async function createFlowProject(context, projectTitle) {
  const account = await directAccountContext(context);
  await throttleCreateProject(context.signal);
  const title = (typeof projectTitle === "string" ? projectTitle.trim() : "").slice(0, 200) || "Blue Viral";
  const raw = await runPython({
    operation: "create_project",
    ...sessionPayload(account),
    options: { title },
  }, context.signal);
  return { projectId: requireText(raw.projectId, "Flow projectId"), accountInstallId: account.installId };
}

export async function probeFlowSession(account, signal = AbortSignal.timeout(60_000)) {
  if (!account?.installId) throw new Error("Flow account is not bound to a Chrome profile");
  const raw = await runPython({ operation: "probe_session", ...sessionPayload(account) }, signal);
  if (raw.authenticated !== true) throw new Error("Google Flow Direct API session is not authenticated");
  return { authenticated: true, accountInstallId: account.installId };
}

function safeFlowTierCode(value) {
  const text = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z0-9_]{1,100}$/.test(text) ? text : null;
}

export async function getFlowCreditStatus(account, signal = AbortSignal.timeout(60_000)) {
  if (!account?.installId) throw new Error("Flow account is not bound to a Chrome profile");
  let raw;
  try {
    raw = await runPython({ operation: "get_credits", ...sessionPayload(account) }, signal);
  } catch (error) {
    if (/FLOW_CREDIT_SESSION_EXPIRED/i.test(String(error?.message || ""))) {
      error.code = "FLOW_CREDIT_SESSION_EXPIRED";
    }
    throw error;
  }
  // A successful /v1/credits response without `credits` is an explicit zero balance.
  // subscriptionCredits is tier metadata and must not silently replace the spendable balance.
  const remainingCredits = Number(raw.credits ?? 0);
  if (!Number.isInteger(remainingCredits) || remainingCredits < 0) {
    throw new Error("Google Flow returned invalid remaining credits");
  }
  const rawSubscriptionCredits = raw.subscriptionCredits;
  const subscriptionCredits = rawSubscriptionCredits === null || rawSubscriptionCredits === undefined
    ? null
    : Number(rawSubscriptionCredits);
  if (subscriptionCredits !== null && (!Number.isInteger(subscriptionCredits) || subscriptionCredits < 0)) {
    throw new Error("Google Flow returned invalid subscription credits");
  }
  return {
    remainingCredits,
    subscriptionCredits,
    userPaygateTier: safeFlowTierCode(raw.userPaygateTier),
    sku: safeFlowTierCode(raw.sku),
    serviceTier: safeFlowTierCode(raw.serviceTier),
  };
}

export async function getFlowCredits(account, signal = AbortSignal.timeout(60_000)) {
  return (await getFlowCreditStatus(account, signal)).remainingCredits;
}

export async function uploadFlowReference(input, context) {
  const projectId = requireText(input.projectId, "projectId");
  const referenceImage = requireText(input.referenceImage, "Character reference image");
  const account = await directAccountContext(context);
  const raw = await runPython({
    operation: "upload_reference",
    ...sessionPayload(account),
    options: { projectId, referenceImage },
  }, context.signal);
  return {
    projectId: requireText(raw.projectId, "Flow projectId"),
    mediaId: requireText(raw.mediaId, "Character reference mediaId"),
    sourceImageUrl: referenceImage,
    accountInstallId: account.installId,
  };
}

// A reCAPTCHA REJECTION, as opposed to any other 403. Kept deliberately narrow: it must name
// reCAPTCHA, because the safety it unlocks (resubmitting after the HTTP call already went out)
// only holds for a request Google turned away before starting any generation. A bare 403 can also
// mean a revoked session or a blocked project, where a resubmit could double-bill.
function isRecaptchaRejection(message = "") {
  const value = String(message || "");
  return /recaptcha\s+(?:evaluation|assessment)\s+failed/i.test(value)
    || (/\b403\b/.test(value) && /recaptcha/i.test(value));
}

export async function generateFlowMedia(input, context) {
  const mediaType = input?.mediaType;
  if (!['image', 'video'].includes(mediaType)) throw new Error("mediaType must be image or video");
  const prompt = requireText(input.prompt, "prompt");
  if (input.provider && input.provider !== "google-flow") throw new Error("This runner currently supports google-flow only");
  if (mediaType === "video") {
    requireText(input.projectId, "projectId");
    requireText(input.startImageMediaId, "startImageMediaId");
  }
  const video = mediaType === "video" ? resolveVideoConfig(input) : null;
  const imageModel = mediaType === "image" ? assertFlowImageModel(input.imageModel) : null;
  if (video) assertStoryboardVideoCompatibility(video);
  if (typeof context.accountProvider !== "function") throw new Error("Flow account provider is unavailable");
  let account = await context.accountProvider(context.signal);
  let acceptedCheckpoint = input.acceptedCheckpoint?.pendingMediaName
    && (mediaType === "image" || (mediaType === "video" && isReferenceToVideoModel(video?.videoModel)))
    ? { ...input.acceptedCheckpoint }
    : null;
  let acceptedNotified = false;
  let directAttemptStarted = false;
  // Set only when a definitive provider-side failure forces a resubmit; see the
  // MEDIA_GENERATION_STATUS_FAILED branch below for why the seed has to move.
  let resubmitSeed = null;
  const invokeDirectApi = (payload) => {
    directAttemptStarted = true;
    return runPython(payload, context.signal);
  };
  const captchaAction = mediaType === "image" ? "IMAGE_GENERATION" : "VIDEO_GENERATION";
  const execute = async () => {
    if (!account?.installId) throw new Error("Flow account is not bound to a Chrome profile");
    const commandOptions = { signal: context.signal, reconnectGraceMs: 45_000 };
    // Pass the room: grecaptcha is only loaded by a Flow PROJECT page, never by the home page, so
    // the tab has to be parked on the room before anything tries to mint against it. The timeout
    // covers a reload plus the tab warm-up that parking can cost.
    const ensured = await context.extensionCommand("ensureFlowTab", { provider: "google_flow", projectId: input.projectId || "" }, 90_000, account.installId, commandOptions);
    if (!ensured?.ok) throw new Error("Extension could not open the Flow tab for the selected account");
    const basePayload = {
      source: "google_labs", mediaType, prompt,
      cookie: account.flowCookie || account.cookie || "",
      cookieInject: account.flowCookieInject || account.flowCookie || account.cookie || "",
      options: {
        projectId: input.projectId || "", startImageMediaId: input.startImageMediaId || "",
        productImage: input.referenceImage || "", aspect: "portrait",
        referenceImageIds: Array.isArray(input.referenceImageIds) ? input.referenceImageIds : [],
        seed: resubmitSeed ?? (Number.isInteger(Number(input.seed)) ? Number(input.seed) : undefined),
        imageModel: imageModel || FLOW_IMAGE_MODEL, videoModel: video?.videoModel || "veo_3_1_i2v_lite",
        videoModelName: video?.videoModel || "veo_3_1_i2v_lite",
        promptVideo: mediaType === "video" ? prompt : "",
      },
    };
    if (acceptedCheckpoint) {
      return invokeDirectApi({
        ...basePayload,
        operation: mediaType === "image" ? "poll_image" : "poll_reference_video",
        options: { ...basePayload.options, ...acceptedCheckpoint },
      });
    }
    const captcha = await context.extensionCommand("mintCaptcha", { provider: "google_flow", siteKey: SITE_KEY, captchaAction, projectId: input.projectId || "" }, 150_000, account.installId, commandOptions);
    if (!captcha?.token) throw new Error(`Extension did not mint ${captchaAction} reCAPTCHA`);
    if (mediaType === "image") {
      acceptedCheckpoint = await invokeDirectApi({
        ...basePayload,
        operation: "start_image",
        imageCaptcha: captcha.token,
      });
      if (typeof input.onAccepted === "function") {
        await input.onAccepted(acceptedCheckpoint);
        acceptedNotified = true;
      }
      if (acceptedCheckpoint.mediaUrl) return acceptedCheckpoint;
      return invokeDirectApi({
        ...basePayload,
        operation: "poll_image",
        options: { ...basePayload.options, ...acceptedCheckpoint },
      });
    }
    if (mediaType === "video" && isReferenceToVideoModel(video?.videoModel)) {
      acceptedCheckpoint = await invokeDirectApi({
        ...basePayload,
        operation: "start_reference_video",
        videoCaptcha: captcha.token,
      });
      if (typeof input.onAccepted === "function") await input.onAccepted(acceptedCheckpoint);
      return invokeDirectApi({
        ...basePayload,
        operation: "poll_reference_video",
        options: { ...basePayload.options, ...acceptedCheckpoint },
      });
    }
    return invokeDirectApi({
      ...basePayload,
      ...(mediaType === "image" ? { imageCaptcha: captcha.token } : { videoCaptcha: captcha.token }),
    });
  };
  let raw;
  try {
    raw = await execute();
  } catch (error) {
    const message = cleanError(error);
    if (error?.safeToRetry === true && error?.submitState === "before_http_submit") {
      const preSubmit = new Error(`Direct Flow pre-submit validation failed safely: ${message}`);
      preSubmit.code = "FLOW_PRE_SUBMIT_FAILED";
      preSubmit.safeToRetry = true;
      throw preSubmit;
    }
    if (acceptedCheckpoint && /MEDIA_GENERATION_STATUS_FAILED/.test(message)) {
      // Google's polling endpoint gave a definitive completed-but-failed
      // answer here (not an ambiguous network/timeout failure), so the
      // stale accepted checkpoint can never resolve differently on repoll.
      // Clear it and submit a genuinely new generation instead of blocking
      // every future retry against a permanently dead operation.
      acceptedCheckpoint = null;
      directAttemptStarted = false;
      // ...and move the SEED for video. A definitive failure means Flow evaluated this exact
      // request and refused it - resubmitting the identical prompt, start image and seed just
      // reproduces the same refusal. Flow's own audio-generation failure ("สร้างเสียงไม่สำเร็จ",
      // billed as free) is the common case, and with a fixed seed it burned all nine in-room
      // retries and then fresh rooms, every attempt failing identically.
      //
      // Images keep their seed: a storyboard's likeness comes from the referenced character
      // media, but the seed is what the runner pins for reproducibility, so it is not ours to
      // change here. A video's identity comes from its start image, so its seed is free to move.
      if (mediaType === "video") resubmitSeed = Math.floor(Math.random() * 1_000_000);
      raw = await execute();
    } else if (acceptedCheckpoint) {
      throw new Error(`Accepted Flow generation must be reconciled before resubmit: ${message}`);
    } else if (isRecaptchaRejection(message)) {
      // Google refused the request AT THE reCAPTCHA GATE. The assessment runs before any
      // generation is started, so nothing was created and no credit was spent - this is the one
      // 403 that stays safe to resubmit even though the HTTP call already went out, which is why
      // it is checked ahead of the directAttemptStarted guards below.
      //
      // Without this ordering the guard swallowed it: `directAttemptStarted` was already true, so
      // a plain captcha rejection was reported as "outcome is unconfirmed; provider resubmit is
      // blocked" and never reached the refresh-and-retry branch written for exactly this case a
      // few lines down. Measured on 10 parallel video submits: 2 came back this way and both were
      // escalated into a whole-step retry (new mint, possibly a new room) instead of a cheap
      // captcha refresh.
      //
      // directAttemptStarted is cleared so the resubmit below is judged on its own outcome rather
      // than inheriting this attempt's.
      directAttemptStarted = false;
      await context.extensionCommand("refreshCaptcha", { provider: "google_flow", projectId: input.projectId || "" }, 150_000, account.installId, { signal: context.signal, reconnectGraceMs: 45_000 });
      raw = await execute();
    } else if (directAttemptStarted && mediaType === "image" && input.allowUncheckpointedImageResubmit === true) {
      const retryable = new Error(`Flow storyboard attempt returned no accepted media: ${message}`);
      retryable.code = "FLOW_STORYBOARD_NO_RESULT";
      retryable.storyboardResubmitAllowed = true;
      throw retryable;
    } else if (directAttemptStarted) {
      throw new Error(`Direct Flow attempt outcome is unconfirmed; provider resubmit is blocked: ${message}`);
    } else if (/captcha|recaptcha|permission_denied|unusual activity|\b403\b/i.test(message)) {
      await context.extensionCommand("refreshCaptcha", { provider: "google_flow", projectId: input.projectId || "" }, 150_000, account.installId, { signal: context.signal, reconnectGraceMs: 45_000 });
      raw = await execute();
    } else if (/unauthori[sz]ed|login|session|access token|\b401\b/i.test(message) && typeof context.refreshAccount === "function") {
      account = await context.refreshAccount(account.installId);
      raw = await execute();
    } else if (/\b429\b|rate limit|resource_exhausted/i.test(message)) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      raw = await execute();
    } else {
      throw error;
    }
  }
  const mediaUrl = requireText(raw.mediaUrl, "Flow media URL");
  const mediaId = requireText(raw.mediaId, "Flow mediaId");
  if (mediaType === "image") requireText(raw.projectId, "Flow projectId");
  if (mediaType === "video") requireText(raw.workflowId, "Flow workflowId");
  if (mediaType === "image" && !acceptedNotified && typeof input.onAccepted === "function") {
    await input.onAccepted({ mediaId, projectId: String(raw.projectId || input.projectId || ""), referenceImageIds: raw.referenceImageIds || [], seed: Number.isInteger(Number(raw.seed ?? input.seed)) ? Number(raw.seed ?? input.seed) : undefined });
  }
  let saved;
  let downloadError;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      saved = await downloadMedia(mediaUrl, mediaType, input.jobId || "flow", context.mediaDir, context.mediaBaseUrl, context.signal, video?.durationSeconds || null);
      break;
    } catch (error) {
      downloadError = error;
      if (attempt === 3 || context.signal.aborted) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }
  // Abra only: by this point Flow has already returned mediaUrl/mediaId, meaning the
  // generation succeeded and a Flow credit was already spent — regenerating (the normal
  // "provider resubmit is blocked" -> new-room fallback below) would spend a SECOND credit
  // for a video that already exists. So for Abra specifically, keep trying to fetch the
  // artifact Flow already produced for a while longer instead of giving up after the 4
  // attempts every other model/mediaType uses. video is null for image calls, so this is a
  // no-op for images and for every non-Abra video model.
  if (!saved && mediaType === "video" && isReferenceToVideoModel(video?.videoModel)) {
    for (let attempt = 0; attempt < 10 && !context.signal.aborted; attempt += 1) {
      try {
        saved = await downloadMedia(mediaUrl, mediaType, input.jobId || "flow", context.mediaDir, context.mediaBaseUrl, context.signal, video?.durationSeconds || null);
        break;
      } catch (error) {
        downloadError = error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(2_000 * (attempt + 1), 15_000)));
      }
    }
    if (!saved) {
      const exhausted = new Error(`Abra video artifact could not be downloaded even though Flow already billed this generation, after 10 extra attempts: ${cleanError(downloadError)}`);
      exhausted.code = "ABRA_ARTIFACT_UNRECOVERABLE";
      exhausted.creditAlreadySpent = true;
      throw exhausted;
    }
  }
  if (!saved) throw new Error(`Accepted Flow artifact download failed after local retries; provider resubmit is blocked: ${cleanError(downloadError)}`);
  return {
    mediaType, mediaId, projectId: String(raw.projectId || input.projectId || ""), workflowId: String(raw.workflowId || ""),
    accountInstallId: account.installId,
    width: raw.width || null, height: raw.height || null, localUrl: saved.localUrl, localFile: saved.localFile,
    referenceImageIds: Array.isArray(raw.referenceImageIds) ? raw.referenceImageIds.map(String).filter(Boolean) : [],
    videoGenerationMode: String(raw.videoGenerationMode || ""),
    videoModel: video?.videoModel || null,
    durationSeconds: saved.durationSeconds || video?.durationSeconds || null,
    seed: Number.isInteger(Number(raw.seed ?? input.seed)) ? Number(raw.seed ?? input.seed) : null,
  };
}

let mediaCorePromise;
async function loadMediaCore() {
  if (!mediaCorePromise) {
    mediaCorePromise = import(pathToFileURL(MEDIA_CORE_JS).href).then(async (mod) => {
      const payload = Buffer.from(JSON.stringify({ wasmURL: MEDIA_CORE_WASM, workerURL: "" })).toString("base64");
      return mod.default({ mainScriptUrlOrBlob: `${MEDIA_CORE_JS}#${payload}` });
    });
  }
  return mediaCorePromise;
}

function probeCoreStreams(core, name) {
  const messages = [];
  core.setLogger?.(({ message }) => messages.push(String(message || "")));
  core.setTimeout?.(60_000);
  core.exec("-i", name, "-f", "null", "-");
  core.reset();
  core.setLogger?.(() => {});
  const detail = messages.join("\n");
  const video = detail.match(/Stream #[^\r\n]*Video:\s*([^,\s]+)/i);
  const audio = detail.match(/Stream #[^\r\n]*Audio:\s*([^,\s]+)/i);
  return {
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    videoCodec: String(video?.[1] || "").toLowerCase(),
    audioCodec: String(audio?.[1] || "").toLowerCase(),
  };
}

const MAX_MERGE_ATTEMPTS = 10;

export async function mergeSceneVideos(clips, jobId, mediaDir, mediaBaseUrl, options = {}) {
  if (!Array.isArray(clips) || clips.length < 2 || clips.some((clip) => !clip?.localFile || !fs.existsSync(clip.localFile))) {
    throw new Error("All generated scene clips are required before merge");
  }
  const config = options.videoModel === "grok_imagine_10s"
    ? { videoModel: "grok_imagine_10s", durationSeconds: 10 }
    : resolveVideoConfig({ videoModel: options.videoModel, durationSeconds: options.sceneDurationSeconds });
  if (!fs.existsSync(MEDIA_CORE_JS) || !fs.existsSync(MEDIA_CORE_WASM)) throw new Error("External media-core reference is unavailable");
  for (let attempt = 1; attempt <= MAX_MERGE_ATTEMPTS; attempt += 1) {
    try {
      return await attemptMergeSceneVideos(clips, jobId, mediaDir, mediaBaseUrl, config);
    } catch (error) {
      // A WebAssembly trap (e.g. "memory access out of bounds") leaves the
      // ffmpeg module's linear memory undefined; reusing the cached instance
      // on the next merge would keep failing or produce silently-corrupt
      // output, so force a fresh module load before the next attempt.
      mediaCorePromise = null;
      if (attempt === MAX_MERGE_ATTEMPTS) throw error;
      console.warn(`[flow-engine] merge attempt ${attempt}/${MAX_MERGE_ATTEMPTS} failed for job ${jobId}, retrying with a fresh media-core instance: ${cleanError(error)}`);
    }
  }
}

async function attemptMergeSceneVideos(clips, jobId, mediaDir, mediaBaseUrl, config) {
  const core = await loadMediaCore();
  const workDir = `/blueviral-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  core.FS.mkdir(workDir);
  const inputs = [];
  const streamInfo = [];
  const inputDurations = [];
  try {
    clips.forEach((clip, index) => {
      const name = `${workDir}/scene-${index + 1}.mp4`;
      const bytes = fs.readFileSync(clip.localFile);
      mediaExtension("video", "video/mp4", bytes);
      inputDurations.push(assertMediaDuration(bytes, config.durationSeconds, `Scene ${index + 1}`));
      core.FS.writeFile(name, new Uint8Array(bytes));
      inputs.push(name);
    });
    inputs.forEach((name, index) => {
      const streams = probeCoreStreams(core, name);
      if (!streams.hasVideo) throw new Error(`Scene ${index + 1} does not contain a video stream`);
      streamInfo.push(streams);
    });
    const args = inputs.flatMap((name) => ["-i", name]);
    const filters = inputs.flatMap((_, index) => {
      const duration = inputDurations[index];
      return [
        `[${index}:v:0]trim=start=0:duration=${duration},setpts=PTS-STARTPTS,scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p[v${index}]`,
        streamInfo[index].hasAudio
          ? `[${index}:a:0]atrim=start=0:duration=${duration},asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${index}]`
          : `anullsrc=channel_layout=stereo:sample_rate=44100,atrim=duration=${duration},asetpts=PTS-STARTPTS[a${index}]`,
      ];
    });
    const joins = inputs.map((_, index) => `[v${index}][a${index}]`).join("");
    const output = `${workDir}/final.mp4`;
    const mergeMessages = [];
    core.setLogger?.(({ message }) => mergeMessages.push(String(message || "")));
    core.setTimeout?.(240_000);
    core.exec(...args, "-filter_complex", `${filters.join(";")};${joins}concat=n=${inputs.length}:v=1:a=1[outv][outa]`, "-map", "[outv]", "-map", "[outa]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-movflags", "+faststart", output);
    const code = core.ret; core.reset();
    core.setLogger?.(() => {});
    if (code !== 0) {
      const detail = mergeMessages.filter(Boolean).slice(-8).join(" | ").replace(/[^\x20-\x7E]/g, " ").slice(0, 1000);
      throw new Error(`ffmpeg merge failed with code ${code}${detail ? `: ${detail}` : ""}`);
    }
    const filename = `${String(jobId).replace(/[^A-Za-z0-9_-]/g, "-")}-final-${Date.now()}.mp4`;
    const categoryDir = path.join(mediaDir, "final");
    fs.mkdirSync(categoryDir, { recursive: true });
    const localFile = path.join(categoryDir, filename);
    const outputStreams = probeCoreStreams(core, output);
    if (outputStreams.videoCodec !== "h264" || outputStreams.audioCodec !== "aac") {
      throw new Error("Merged video is not normalized to H.264/AAC");
    }
    const outputBytes = Buffer.from(core.FS.readFile(output));
    mediaExtension("video", "video/mp4", outputBytes);
    const expectedDurationSeconds = inputDurations.reduce((sum, duration) => sum + duration, 0);
    const durationSeconds = assertMediaDuration(outputBytes, expectedDurationSeconds, "Merged video");
    fs.writeFileSync(localFile, outputBytes);
    return {
      localFile,
      localUrl: `${mediaBaseUrl}/media/final/${encodeURIComponent(filename)}`,
      filename: `final/${filename}`,
      videoModel: config.videoModel,
      durationSeconds,
      expectedDurationSeconds,
      sceneOrder: clips.map((clip, index) => Number(clip.sceneNumber || index + 1)),
      synthesizedSilentAudio: streamInfo.some((streams) => !streams.hasAudio),
      videoCodec: outputStreams.videoCodec,
      audioCodec: outputStreams.audioCodec,
    };
  } finally {
    for (const name of [...inputs, `${workDir}/final.mp4`]) { try { core.FS.unlink(name); } catch {} }
    try { core.FS.rmdir(workDir); } catch {}
  }
}

export { cleanError };
