// Flow's batchexecute RPC contract for video generation, taken from a real session (HAR,
// 2026-09-14): the Flow web app no longer calls the labs.google REST API for generation at all.
// It mints a reCAPTCHA Enterprise token in the page and, ~250 ms later, posts it inside a
// batchexecute envelope from the same origin:
//
//   POST /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=<rpc>&source-path=/project/<id>
//        &bl=<build>&f.sid=<session>&hl=<lang>&_reqid=<n>&rt=c
//   f.req=[[["<rpc>","<inner JSON string>",null,"generic"]]]&at=<xsrf>
//
// A token handed to a non-browser client and posted to the old aisandbox-pa REST endpoint is
// now refused with "reCAPTCHA evaluation failed / PUBLIC_ERROR_UNUSUAL_ACTIVITY", which is why
// generation moved here. Everything in this file is pure so it can be unit-tested; the page
// fetch itself lives in background.js.
//
// The rpc ids and array positions below are exactly what the captured session sent/received.
export const FLOW_RPC = Object.freeze({
  VIDEO_REFERENCE: "MZZa6b",   // reference image(s) -> video (veo_3_1_r2v_*)
  VIDEO_START_IMAGE: "eb1hJf", // start image -> video (veo_3_1_i2v_*)
  MEDIA_POLL_V2: "iFxMud",     // status of a list of media ids (current Flow UI)
  MEDIA_POLL: "jwpduf",        // legacy status of a list of media ids
  MEDIA_GET: "as29s",          // one media with its CDN url once finished
  CREDITS: "nzlxg",
});

// The captured session generated 720x1280 (portrait) videos with this value in the slot right
// after the model key. No other aspect has been observed, so only portrait is exposed.
export const FLOW_ASPECT = Object.freeze({ portrait: 1 });

// Media status codes: 6 right after submit, 2 while generating, 3 when the video is ready and
// `as29s` carries its url, 4 an error (whose "Media not found." form is only index lag right after
// a submit), 7 and up failures. 1 and 5 have been seen as intermediate states elsewhere and are
// treated as still pending. Confirmed against Automate Tik's in-page client, which runs this
// same mapping in production.
export const FLOW_MEDIA_STATUS = Object.freeze({ QUEUED: 6, PROCESSING: 2, COMPLETED: 3, ERROR: 4 });
const PENDING_STATUS_CODES = new Set([1, 2, 5, 6]);

// Flow reports an exhausted quota inside the submit response instead of refusing the request.
export function hasQuotaFlag(text) {
  return /PUBLIC_ERROR_USER_QUOTA_REACHED|USER_QUOTA_REACHED/i.test(String(text || ""));
}

export const RECAPTCHA_TOKEN_PLACEHOLDER = "__BLUE_VIRAL_RECAPTCHA_TOKEN__";

const PLACEHOLDER_ID = "__BLUE_VIRAL_UUID__";

function requireText(value, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`${label} is required`);
  return text;
}

/**
 * Inner payload for a video submit. The reCAPTCHA token is left as a placeholder so the page
 * script can mint and substitute it right before posting (see substituteToken).
 *
 * Reference-to-video (MZZa6b), verbatim shape from the capture:
 *   [[[[null,null,[[[prompt]]]],[[null,mediaId]],model,aspect,null,[null,null,null,null,uuid,uuid]]],
 *    [null,22,null,null,null,projectId,null,null,null,null,[token,1]],
 *    [batchUuid,2]]
 * Start-image-to-video (eb1hJf):
 *   [[[[null,null,[[[prompt]]]],model,aspect,null,[null,mediaId,null,null,null,[crop]],[null,null,null,null,uuid,uuid]]],
 *    [null,22,null,null,null,projectId,null,null,null,null,[token,1]],
 *    [batchUuid,2]]
 */
