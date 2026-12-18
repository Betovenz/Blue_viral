const FLOW_VIDEO_MODELS = new Set(["abra_r2v_4s", "abra_r2v_6s", "abra_r2v_8s", "abra_r2v_10s", "veo_3_1_r2v_lite", "veo_3_1_r2v_lite_low_priority", "veo_3_1_r2v_lite_low_priority", "veo_3_1_r2v_lite"]);
const LEGACY_FLOW_VIDEO_MODELS = {
  abra_t2v_10s: "abra_r2v_10s",
};

const FLOW_SCENE_DURATIONS = {
  abra_r2v_4s: 4,
  abra_r2v_6s: 6,
  abra_r2v_8s: 8,
  abra_r2v_10s: 10,
  veo_3_1_r2v_lite: 8,
  veo_3_1_r2v_lite_low_priority: 8,
  veo_3_1_r2v_lite_low_priority: 8,
  veo_3_1_r2v_lite: 8,
};

function objectValue(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function allowedModel(value) {
  if (typeof value !== "string") return null;
  const normalized = LEGACY_FLOW_VIDEO_MODELS[value] || value;
  return FLOW_VIDEO_MODELS.has(normalized) ? normalized : null;
}

export function parseResultJson(value) {
  if (typeof value !== "string" || !value) return {};
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return {};
  }
}

export function resolveResultVideoSettings(input) {
  if (input?.provider !== "google-flow") {
    return { videoModel: null, sceneDurationSec: null };
  }

  const metadata = objectValue(input?.metadata);
  const snapshot = objectValue(input?.queueSnapshot);
  const runtime = objectValue(snapshot.runtime);
  const snapshotProject = objectValue(snapshot.project);
  const videoModel = allowedModel(metadata.videoModel)
    || allowedModel(snapshot.videoModel)
    || allowedModel(runtime.videoModel)
    || allowedModel(snapshotProject.videoModel)
    || allowedModel(input?.projectVideoModel)
    || "veo_3_1_r2v_lite";

  return {
    videoModel,
    sceneDurationSec: FLOW_SCENE_DURATIONS[videoModel],
  };
}

export function resultVideoModelLabel(videoModel, provider = "google-flow") {
  if (provider !== "google-flow") return "Provider-specific model";
  const normalized = LEGACY_FLOW_VIDEO_MODELS[videoModel] || videoModel;
  if (normalized === "veo_3_1_r2v_lite_low_priority") return "Veo 3.1 I2V Lite ฟรี 8s";
  if (normalized === "veo_3_1_r2v_lite_low_priority") return "Veo 3.1 R2V Lite ฟรี 8s";
  if (normalized === "veo_3_1_r2v_lite") return "Veo 3.1 · Lite 8s";
  return Object.hasOwn(FLOW_SCENE_DURATIONS, normalized) && normalized.startsWith("abra_r2v_")
    ? `Omni Flash ${FLOW_SCENE_DURATIONS[normalized]}s`
    : "Veo 3.1 I2V Lite 8s";
}
