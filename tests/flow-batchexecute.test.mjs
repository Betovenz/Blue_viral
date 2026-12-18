import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  FLOW_ASPECT, FLOW_RPC, RECAPTCHA_TOKEN_PLACEHOLDER,
  buildMediaGetInner, buildMediaPollInner, buildVideoSubmitInner, encodeBatchexecuteRequest, extractRpcError, extractRpcFrame,
  hasQuotaFlag, parseMediaGetFrame, parseMediaPollFrame, parseVideoSubmitFrame, substitutePlaceholders,
} from "../Main Extension/src/lib/flow-batchexecute.js";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

// Frames below are the real ones from a Flow session captured on 2026-09-14 (Floe.har), with the
// reCAPTCHA token and the signed CDN url redacted. Ids are the capture's own.
const PROJECT = "e4b39112-a8e6-4d57-9d17-1ed4e1d00cd3";
const REF_IMAGE = "7a979ee1-5251-473d-9d7b-99cd057139a0";
const MEDIA = "7feb117e-cc2f-4157-848d-d2a79ea3eff3";
const WORKFLOW = "97dde0cb-0fb5-4dc5-ac5b-b1b76d6a8fc8";
const details = (status, extra = []) => [[1789414450, 188192000], "การ์ตูน3dวิ่งในบ้าน", null, null, null, null,
  [null, [["veo_3_1_r2v_lite_low_priority", 3, [5], null, 1, 1], [[null, 4, REF_IMAGE]]], [[null, null, [[["การ์ตูน3dวิ่งในบ้าน"]]]]], null, 1], null, status, 1, ...extra];
const meta = [[null, 291591, null, null, null, null, null, "3D cartoon running in the house", null, null, null, null, "veo_3_1_r2v_lite_low_priority", "", null, false, 1], [null, null, [8]], [MEDIA]];
const submitPayload = [null, 53, [[WORKFLOW, null, null, ["การ์ตูน3dวิ่งในบ้าน", [1789414450, 188192000], null, null, MEDIA, "622CEF6B-EB7A-4D79-A4A1-14DFE8616507", [1789414454, 214832000]], PROJECT]],
  [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([6]), null, meta]]];
const pollPending = [null, null, [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([2]), null, meta]]];
const pollDone = [null, 53, [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([3], [null, null, null, 2016974]), null, meta]]];
const pollNotFound = [null, null, [["77a84645-bcb0-4079-ad87-99febcecf684", null, null, null, null, [null, null, null, null, null, null, null, null, [4, [null, "Media not found."], ["Media not found."]]]]]];
const getDone = [MEDIA, PROJECT, WORKFLOW, "CAE", null, details([3], ["https://flow-content.google/video/redacted?Expires=1", [], null, 1758499]), null, meta];
const getDoneWithThumbnailFirst = [MEDIA, PROJECT, WORKFLOW, "CAE", null, details([3], [
  "https://flow-content.google/image/thumbnail?Expires=1", [], null, 1758499,
  [null, "https://flow-content.google/video/actual?Expires=1"],
]), null, meta];
const envelope = (rpcid, payload) => `)]}'\n\n123\n${JSON.stringify([["wrb.fr", rpcid, JSON.stringify(payload), null, null, null, "generic"], ["di", 324]])}\n25\n[["e",4,null,null,159]]`;

test("video submit payload follows the captured MZZa6b / eb1hJf envelope with the token placeholder in the client context", () => {
  const reference = buildVideoSubmitInner({ mode: "reference", prompt: "p", projectId: PROJECT, mediaId: REF_IMAGE, videoModel: "veo_3_1_r2v_lite_low_priority", uuids: ["A", "B", "C"] });
  assert.deepEqual(reference, [
    [[[null, null, [[["p"]]]], [[null, REF_IMAGE]], "veo_3_1_r2v_lite_low_priority", FLOW_ASPECT.portrait, null, [null, null, null, null, "A", "B"]]],
    [null, 22, null, null, null, PROJECT, null, null, null, null, [RECAPTCHA_TOKEN_PLACEHOLDER, 1]],
    ["C", 2],
  ]);
  const startImage = buildVideoSubmitInner({ mode: "startImage", prompt: "p", projectId: PROJECT, mediaId: REF_IMAGE, videoModel: "veo_3_1_r2v_lite_low_priority", uuids: ["A", "B", "C"] });
  assert.deepEqual(startImage[0][0], [[null, null, [[["p"]]]], "veo_3_1_r2v_lite_low_priority", FLOW_ASPECT.portrait, null, [null, REF_IMAGE, null, null, null, [null, null, 1, 1]], [null, null, null, null, "A", "B"]]);
  // Portrait is what the capture produced (720x1280 outputs) with this value in the aspect slot.
  assert.equal(FLOW_ASPECT.portrait, 1);
  assert.throws(() => buildVideoSubmitInner({ mode: "text", prompt: "p", projectId: PROJECT, mediaId: REF_IMAGE, videoModel: "x" }), /unknown video submit mode/);
  assert.throws(() => buildVideoSubmitInner({ mode: "reference", prompt: "", projectId: PROJECT, mediaId: REF_IMAGE, videoModel: "x" }), /prompt is required/);
});