export function buildVideoSubmitInner({ mode, prompt, projectId, mediaId, videoModel, aspect = FLOW_ASPECT.portrait, uuids = [] }) {
  const text = requireText(prompt, "prompt");
  const project = requireText(projectId, "projectId");
  const media = requireText(mediaId, "mediaId");
  const model = requireText(videoModel, "videoModel");
  const ids = [0, 1, 2].map((index) => uuids[index] || PLACEHOLDER_ID);
  const clientContext = [null, 22, null, null, null, project, null, null, null, null, [RECAPTCHA_TOKEN_PLACEHOLDER, 1]];
  const batch = [ids[2], 2];
  if (mode === "reference") {
    return [[[[null, null, [[[text]]]], [[null, media]], model, aspect, null, [null, null, null, null, ids[0], ids[1]]]], clientContext, batch];
  }
  if (mode === "startImage") {
    // Full-frame crop of the start image: the storyboard is already 9:16.
    return [[[[null, null, [[[text]]]], model, aspect, null, [null, media, null, null, null, [null, null, 1, 1]], [null, null, null, null, ids[0], ids[1]]]], clientContext, batch];
  }
  throw new Error(`unknown video submit mode: ${mode}`);
}

// Replaces the token/uuid placeholders anywhere in the (nested) inner array. Runs inside the
// page too, so it stays dependency-free.
export function substitutePlaceholders(value, { token, uuid }) {
  if (Array.isArray(value)) return value.map((entry) => substitutePlaceholders(entry, { token, uuid }));
  if (value === RECAPTCHA_TOKEN_PLACEHOLDER) return token;
  if (value === PLACEHOLDER_ID) return uuid();
  return value;
}

export function buildMediaPollInner(mediaIds) {
  const ids = (Array.isArray(mediaIds) ? mediaIds : [mediaIds]).map((id) => requireText(id, "mediaId"));
  return [null, null, ids.map((id) => [id])];
}

export function buildMediaGetInner(mediaId) {
  return [requireText(mediaId, "mediaId")];
}

// Body + query the page posts. `at` (XSRF), `sid` (f.sid) and `bl` (build) come from the page's
// WIZ_global_data, exactly as the Angular frontend reads them.
export function encodeBatchexecuteRequest({ rpcid, inner, at, sid, bl, hl = "en", sourcePath = "/" }) {
  const freq = JSON.stringify([[[rpcid, JSON.stringify(inner), null, "generic"]]]);
  const params = new URLSearchParams({
    rpcids: rpcid,
    "source-path": sourcePath,
    bl: String(bl || ""),
    hl: String(hl || "en"),
    _reqid: String(Math.floor(Math.random() * 900000) + 100000),
    rt: "c",
  });
  if (sid) params.set("f.sid", sid);
  return {
    url: `/_/AiSandboxAngularFrontend/data/batchexecute?${params}`,
    body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(String(at || ""))}&`,
  };
}

// Google's chunked envelope: `)]}'` then length-prefixed JSON arrays; the frame we want is
// ["wrb.fr","<rpcid>","<JSON-encoded payload string>",...]. Returns the decoded payload.
export function extractRpcFrame(text, rpcid) {
  const re = new RegExp(String.raw`\["wrb\.fr","${rpcid}","((?:\\.|[^"\\])*)"`, "s");
  const match = re.exec(String(text || ""));
  if (!match) return null;
  try {
    return JSON.parse(JSON.parse(`"${match[1]}"`));
  } catch {
    return null;
  }
}

