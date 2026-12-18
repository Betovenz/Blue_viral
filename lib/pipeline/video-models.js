export const VIDEO_MODELS = Object.freeze({
  ABRA_4S: "abra_r2v_4s",
  ABRA_6S: "abra_r2v_6s",
  ABRA_8S: "abra_r2v_8s",
  ABRA_10S: "abra_r2v_10s",
  VEO_8S: "veo_3_1_r2v_lite",
  // Same Veo 3.1 Lite image-to-video contract, submitted at lower queue priority in
  // exchange for being free on SERVICE_TIER_ADVANCED accounts (cost 0 vs. veo_3_1_r2v_lite's
  // tier-dependent cost — confirmed from the live Flow model catalog).
  VEO_8S_LOW_PRIORITY: "veo_3_1_r2v_lite_low_priority",
  // Reference-to-video sibling of VEO_8S_LOW_PRIORITY — goes through the exact same
  // batchAsyncGenerateVideoReferenceImages submit/poll flow as Abra R2V (confirmed live:
  // MEDIA_GENERATION_STATUS_SUCCESSFUL), just with this model key substituted in. Free on
  // SERVICE_TIER_ADVANCED.
  VEO_R2V_LOW_PRIORITY: "veo_3_1_r2v_lite_low_priority",
  // Regular-priority counterpart of VEO_R2V_LOW_PRIORITY — same R2V submit/poll contract,
  // just without the low-priority queue tradeoff (and without the free-tier cost break).
  VEO_R2V: "veo_3_1_r2v_lite",
});

export const LEGACY_VIDEO_MODEL_ALIASES = Object.freeze({
  abra_t2v_10s: VIDEO_MODELS.ABRA_10S,
});

export const NEW_PROJECT_VIDEO_MODEL = VIDEO_MODELS.ABRA_10S;
export const LEGACY_VIDEO_MODEL = VIDEO_MODELS.VEO_8S;
export const VIDEO_MODEL_DURATIONS = Object.freeze({
  [VIDEO_MODELS.ABRA_4S]: 4,
  [VIDEO_MODELS.ABRA_6S]: 6,
  [VIDEO_MODELS.ABRA_8S]: 8,
  [VIDEO_MODELS.ABRA_10S]: 10,
  [VIDEO_MODELS.VEO_8S]: 8,
  [VIDEO_MODELS.VEO_8S_LOW_PRIORITY]: 8,
  [VIDEO_MODELS.VEO_R2V_LOW_PRIORITY]: 8,
  [VIDEO_MODELS.VEO_R2V]: 8,
});

// Real Google Flow credit cost per generation. Flat across every account service tier
// (confirmed from the live Flow model catalog), unlike Veo's tier-dependent pricing.
export const ABRA_VIDEO_MODEL_CREDIT_COST = Object.freeze({
  [VIDEO_MODELS.ABRA_4S]: 7,
  [VIDEO_MODELS.ABRA_6S]: 10,
  [VIDEO_MODELS.ABRA_8S]: 12,
  [VIDEO_MODELS.ABRA_10S]: 15,
});

export function isAbraVideoModel(videoModel) {
  return typeof videoModel === "string" && videoModel.startsWith("abra_r2v_");
}

export function isCreditFreeFlowVideoModel(videoModel) {
  const normalized = normalizeVideoModelKey(videoModel);
  return normalized === VIDEO_MODELS.VEO_8S_LOW_PRIORITY
    || normalized === VIDEO_MODELS.VEO_R2V_LOW_PRIORITY;
}

// Models that submit through the batchAsyncGenerateVideoReferenceImages submit/poll
// contract (multiple reference images, VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO) rather
// than a single-shot startImageMediaId call.
export function isReferenceToVideoModel(videoModel) {
  return isAbraVideoModel(videoModel)
    || videoModel === VIDEO_MODELS.VEO_R2V_LOW_PRIORITY
    || videoModel === VIDEO_MODELS.VEO_R2V;
}

export class VideoModelContractError extends Error {
  constructor(code, message, action = "select_video_model") {
    super(message);
    this.name = "VideoModelContractError";
    this.code = code;
    this.status = 400;
    this.action = action;
  }
}

export function normalizeVideoModelKey(value) {
  const rawModel = typeof value === "string" ? value.trim() : "";
  return LEGACY_VIDEO_MODEL_ALIASES[rawModel] || rawModel;
}

export function resolveVideoConfig(input = {}, { missingModel = LEGACY_VIDEO_MODEL } = {}) {
  const videoModel = normalizeVideoModelKey(input.videoModel) || normalizeVideoModelKey(missingModel);
  if (!Object.hasOwn(VIDEO_MODEL_DURATIONS, videoModel)) {
    throw new VideoModelContractError(
      "VIDEO_MODEL_INVALID",
      "videoModel must be one of abra_r2v_4s, abra_r2v_6s, abra_r2v_8s, abra_r2v_10s, veo_3_1_r2v_lite, veo_3_1_r2v_lite_low_priority, veo_3_1_r2v_lite_low_priority, or veo_3_1_r2v_lite",
    );
  }
  const durationSeconds = VIDEO_MODEL_DURATIONS[videoModel];
  const rawDuration = input.durationSeconds ?? input.sceneDurationSec;
  if (rawDuration !== undefined && rawDuration !== null && rawDuration !== "") {
    const requested = Number(rawDuration);
    if (!Number.isInteger(requested) || requested !== durationSeconds) {
      throw new VideoModelContractError(
        "VIDEO_MODEL_DURATION_MISMATCH",
        `${videoModel} requires durationSeconds=${durationSeconds}`,
      );
    }
  }
  return { videoModel, durationSeconds };
}

export function assertStoryboardVideoCompatibility(config) {
  return resolveVideoConfig(config);
}
