import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const adapter = path.join(root, "bridge", "flow-direct-adapter.py");

function runPython(payload, env) {
  const localPython311 = path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", "Python311", "python.exe");
  const candidates = [
    ...(fs.existsSync(localPython311) ? [[localPython311, [adapter]]] : []),
    ["py", ["-3.11", adapter]],
    ["python", [adapter]],
  ];
  return new Promise((resolve, reject) => {
    const attempt = (index, prior) => {
      if (index >= candidates.length) return reject(prior || new Error("Python unavailable"));
      const [command, args] = candidates[index];
      const child = spawn(command, args, { cwd: root, windowsHide: true, env: { ...process.env, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => attempt(index + 1, error));
      child.once("close", (code) => {
        if (code !== 0) return reject(new Error(stderr || stdout || `adapter exited ${code}`));
        resolve(JSON.parse(stdout));
      });
      child.stdin.end(JSON.stringify(payload));
    };
    attempt(0);
  });
}

test("adapter forwards the persisted Character mediaId as the generation reference without uploading again", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-reference-"));
  const mediaCore = path.join(temp, "lib", "media-core");
  await mkdir(mediaCore, { recursive: true });
  await writeFile(path.join(mediaCore, "flow_backend_bridge.py"), `
class Client:
    pass

class Labs:
    LabsGenerateClient = lambda self, timeout=180.0: Client()

def load_labs_engine():
    return Labs(), "fake-root"

def first_text(*values):
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""

def video_model_value(value):
    return value or "veo_3_1_r2v_lite"

async def get_labs_access_token(client, cookie_inject, labs_cookie):
    return "runtime-access-token", "runtime-cookie", "test"

async def upload_reference_image(*args, **kwargs):
    return "unexpected-upload"

async def run(payload):
    options = payload.get("options") or {}
    reference_id = await upload_reference_image(None, image_source=options.get("productImage"))
    return {
        "ok": True,
        "projectId": options.get("projectId"),
        "mediaId": "storyboard-media-1",
        "mediaUrl": "https://flow-content.google/storyboard",
        "referenceImageIds": [reference_id],
    }
`, "utf8");
  try {
    const probe = await runPython({
      operation: "probe_session",
      cookie: "runtime-cookie",
      cookieInject: "runtime-cookie",
    }, { BLUE_VIRAL_FLOW_REFERENCE_ROOT: temp });
    assert.deepEqual(probe, { ok: true, authenticated: true });
    const result = await runPython({
      operation: "generate",
      mediaType: "image",
      prompt: "Non-empty scene storyboard prompt",
      options: { projectId: "flow-project-uuid", referenceImageIds: ["character-reference-media-1"] },
    }, { BLUE_VIRAL_FLOW_REFERENCE_ROOT: temp });
    assert.deepEqual(result.referenceImageIds, ["character-reference-media-1"]);
    assert.equal(result.mediaId, "storyboard-media-1");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("adapter checkpoints an async Flow image response and resolves its URL without resubmitting", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-async-image-"));
  const mediaCore = path.join(temp, "lib", "media-core");
  await mkdir(mediaCore, { recursive: true });
  await writeFile(path.join(mediaCore, "flow_backend_bridge.py"), `
class GeneratedMedia:
    def __init__(self, media_id, url, media_type, width=None, height=None, workflow_id=None):
        self.media_id = media_id
        self.url = url
        self.media_type = media_type
        self.width = width
        self.height = height
        self.workflow_id = workflow_id

def first_text(*values):
    for value in values:
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""

def _media_from(data, media_type):
    raise RuntimeError("no image URL in response — response shape: media, workflows")

class Client:
    async def generate_image(self, **_kwargs):
        return Labs._media_from({
            "media": [{"name": "flow-media-async-1", "image": {"dimensions": {"width": 768, "height": 1365}}}],
            "workflows": [{"name": "flow-workflow-async-1"}],
        }, "image")
    async def _resolve_video_url(self, *, cookie_header, media_name, proxy):
        assert cookie_header == "fixture-cookie"
        assert media_name == "flow-media-async-1"
        assert proxy is None
        return "https://flow-content.google/async-image-1"

class Labs:
    GeneratedMedia = GeneratedMedia
    _media_from = staticmethod(_media_from)
    LabsGenerateClient = lambda timeout=180.0: Client()

def load_labs_engine():
    return Labs, "fixture-root"

async def get_labs_access_token(_client, cookie_inject, labs_cookie):
    return "fixture-access", "fixture-cookie", "fixture"

async def with_timeout(_label, awaitable, seconds):
    return await awaitable

def media_to_result(media, fallback_type, project_id):
    return {
        "ok": True, "mediaUrl": media.url, "mediaType": media.media_type or fallback_type,
        "mediaId": media.media_id, "workflowId": media.workflow_id or "",
        "width": media.width, "height": media.height, "projectId": project_id,
    }
`, "utf8");
  const env = { BLUE_VIRAL_FLOW_REFERENCE_ROOT: temp };
  try {
    const accepted = await runPython({
      operation: "start_image", mediaType: "image", prompt: "Storyboard scene",
      imageCaptcha: "fixture-captcha", cookie: "fixture-cookie",
      options: {
        projectId: "flow-project-1", imageModel: "BELUGA", seed: 123,
        referenceImageIds: ["character-media-1"],
      },
    }, env);
    assert.equal(accepted.mediaUrl, "");
    assert.equal(accepted.mediaId, "flow-media-async-1");
    assert.equal(accepted.pendingMediaName, "flow-media-async-1");
    assert.equal(accepted.workflowId, "flow-workflow-async-1");
    assert.deepEqual(accepted.referenceImageIds, ["character-media-1"]);

    const resolved = await runPython({
      operation: "poll_image", mediaType: "image", cookie: "fixture-cookie",
      options: { ...accepted, projectId: "flow-project-1" },
    }, env);
    assert.equal(resolved.mediaUrl, "https://flow-content.google/async-image-1");
    assert.equal(resolved.mediaId, accepted.mediaId);
    assert.equal(resolved.workflowId, accepted.workflowId);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("External Flow reference client passes reference_image_ids into generate_image", () => {
  const source = fs.readFileSync("C:/Users/Blue/Documents/AutoGT Pro/lib/media-core/flow_backend_bridge.py", "utf8");
  assert.match(source, /client\.generate_image\([\s\S]*?prompt=prompt,[\s\S]*?reference_image_ids=reference_image_ids or None/);
});

test("adapter fixture preserves Banana Character -> Banana Storyboards -> Abra start-image videos", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-sequence-"));
  const mediaCore = path.join(temp, "lib", "media-core");
  await mkdir(mediaCore, { recursive: true });
  await writeFile(path.join(mediaCore, "flow_backend_bridge.py"), `
def first_text(*values):
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""

def video_model_value(value):
    return value or "veo_3_1_r2v_lite"

LAST_BODY = None
POST_CALLS = 0

class Generated:
    def __init__(self, media_name):
        self.media_id = "video-media-" + media_name
        self.media_url = "https://flow-content.google/" + media_name
        self.workflow_id = "workflow-" + media_name
        self.width = 720
        self.height = 1280

class HttpContext:
    async def __aenter__(self):
        return self
    async def __aexit__(self, *_args):
        return False

class Client:
    def __init__(self, timeout=180.0):
        self.timeout = timeout
    def _http(self, _proxy):
        return HttpContext()
    async def _post(self, _http, endpoint, _access_token, body):
        global LAST_BODY, POST_CALLS
        POST_CALLS += 1
        if endpoint != "https://aisandbox-pa.googleapis.com/v1/video:batchAsyncGenerateVideoReferenceImages":
            raise AssertionError("unexpected R2V endpoint")
        LAST_BODY = body
        reference_id = body["requests"][0]["referenceImages"][0]["mediaId"]
        return {
            "media": [{"name": "pending-" + reference_id}],
            "workflows": [{"name": "workflow-" + reference_id}],
        }
    async def poll_video(self, *, media_name, **_kwargs):
        return Generated(media_name)

class Labs:
    LabsGenerateClient = Client
    SANDBOX_BASE = "https://aisandbox-pa.googleapis.com/v1"
    VIDEO_ASPECTS = {"portrait": "VIDEO_ASPECT_RATIO_PORTRAIT"}
    @staticmethod
    def _client_context(_captcha, project_id, session_id, *, tier=None):
        if tier is not None:
            raise AssertionError("tier must be passed by compatible keyword")
        return {"projectId": project_id, "sessionId": session_id, "recaptchaContext": "runtime-only"}
    @staticmethod
    def _session_id():
        return "fixture-session-id"

def load_labs_engine():
    return Labs(), "fixture-root"

async def get_labs_access_token(_client, cookie_inject, labs_cookie):
    return "fixture-access-token", "fixture-cookie", "fixture"

async def with_timeout(_label, awaitable, seconds):
    return await awaitable

def media_to_result(media, _media_type, project_id):
    request = LAST_BODY["requests"][0]
    return {
        "ok": True,
        "projectId": project_id,
        "mediaId": media.media_id,
        "mediaUrl": media.media_url,
        "workflowId": media.workflow_id,
        "width": media.width,
        "height": media.height,
        "requestContract": {
            "videoModelKey": request["videoModelKey"],
            "aspectRatio": request["aspectRatio"],
            "referenceImages": request["referenceImages"],
            "useV2ModelConfig": LAST_BODY["useV2ModelConfig"],
            "postCallCount": POST_CALLS,
        },
    }

async def upload_reference_image(*args, **kwargs):
    return "unexpected-upload"

async def run(payload):
    options = payload.get("options") or {}
    media_type = payload.get("mediaType")
    references = options.get("referenceImageIds") or []
    if options.get("productImage"):
        references = [await upload_reference_image(None, image_source=options.get("productImage"))]
    return {
        "ok": True,
        "mediaType": media_type,
        "projectId": options.get("projectId"),
        "mediaId": "image-" + payload.get("prompt", "fixture").replace(" ", "-"),
        "workflowId": "video-workflow" if media_type == "video" else "",
        "imageModel": options.get("imageModel"),
        "videoModel": video_model_value(options.get("videoModel")),
        "videoModelName": options.get("videoModelName"),
        "startImageMediaId": options.get("startImageMediaId"),
        "referenceImageIds": references,
    }
`, "utf8");
  const env = { BLUE_VIRAL_FLOW_REFERENCE_ROOT: temp };
  try {
    const imageMediaIds = [];
    const videoMediaIds = [];
    const workflowIds = [];
    const stageOrder = [];
    const lockedIdentitySpec = "Locked Thai pilot identity, same face, age, hair, uniform and skin tone.";
    const identitySeed = 424242;

    for (const sceneNumber of [1, 2]) {
      const character = await runPython({
        operation: "generate", mediaType: "image",
        prompt: `${lockedIdentitySpec} Distinct Character continuity frame ${sceneNumber}.`,
        options: { projectId: "flow-project-uuid", imageModel: "BELUGA", referenceImageIds: [], seed: identitySeed },
      }, env);
      stageOrder.push(`scene.${sceneNumber}.character`);
      assert.equal(character.imageModel, "BELUGA");
      assert.equal(character.seed, identitySeed);
      assert.deepEqual(character.referenceImageIds, []);
      imageMediaIds.push(character.mediaId);

      const storyboard = await runPython({
        operation: "generate", mediaType: "image", prompt: `Scene ${sceneNumber} storyboard prompt`,
        options: {
          projectId: "flow-project-uuid", imageModel: "BELUGA", seed: identitySeed + 10_000 + sceneNumber,
          referenceImageIds: [character.mediaId],
        },
      }, env);
      stageOrder.push(`scene.${sceneNumber}.storyboard`);
      assert.equal(storyboard.imageModel, "BELUGA");
      assert.deepEqual(storyboard.referenceImageIds, [character.mediaId]);
      imageMediaIds.push(storyboard.mediaId);

      const video = await runPython({
        operation: "generate", mediaType: "video", prompt: `Scene ${sceneNumber} video prompt`, videoCaptcha: "fixture-captcha",
        options: {
          projectId: "flow-project-uuid", startImageMediaId: storyboard.mediaId,
          videoModel: "abra_r2v_10s", videoModelName: "abra_r2v_10s", seed: identitySeed + 20_000 + sceneNumber,
        },
      }, env);
      stageOrder.push(`scene.${sceneNumber}.video.completed`);
      assert.equal(video.videoModel, "abra_r2v_10s");
      assert.equal(video.startImageMediaId, storyboard.mediaId);
      assert.deepEqual(video.referenceImageIds, [storyboard.mediaId]);
      assert.deepEqual(video.requestContract, {
        videoModelKey: "abra_r2v_10s",
        aspectRatio: "VIDEO_ASPECT_RATIO_PORTRAIT",
        referenceImages: [{ mediaId: storyboard.mediaId, imageUsageType: "IMAGE_USAGE_TYPE_ASSET" }],
        useV2ModelConfig: true,
        postCallCount: 1,
      });
      videoMediaIds.push(video.mediaId);
      workflowIds.push(video.workflowId);
    }

    assert.deepEqual(stageOrder, [
      "scene.1.character", "scene.1.storyboard", "scene.1.video.completed",
      "scene.2.character", "scene.2.storyboard", "scene.2.video.completed",
    ]);
    assert.equal(imageMediaIds.length, 4, "two Characters + two Storyboards only");
    assert.equal(new Set(imageMediaIds).size, 4, "all image checkpoints must be distinct");
    assert.equal(videoMediaIds.length, 2, "one Abra R2V video per scene only");
    assert.equal(new Set(videoMediaIds).size, 2);
    assert.equal(new Set(workflowIds).size, 2);

    await assert.rejects(() => runPython({
      operation: "generate", mediaType: "video", prompt: "Must not become prompt-only", videoCaptcha: "fixture-captcha",
      options: { projectId: "flow-project-uuid", videoModel: "abra_r2v_10s" },
    }, env), /persisted Storyboard mediaId/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
