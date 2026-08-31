import { apiError, apiSuccess, readJsonObject } from "@/app/api/_shared/http";
import { CINEMATIC_MOODS } from "@/lib/data/create-project-settings.mjs";
import { DataError } from "@/lib/data/errors";
import { pickCareerStoryFormat } from "@/lib/data/career-story-format-library.js";
import { createProject } from "@/lib/data/projects";
import { enqueueProject } from "@/lib/data/queue";
import { randomAutoplayCareer } from "@/lib/data/career-library.mjs";

const tones = ["สมจริง เข้มข้น และให้กำลังใจ", "อบอุ่น มีความหวัง และเป็นธรรมชาติ", "ตื่นเต้น กระชับ และเห็นการตัดสินใจชัดเจน"];

function sample<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

// "อื่นๆ" needs a customMood free-text value to mean anything — Auto Play has no such input,
// so it's excluded from the random draw here (picking it blind would just alias back to
// "สร้างแรงบันดาลใจ" anyway, per career-story-format-library.js's MOOD_ALIASES).
const autoplayMoods = CINEMATIC_MOODS.filter((mood) => mood !== "อื่นๆ");

export async function POST(request: Request) {
  try {
    const payload = await readJsonObject(request);
    const provider = payload.provider === "grok" ? "grok" : payload.provider === "google-flow" ? "google-flow" : null;
    if (!provider) throw new DataError(400, "PROVIDER_OUT_OF_SCOPE", "Auto Play supports google-flow or grok");
    const requestedCareer = typeof payload.career === "string" ? payload.career.trim() : "";
    const requestedCount = Number(payload.count);
    const count = Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 100 ? requestedCount : 1;
    const requestedSceneCount = Number(payload.sceneCount);
    const sceneCount = Number.isInteger(requestedSceneCount) && requestedSceneCount >= 1 && requestedSceneCount <= 10 ? requestedSceneCount : 1;
    const videoPromptMode = payload.videoPromptMode === "api-assisted" ? "api-assisted" : "local-template";
    const requestedMood = typeof payload.cinematicMood === "string" && autoplayMoods.includes(payload.cinematicMood)
      ? payload.cinematicMood
      : "random";
    const validVideoModels = ["abra_r2v_4s", "abra_r2v_6s", "abra_r2v_8s", "abra_r2v_10s", "veo_3_1_r2v_lite_low_priority", "veo_3_1_r2v_lite"];
    const requestedVideoModel = typeof payload.videoModel === "string" && validVideoModels.includes(payload.videoModel)
      ? payload.videoModel as "abra_r2v_4s" | "abra_r2v_6s" | "abra_r2v_8s" | "abra_r2v_10s" | "veo_3_1_r2v_lite_low_priority" | "veo_3_1_r2v_lite"
      : undefined;
    const created: Array<{ project: Awaited<ReturnType<typeof createProject>>; queueItem: Awaited<ReturnType<typeof enqueueProject>> }> = [];
    for (let index = 0; index < count; index += 1) {
      const career = requestedCareer || randomAutoplayCareer();
      const cinematicMood = requestedMood === "random" ? sample(autoplayMoods) : requestedMood;
      const storyType = pickCareerStoryFormat(cinematicMood, Math.random);
      const gender = Math.random() > 0.5 ? "female" : "male";
      const project = await createProject({
        title: `${cinematicMood}: ${career}`,
        career,
        gender,
        storyType,
        tone: sample(tones),
        provider,
        videoPromptMode,
        videoModel: provider === "google-flow" ? requestedVideoModel : undefined,
        sceneCount,
        sceneInputs: [],
        cinematicMood,
        summary: `Auto Play สร้างเรื่องราวอาชีพ${career}แบบ ${sceneCount} ฉาก`,
      });
      const queueItem = await enqueueProject(project.id, provider);
      created.push({ project, queueItem });
    }
    return apiSuccess({ created }, 201);
  } catch (error) {
    return apiError(error);
  }
}