// A media entry, as it appears in submit responses, jwpduf and as29s:
//   [mediaId, projectId, workflowId, "CAE", null, <details>, null, <meta>]
//   details = [[ts], prompt, null, null, null, null, <model/inputs>, null, <status>, 1, url?, [], null, bytes?]
// <status> is [code] while things are fine and [code, [null, message], [message]] when not; a
// not-yet-registered id shows up as [mediaId, null, null, null, null, [null x8, [4,[null,"Media
// not found."],["Media not found."]]]] once, ~1 s after submit, and is gone on the next poll.
export function parseMediaEntry(entry) {
  if (!Array.isArray(entry) || typeof entry[0] !== "string") return null;
  const details = Array.isArray(entry[5]) ? entry[5] : [];
  const statusSlot = Array.isArray(details[8]) ? details[8] : null;
  const statusCode = statusSlot && typeof statusSlot[0] === "number" ? statusSlot[0] : null;
  const message = statusSlot && Array.isArray(statusSlot[2]) && typeof statusSlot[2][0] === "string"
    ? statusSlot[2][0]
    : statusSlot && Array.isArray(statusSlot[1]) && typeof statusSlot[1][1] === "string" ? statusSlot[1][1] : null;
  const error = message ? { code: statusCode, message } : null;
  const url = typeof details[10] === "string" && /^https:\/\//.test(details[10]) ? details[10] : null;
  let status;
  if (statusCode === FLOW_MEDIA_STATUS.COMPLETED) status = "completed";
  else if (statusCode === null) status = "unknown";
  else if (PENDING_STATUS_CODES.has(statusCode)) status = "pending";
  else if (statusCode === FLOW_MEDIA_STATUS.ERROR && /not found/i.test(message || "")) status = "indexing";
  else status = "failed";
  return {
    mediaId: entry[0],
    projectId: typeof entry[1] === "string" ? entry[1] : "",
    workflowId: typeof entry[2] === "string" ? entry[2] : "",
    statusCode,
    status,
    url,
    error,
  };
}

// Boq reports an RPC-level error as the same frame with a null payload and the error details
// further along the tuple: ["wrb.fr","<rpcid>",null,null,null,[...error...]]. Returns those
// details as text, or null when the frame is a normal one (or absent).
export function extractRpcError(text, rpcid) {
  const re = new RegExp(String.raw`\["wrb\.fr","${rpcid}",null,(.{0,400}?)\]\]`, "s");
  const match = re.exec(String(text || ""));
  return match ? match[1].slice(0, 300) : null;
}

// Submit response: [null, credits, [[workflowId, null, null, [prompt, ts, null, null, mediaId, batchUuid, ts], projectId]], [<media entry>]]
export function parseVideoSubmitFrame(payload) {
  if (!Array.isArray(payload)) return null;
  const credits = typeof payload[1] === "number" ? payload[1] : null;
  const workflow = Array.isArray(payload[2]) && Array.isArray(payload[2][0]) ? payload[2][0] : null;
  const entry = Array.isArray(payload[3]) ? parseMediaEntry(payload[3][0]) : null;
  const mediaId = entry?.mediaId || (workflow && Array.isArray(workflow[3]) && typeof workflow[3][4] === "string" ? workflow[3][4] : "");
  const workflowId = entry?.workflowId || (workflow && typeof workflow[0] === "string" ? workflow[0] : "");
  if (!mediaId) return null;
  return { mediaId, workflowId, credits, statusCode: entry?.statusCode ?? null, status: entry?.status || "pending" };
}

// iFxMud: [[<media entry>, ...]]  |  jwpduf: [null, credits?, [<media entry>, ...]]
export function parseMediaPollFrame(payload) {
  if (!Array.isArray(payload)) return [];
  const rows = Array.isArray(payload[0]) && Array.isArray(payload[0][0])
    ? payload[0]
    : (Array.isArray(payload[2]) ? payload[2] : []);
  return rows.map(parseMediaEntry).filter(Boolean);
}

// as29s: the media entry itself.
export function parseMediaGetFrame(payload) {
  const entry = parseMediaEntry(payload);
  if (!entry) return null;
  // A completed video now carries both a JPEG thumbnail and the MP4 in as29s.
  // details[10] is the thumbnail on live responses, so parseMediaEntry's generic URL
  // would make the Bridge download a JPEG and reject it as an invalid MP4. Match the
  // video resource explicitly, as Automate Tik's working Flow client does.
  const strings = [];
  const collectStrings = (value) => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(collectStrings);
  };
  collectStrings(payload);
  const videoUrl = strings.find((value) => /^https:\/\/[^\s"]+\/video\/[^\s"]+/i.test(value)) || null;
  const thumbnailUrl = strings.find((value) => /^https:\/\/[^\s"]+\/image\/[^\s"]+/i.test(value)) || null;
  return { ...entry, url: videoUrl, thumbnailUrl };
}
