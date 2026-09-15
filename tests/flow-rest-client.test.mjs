import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  cookieHeaderCandidates, generateImage, getAccessToken, getCredits, normalizedSeed, openFlowSession, pollImageResult,
  resolveMediaUrl, uploadReferenceImage,
} from "../bridge/flow-rest-client.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

// A scripted global fetch: each call pops the next reply and records what was sent.
function scriptFetch(replies) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected fetch ${url}`);
    if (reply.throw) throw reply.throw;
    const headers = new Headers(reply.headers || {});
    return {
      ok: reply.status ? reply.status < 400 : true,
      status: reply.status || 200,
      url: reply.url || String(url),
      headers,
      json: async () => reply.json,
      text: async () => (reply.text !== undefined ? reply.text : JSON.stringify(reply.json)),
      arrayBuffer: async () => reply.buffer || new ArrayBuffer(0),
      body: { cancel() {} },
    };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("cookie candidates: the combined capture first, then labs-only, JSON captures become headers", () => {
  const capture = JSON.stringify([{ name: "__Secure-next-auth.session-token", value: "abc" }, { name: "SID", value: "x" }]);
  const candidates = cookieHeaderCandidates({ flowCookieInject: capture, flowCookie: "__Secure-next-auth.session-token=abc", cookie: "" });
  assert.deepEqual(candidates, ["__Secure-next-auth.session-token=abc; SID=x", "__Secure-next-auth.session-token=abc"]);
  assert.deepEqual(cookieHeaderCandidates({}), []);
});

test("session: the access token comes from labs.google with the cookie; a rejected cookie is named as such", async () => {
  const fetches = scriptFetch([{ json: { access_token: "tok-1" } }, { status: 401, json: {} }]);
  try {
    assert.equal(await getAccessToken("a=b", undefined), "tok-1");
    assert.equal(fetches.calls[0].url, "https://labs.google/fx/api/auth/session");
    assert.equal(fetches.calls[0].options.headers.cookie, "a=b");
    await assert.rejects(() => getAccessToken("a=b", undefined), /session cookie rejected/);
  } finally {
    fetches.restore();
  }
});

test("openFlowSession tries every cookie candidate, caches the winner, and force re-opens", async () => {
  const fetches = scriptFetch([{ status: 401, json: {} }, { json: { access_token: "tok-2" } }, { json: { access_token: "tok-3" } }]);
  try {
    const account = { installId: "inst-a", flowCookieInject: "rich=1", flowCookie: "labs=1" };
    const first = await openFlowSession(account, undefined);
    assert.deepEqual(first, { accessToken: "tok-2", cookieHeader: "labs=1" });
    const cached = await openFlowSession(account, undefined);
    assert.equal(cached.accessToken, "tok-2");
    assert.equal(fetches.calls.length, 2, "the cached session made no request");
    const forced = await openFlowSession(account, undefined, { force: true });
    assert.equal(forced.accessToken, "tok-3");
  } finally {
    fetches.restore();
  }
});

test("generateImage posts the batchGenerateImages body Automate Tik sends and returns the checkpoint", async () => {
  const fetches = scriptFetch([{ json: { media: [{ name: "media-1" }], workflows: [{ workflowId: "wf-1" }] } }]);
  try {
    const accepted = await generateImage({
      accessToken: "tok", projectId: "proj-1", recaptchaToken: "cap", prompt: "a cat", model: "NARWHAL",
      referenceMediaIds: ["ref-1"], seed: 42,
    });
    assert.deepEqual(accepted, { mediaId: "media-1", pendingMediaName: "media-1", workflowId: "wf-1", seed: 42, url: "" });
    const call = fetches.calls[0];
    assert.equal(call.url, "https://aisandbox-pa.googleapis.com/v1/projects/proj-1/flowMedia:batchGenerateImages");
    assert.equal(call.options.headers.authorization, "Bearer tok");
    const body = JSON.parse(call.options.body);
    assert.equal(body.useNewMedia, true);
    assert.equal(body.clientContext.tool, "PINHOLE");
    assert.deepEqual(body.clientContext.recaptchaContext, { token: "cap", applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB" });
    assert.equal(body.requests[0].imageModelName, "NARWHAL");
    assert.equal(body.requests[0].imageAspectRatio, "IMAGE_ASPECT_RATIO_PORTRAIT");
    assert.deepEqual(body.requests[0].structuredPrompt, { parts: [{ text: "a cat" }] });
    assert.deepEqual(body.requests[0].imageInputs, [{ imageInputType: "IMAGE_INPUT_TYPE_REFERENCE", name: "ref-1" }]);
    assert.equal(body.requests[0].seed, 42);
  } finally {
    fetches.restore();
  }
});

test("a missing input fails before any request and is marked safe to retry; a 403 body is passed through for the captcha check", async () => {
  const fetches = scriptFetch([{ status: 403, text: '{"error":{"message":"reCAPTCHA evaluation failed"}}' }]);
  try {
    await assert.rejects(
      () => generateImage({ accessToken: "tok", projectId: "p", recaptchaToken: "", prompt: "x", model: "NARWHAL" }),
      (error) => error.safeToRetry === true && error.submitState === "before_http_submit",
    );
    assert.equal(fetches.calls.length, 0);
    await assert.rejects(
      () => generateImage({ accessToken: "tok", projectId: "p", recaptchaToken: "cap", prompt: "x", model: "NARWHAL" }),
      /HTTP 403: .*reCAPTCHA evaluation failed/,
    );
  } finally {
    fetches.restore();
  }
  assert.equal(normalizedSeed(7), 7);
  assert.ok(Number.isInteger(normalizedSeed("nope")));
});

test("image polling resolves the redirect url from media.getMediaUrlRedirect and keeps the checkpoint", async () => {
  const fetches = scriptFetch([
    { status: 404, text: "" },
    { status: 302, headers: { location: "https://flow-content.google/image/abc?sig=1" } },
  ]);
  try {
    assert.equal(await resolveMediaUrl("c=1", "media-1", undefined), "");
    const resolved = await pollImageResult({ cookieHeader: "c=1", checkpoint: { pendingMediaName: "media-1", seed: 3 }, intervalMs: 1, timeoutMs: 5_000 });
    assert.equal(resolved.url, "https://flow-content.google/image/abc?sig=1");
    assert.equal(resolved.mediaId, "media-1");
    assert.equal(resolved.seed, 3);
    assert.match(fetches.calls[1].url, /media\.getMediaUrlRedirect\?name=media-1$/);
    assert.equal(fetches.calls[1].options.redirect, "manual");
  } finally {
    fetches.restore();
  }
});

test("reference upload sends the image bytes without a captcha; credits map the balance and expire on 401", async () => {
  const fetches = scriptFetch([
    { buffer: new Uint8Array([1, 2, 3]).buffer },
    { json: { media: { name: "upload-1" } } },
    { json: { credits: 53, subscriptionCredits: 100, userPaygateTier: "PAYGATE_TIER_ONE", sku: "sku_x", serviceTier: "" } },
    { status: 401, json: {} },
  ]);
  try {
    assert.equal(await uploadReferenceImage("tok", "proj-1", "http://127.0.0.1:22222/media/character/a.jpg", undefined), "upload-1");
    const upload = JSON.parse(fetches.calls[1].options.body);
    assert.deepEqual(upload.clientContext, { projectId: "proj-1", tool: "PINHOLE" });
    assert.equal(upload.imageBytes, Buffer.from([1, 2, 3]).toString("base64"));
    assert.deepEqual(await getCredits("tok", undefined), { credits: 53, subscriptionCredits: 100, userPaygateTier: "PAYGATE_TIER_ONE", sku: "sku_x", serviceTier: null });
    assert.match(fetches.calls[2].url, /^https:\/\/aisandbox-pa\.googleapis\.com\/v1\/credits\?key=/);
    await assert.rejects(() => getCredits("tok", undefined), (error) => error.code === "FLOW_CREDIT_SESSION_EXPIRED");
  } finally {
    fetches.restore();
  }
});

test("the engine no longer shells out to Python for any Flow call", async () => {
  const engine = await source("../bridge/flow-engine.mjs");
  assert.doesNotMatch(engine, /runPython|flow-direct-adapter|node:child_process|sessionPayload\(/);
  for (const name of ["openFlowSession", "createProject", "uploadReferenceImage", "generateImage", "pollImageResult", "getCredits"]) {
    assert.ok(engine.includes(`${name}(`), `engine uses ${name}`);
  }
  // Images: mint in the room page, then the REST submit; video never touches this client.
  assert.ok(engine.indexOf('extensionCommand("mintCaptcha"') < engine.indexOf("const accepted = await generateImage({"));
  assert.match(engine, /if \(mediaType === "video"\) return generateVideoInFlowPage\(\);/);
});