test("placeholders are replaced everywhere in the nested payload, uuids fresh each time", () => {
  let counter = 0;
  const inner = buildVideoSubmitInner({ mode: "reference", prompt: "p", projectId: PROJECT, mediaId: REF_IMAGE, videoModel: "m" });
  const filled = substitutePlaceholders(inner, { token: "tok", uuid: () => `U${counter += 1}` });
  assert.deepEqual(filled[1][10], ["tok", 1]);
  assert.deepEqual(filled[0][0][5].slice(4), ["U1", "U2"]);
  assert.deepEqual(filled[2], ["U3", 2]);
  assert.ok(!JSON.stringify(filled).includes("__BLUE_VIRAL"));
});

test("request encoding matches the app: f.req + at body, rpcids/source-path/bl/f.sid/rt query", () => {
  const { url, body } = encodeBatchexecuteRequest({ rpcid: FLOW_RPC.MEDIA_POLL, inner: buildMediaPollInner([MEDIA]), at: "AT:1", sid: "SID", bl: "boq_x", hl: "th", sourcePath: `/project/${PROJECT}` });
  const params = new URLSearchParams(url.split("?")[1]);
  assert.equal(url.split("?")[0], "/_/AiSandboxAngularFrontend/data/batchexecute");
  assert.equal(params.get("rpcids"), "jwpduf");
  assert.equal(params.get("source-path"), `/project/${PROJECT}`);
  assert.equal(params.get("bl"), "boq_x");
  assert.equal(params.get("f.sid"), "SID");
  assert.equal(params.get("rt"), "c");
  assert.match(params.get("_reqid"), /^\d{6}$/);
  const decoded = new URLSearchParams(body);
  assert.equal(decoded.get("at"), "AT:1");
  assert.deepEqual(JSON.parse(decoded.get("f.req")), [[["jwpduf", JSON.stringify([null, null, [[MEDIA]]]), null, "generic"]]]);
  assert.deepEqual(buildMediaGetInner(MEDIA), [MEDIA]);
});

test("the chunked envelope yields the rpc frame and the submit frame names media + workflow", () => {
  const payload = extractRpcFrame(envelope(FLOW_RPC.VIDEO_REFERENCE, submitPayload), FLOW_RPC.VIDEO_REFERENCE);
  assert.deepEqual(payload, submitPayload);
  assert.equal(extractRpcFrame(envelope(FLOW_RPC.VIDEO_REFERENCE, submitPayload), "jwpduf"), null);
  const submitted = parseVideoSubmitFrame(payload);
  assert.deepEqual(submitted, { mediaId: MEDIA, workflowId: WORKFLOW, credits: 53, statusCode: 6, status: "pending" });
});

test("poll frames map queued/processing/done/not-found and the media lookup carries the url", () => {
  assert.equal(parseMediaPollFrame(pollPending)[0].status, "pending");
  assert.equal(parseMediaPollFrame(pollPending)[0].statusCode, 2);
  const done = parseMediaPollFrame(pollDone)[0];
  assert.equal(done.status, "completed");
  assert.equal(done.url, null, "jwpduf reports completion without the file url");
  const notFound = parseMediaPollFrame(pollNotFound)[0];
  assert.equal(notFound.status, "indexing", "not-found right after submit is index lag, not a failure");
  assert.deepEqual(notFound.error, { code: 4, message: "Media not found." });
  // Same slot, other verdicts: a 4 with any other message, or 7+, is a real failure; 5 is pending.
  const failed = parseMediaPollFrame([null, null, [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([4, [null, "Safety filter"], ["Safety filter"]]), null, meta]]])[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.message, "Safety filter");
  assert.equal(parseMediaPollFrame([null, null, [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([7]), null, meta]]])[0].status, "failed");
  assert.equal(parseMediaPollFrame([null, null, [[MEDIA, PROJECT, WORKFLOW, "CAE", null, details([5]), null, meta]]])[0].status, "pending");
  // Boq's own error frame: null payload, details after it.
  const errorEnvelope = `)]}'\n\n80\n[["wrb.fr","MZZa6b",null,null,null,[3,"Invalid request"],"generic"]]`;
  assert.equal(extractRpcFrame(errorEnvelope, "MZZa6b"), null);
  assert.match(extractRpcError(errorEnvelope, "MZZa6b"), /Invalid request/);
  assert.equal(extractRpcError(envelope(FLOW_RPC.MEDIA_POLL, pollDone), "jwpduf"), null);
  assert.equal(hasQuotaFlag("[null,null,[[\"PUBLIC_ERROR_USER_QUOTA_REACHED\"]]]"), true);
  assert.equal(hasQuotaFlag(JSON.stringify(pollDone)), false);
  const detail = parseMediaGetFrame(getDone);
  assert.equal(detail.status, "completed");
  assert.equal(detail.url, "https://flow-content.google/video/redacted?Expires=1");
  assert.equal(detail.workflowId, WORKFLOW);
  assert.equal(detail.projectId, PROJECT);
  const detailWithThumbnail = parseMediaGetFrame(getDoneWithThumbnailFirst);
  assert.equal(detailWithThumbnail.url, "https://flow-content.google/video/actual?Expires=1",
    "as29s video lookup must not return its JPEG thumbnail as the downloadable clip");
  assert.equal(detailWithThumbnail.thumbnailUrl, "https://flow-content.google/image/thumbnail?Expires=1");
});

