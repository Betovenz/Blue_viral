import { getPromptApiKeyCandidates } from "./api-key-store.mjs";

const REQUEST_TIMEOUT_MS = 45_000;
const MODELS = { openai: "gpt-4o-mini", openrouter: "openai/gpt-4o-mini", gemini: "gemini-2.5-flash-lite" };

async function responseJson(response, provider) {
  const raw = (await response.text()).slice(0, 256 * 1024);
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; } catch { payload = {}; }
  if (!response.ok) {
    const detail = String(payload?.error?.message || payload?.message || "").slice(0, 300);
    throw new Error(`${provider} Content API failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  return payload;
}

function parseJsonText(value) {
  const text = String(value || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(text);
}

async function callStructured(candidate, { system, input, schema, schemaName }) {
  if (candidate.provider === "openai") {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${candidate.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODELS.openai,
        instructions: system,
        input: JSON.stringify(input),
        text: { format: { type: "json_schema", name: schemaName, strict: true, schema } },
        max_output_tokens: 2_000,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload = await responseJson(response, "OpenAI");
    const outputText = payload.output_text || payload.output?.flatMap((item) => item.content || [])
      .find((item) => item.type === "output_text")?.text;
    return parseJsonText(outputText);
  }
  if (candidate.provider === "openrouter") {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${candidate.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODELS.openrouter,
        messages: [{ role: "system", content: system }, { role: "user", content: JSON.stringify(input) }],
        response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
        provider: { require_parameters: true },
        max_tokens: 2_000,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const payload = await responseJson(response, "OpenRouter");
    return parseJsonText(payload.choices?.[0]?.message?.content);
  }
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODELS.gemini}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": candidate.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: JSON.stringify(input) }] }],
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, maxOutputTokens: 2_000 },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload = await responseJson(response, "Gemini");
  return parseJsonText(payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join(""));
}

async function generateWithFallback(specification) {
  const candidates = await getPromptApiKeyCandidates();
  if (!candidates.length) throw new Error("Content assistant requires OpenAI, OpenRouter or Gemini API Key in Setting API");
  const failures = [];
  for (const candidate of candidates) {
    try {
      const value = await callStructured(candidate, specification);
      return { value, provider: candidate.provider, model: MODELS[candidate.provider] };
    } catch (error) {
      failures.push(`${candidate.provider}: ${String(error?.message || error).slice(0, 350)}`);
    }
  }
  throw new Error(`Content assistant failed with every configured provider — ${failures.join(" | ")}`);
}

const TIKTOK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    caption: { type: "string" },
    hashtags: { type: "array", minItems: 5, maxItems: 5, items: { type: "string" } },
  },
  required: ["caption", "hashtags"],
};

const TIKTOK_SYSTEM = `You create Thai TikTok copy for Blue Viral.
Use the exact video/project title as the primary topic. Return one concise natural Thai caption and exactly five relevant, unique hashtags. Hashtags must be safe, searchable, contain no spaces, and must not include the # character. Avoid unsupported claims, spam, engagement bait, product selling, or unrelated generic tags.`;

function cleanHashtag(value) {
  return String(value || "").replace(/^#+/, "").replace(/[^\p{L}\p{M}\p{N}_]/gu, "").slice(0, 60);
}

export async function generateTikTokCopy(input = {}) {
  const generated = await generateWithFallback({
    system: TIKTOK_SYSTEM,
    input: {
      videoTitle: String(input.title || "").slice(0, 300),
      career: String(input.career || "").slice(0, 160),
      storySummary: String(input.summary || "").slice(0, 1_200),
    },
    schema: TIKTOK_SCHEMA,
    schemaName: "tiktok_copy",
  });
  const seen = new Set();
  const hashtags = [];
  for (const value of Array.isArray(generated.value?.hashtags) ? generated.value.hashtags : []) {
    const tag = cleanHashtag(value);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    hashtags.push(tag);
  }
  if (hashtags.length !== 5) throw new Error("Content assistant did not return five unique hashtags");
  const caption = String(generated.value?.caption || "").trim().slice(0, 2_200);
  if (!caption) throw new Error("Content assistant did not return a caption");
  return { caption, hashtags, provider: generated.provider, model: generated.model };
}

function storySchema(sceneCount) {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      storyFormat: { type: "string" },
      storySummary: { type: "string" },
      sceneStories: { type: "array", minItems: sceneCount, maxItems: sceneCount, items: { type: "string" } },
      sceneDialogues: { type: "array", minItems: sceneCount, maxItems: sceneCount, items: { type: "string" } },
    },
    required: ["storyFormat", "storySummary", "sceneStories", "sceneDialogues"],
  };
}

const STORY_SYSTEM = `You are the Thai story planner for Blue Viral career short films.
Create a coherent vertical-video story that matches the selected cinematic mood, occupation, exact scene count, and duration. The story format, visual events, emotional arc, and spoken Thai dialogue must support the same mood. For ดราม่า or ซึ้งกินใจ, make the emotional arc deeply sad and moving—close to tears—through believable sacrifice, separation, loss of an opportunity, or quiet hardship, while remaining respectful, non-exploitative, non-graphic, and ending with a small honest human meaning. Every scene must be visually concrete and continue from the previous scene. Dialogue must fit fully within the requested seconds. Never sell products, request follows, or use celebrities/public figures.`;

export async function generateStoryPlan(input = {}) {
  const sceneCount = Math.min(10, Math.max(1, Number(input.sceneCount) || 1));
  const generated = await generateWithFallback({
    system: STORY_SYSTEM,
    input: {
      projectTitle: String(input.title || "").slice(0, 300),
      career: String(input.career || "").slice(0, 160),
      selectedCinematicMood: String(input.cinematicMood || "ดราม่า").slice(0, 160),
      customMood: String(input.customMood || "").slice(0, 160),
      existingStoryFormat: String(input.storyType || "").slice(0, 800),
      existingSummary: String(input.summary || "").slice(0, 1_200),
      existingRequirements: String(input.tone || "").slice(0, 1_000),
      sceneCount,
      secondsPerScene: Number(input.durationSeconds) || 10,
    },
    schema: storySchema(sceneCount),
    schemaName: "career_story_plan",
  });
  const storyFormat = String(generated.value?.storyFormat || "").trim().slice(0, 1_200);
  const storySummary = String(generated.value?.storySummary || "").trim().slice(0, 2_000);
  const sceneStories = Array.isArray(generated.value?.sceneStories)
    ? generated.value.sceneStories.map((value) => String(value || "").trim().slice(0, 2_000)) : [];
  const sceneDialogues = Array.isArray(generated.value?.sceneDialogues)
    ? generated.value.sceneDialogues.map((value) => String(value || "").trim().slice(0, 800)) : [];
  if (!storyFormat || !storySummary || sceneStories.length !== sceneCount || sceneDialogues.length !== sceneCount
    || sceneStories.some((value) => !value) || sceneDialogues.some((value) => !value)) {
    throw new Error("Content assistant returned an incomplete story plan");
  }
  return { storyFormat, storySummary, sceneStories, sceneDialogues, provider: generated.provider, model: generated.model };
}
