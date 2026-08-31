import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "blue-viral-video-prompt-"));
process.env.BLUE_VIRAL_API_KEYS_FILE = path.join(temporaryRoot, "api-keys.json");
const secrets = await import("../bridge/os-secret-store.mjs");
secrets.setSecretProtectorForTests({
  protect: async (value) => Buffer.from(`protected:${value}`, "utf8").toString("base64"),
  unprotect: async (value) => Buffer.from(value, "base64").toString("utf8").replace(/^protected:/, ""),
});
const store = await import("../bridge/api-key-store.mjs");
const generator = await import("../bridge/video-prompt-generator.mjs");
const assistant = await import("../bridge/content-assistant.mjs");

test.after(() => {
  secrets.setSecretProtectorForTests(null);
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
  delete process.env.BLUE_VIRAL_API_KEYS_FILE;
});

test("queue preflight requires one configured Prompt API before claiming work", async () => {
  await assert.rejects(() => store.assertPromptApiKeyConfigured(), (error) => {
    assert.equal(error.code, "PROMPT_API_KEY_REQUIRED");
    assert.equal(error.action, "open_api_settings");
    return true;
  });
});

test("Prompt Generate Video uses structured OpenAI output and character identity lock", async () => {
  await store.saveApiKeys({ openai: "sk-test-openai-1234567890abcd" });
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/responses");
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ output_text: JSON.stringify({
      speech: "ทุกวันที่เราฝึกฝน คืออีกก้าวของความสำเร็จ",
      visualAction: "The worker calmly completes the task and gives a confident smile.",
      cameraDirection: "Slow handheld push-in from medium shot.",
      ambientAudio: "Natural workplace ambience.",
    }) }), { status: 200 });
  };
  try {
    const result = await generator.generateVideoPrompt({
      sceneNumber: 1, sceneText: "ช่างฝึกงานกำลังตั้งใจทำงาน", career: "ช่างเทคนิค",
      storyType: "ภารกิจในหนึ่งวัน", summary: "ฝึกงานวันแรกและไม่ยอมแพ้",
      tone: "จริงใจและไม่กล่าวอ้างเกินจริง", cinematicMood: "สร้างแรงบันดาลใจ", sceneCount: 2,
      characterDescription: "Thai adult technician", durationSeconds: 10, videoProvider: "google-flow",
      characterVoice: { selection: "เสียงชาย 03", gender: "male" },
    });
    assert.equal(result.provider, "openai");
    assert.equal(requestBody.text.format.type, "json_schema");
    assert.match(result.prompt, /Frame_to_Video/);
    assert.match(result.prompt, /single authoritative identity/);
    assert.match(result.prompt, /ทุกวันที่เราฝึกฝน/);
    assert.match(result.prompt, /no incorrect language/);
    assert.match(result.prompt, /deep bass/i);
    assert.match(result.prompt, /masculine Thai sentence particles/i);
    assert.match(result.prompt, /Selected cinematic mood: สร้างแรงบันดาลใจ/);
    assert.match(result.prompt, /uplifting cinematic realism/);
    assert.match(requestBody.input, /เสียงชาย 03/);
    assert.match(requestBody.input, /สร้างแรงบันดาลใจ/);
    assert.match(requestBody.input, /ฝึกงานวันแรกและไม่ยอมแพ้/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runner checkpoints and reuses one generated prompt per scene", () => {
  const runner = fs.readFileSync(new URL("../bridge/project-runner.mjs", import.meta.url), "utf8");
  const execution = fs.readFileSync(new URL("../lib/data/execution.ts", import.meta.url), "utf8");
  assert.match(runner, /scene\.recovery\?\.generatedVideoPrompt/);
  assert.match(runner, /plan\.videoPromptMode !== "api-assisted"/);
  assert.match(runner, /await applyApiStoryPlan\(context, plan\)/);
  assert.match(runner, /generateStoryPlan/);
  assert.match(runner, /type:\s*"scene\.prompt\.generated"/);
  assert.match(runner, /prompt:\s*generatedVideoPrompt/);
  assert.doesNotMatch(runner, /mediaType:\s*"video",\s*prompt:\s*scene\.videoPrompt/);
  assert.match(execution, /generatedVideoPrompt:\s*safeText\(media\.generatedVideoPrompt, 8_000\)/);
});

test("content assistant derives exactly five TikTok hashtags from the video title", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ output_text: JSON.stringify({
      caption: "คืนสุดท้ายของพยาบาลเวรดึกที่ไม่มีใครลืม",
      hashtags: ["พยาบาลเวรดึก", "คืนแห่งความทรงจำ", "เรื่องราวชีวิต", "ซึ้งกินใจ", "BlueViral"],
    }) }), { status: 200 });
  };
  try {
    const result = await assistant.generateTikTokCopy({ title: "คืนสุดท้ายของพยาบาลเวรดึก", career: "พยาบาล" });
    assert.equal(result.hashtags.length, 5);
    assert.equal(new Set(result.hashtags).size, 5);
    assert.match(requestBody.input, /คืนสุดท้ายของพยาบาลเวรดึก/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("content assistant plans story format and every scene around the selected mood", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ output_text: JSON.stringify({
      storyFormat: "เรื่องเสียสละในคืนสุดท้ายที่เศร้าจนเกือบมีน้ำตา",
      storySummary: "พยาบาลดูแลผู้ป่วยเป็นครั้งสุดท้ายก่อนต้องจากลา",
      sceneStories: ["พยาบาลพบจดหมายลาบนโต๊ะเวร", "เธอส่งผู้ป่วยกลับบ้านและยิ้มทั้งน้ำตา"],
      sceneDialogues: ["คืนนี้ฉันจะทำหน้าที่ให้ดีที่สุด", "บางคำลา เราจำไปตลอดชีวิต"],
    }) }), { status: 200 });
  };
  try {
    const result = await assistant.generateStoryPlan({
      title: "เวรสุดท้าย", career: "พยาบาล", cinematicMood: "ซึ้งกินใจ", sceneCount: 2, durationSeconds: 10,
    });
    assert.equal(result.sceneStories.length, 2);
    assert.equal(result.sceneDialogues.length, 2);
    assert.match(result.storyFormat, /น้ำตา/);
    assert.match(requestBody.input, /ซึ้งกินใจ/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