test("video generation is minted and posted inside the Flow page; the REST video path is gone", async () => {
  const [engine, background, protocol, registry, server, wake] = await Promise.all([
    source("../bridge/flow-engine.mjs"),
    source("../Main Extension/src/background.js"),
    source("../Main Extension/src/lib/protocol.js"),
    source("../bridge/extension-registry.mjs"),
    source("../bridge/server.mjs"),
    source("../bridge/browser-profile-wake.mjs"),
  ]);
  assert.match(engine, /if \(mediaType === "video"\) return generateVideoInFlowPage\(\);/);
  const commandOptionsDeclaration = engine.indexOf("const commandOptions = { signal: context.signal, reconnectGraceMs: 45_000 };");
  const executeDeclaration = engine.indexOf("const execute = async () => {");
  const videoHelperDeclaration = engine.indexOf("const generateVideoInFlowPage = async () => {");
  assert.ok(commandOptionsDeclaration > 0 && commandOptionsDeclaration < executeDeclaration,
    "Extension command options must be in generateFlowMedia scope, not trapped inside execute()");
  assert.ok(commandOptionsDeclaration < videoHelperDeclaration,
    "the video submit/poll helpers must be able to read Extension command options");
  assert.match(engine, /extensionCommand\("flowVideoSubmit"/);
  assert.match(engine, /extensionCommand\("flowMediaPoll"/);
  assert.match(engine, /!\/\\\/video\\\/\/i\.test\(new URL\(mediaUrl\)\.pathname\)[\s\S]*resolveMediaUrl\(session\.cookieHeader, mediaId, context\.signal\)/,
    "the Bridge must recover from an older Extension returning the as29s JPEG thumbnail");
  assert.doesNotMatch(engine, /start_reference_video|poll_reference_video|videoCaptcha/);
  // An accepted submit is reconciled by polling, never resent; a captcha rejection still takes
  // the refresh-and-resubmit branch.
  assert.ok(engine.indexOf("if (!acceptedCheckpoint) {") < engine.indexOf("return pollVideoInFlowPage(acceptedCheckpoint);"));
  assert.match(engine, /directAttemptStarted = true;\s*\n\s*acceptedCheckpoint = \{/);
  assert.match(engine, /isRecaptchaRejection\(message\)/);
  assert.match(engine, /MEDIA_GENERATION_STATUS_FAILED: Flow reported status/);
  // Mint and submit happen in ONE in-page function, from the room page.
  assert.match(background, /async function submitFlowVideoInPage\(siteKey, captchaAction, rpcid, inner, sourcePath, tokenPlaceholder\)/);
  assert.match(background, /grecaptcha\.enterprise\.execute\(siteKey, \{ action: captchaAction \}\)[\s\S]*fetch\(`\/_\/AiSandboxAngularFrontend\/data\/batchexecute\?\$\{params\}`/);
  assert.match(background, /ensureCharacterFlowTab\(\{ projectId \}\)[\s\S]*func: submitFlowVideoInPage/);
  assert.match(background, /reCAPTCHA evaluation failed \(batchexecute/);
  assert.match(protocol, /FLOW_VIDEO_SUBMIT: "flowVideoSubmit"/);
  assert.match(protocol, /FLOW_MEDIA_POLL: "flowMediaPoll"/);
  assert.match(registry, /"flowVideoSubmit", "flowMediaPoll"/);
  assert.match(server, /"flowRoomCreate", "flowWebTokens", "flowVideoSubmit", "flowMediaPoll",/);
  assert.match(wake, /"flowVideoSubmit",\s*"flowMediaPoll",/);
  // An Extension loaded before this feature has no reply for the new actions; the Bridge must
  // refuse them up front with a reload hint instead of waiting out the command timeout.
  assert.match(server, /advertised\.includes\(action\)/);
  assert.match(server, /reload Extension จาก build ล่าสุดก่อน/);
});
