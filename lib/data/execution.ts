import { getD1 } from "@/db";
import { DataError } from "./errors";
import { createId } from "./ids";
import { recordGenerationLog } from "./generation-logs";
import { selectTopLevelResults } from "./result-deduplication.mjs";
import { parseResultJson, resolveResultVideoSettings } from "./result-video-settings.mjs";
import { normalizeVideoModelKey, VIDEO_MODEL_DURATIONS } from "@/lib/pipeline/video-models.js";
import { MAX_RETRIES_PER_STEP } from "@/lib/pipeline/retry-policy.mjs";

const SAFE_EVENT_TYPES = new Set([
  "character.started", "character.accepted", "character.completed", "character.reference.started", "character.reference.completed", "flow.project.created",
  "scene.image.started", "scene.image.retrying", "scene.image.accepted", "scene.image.completed", "scene.prompt.generated", "scene.video.started", "scene.video.accepted", "scene.video.completed", "scene.video.skipped",
  "queue.finalizing", "queue.merge.completed", "queue.completed", "queue.failed", "queue.stopped",
]);

function safeText(value: unknown, limit = 500) {
  return typeof value === "string" ? value
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(authorization|cookie|session)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/data:[^;\s]+;base64,[A-Za-z0-9+/=]+/gi, "[base64 redacted]")
    .replace(/\b[A-Za-z0-9+/]{128,}={0,2}\b/g, "[base64 redacted]")
    .replace(/[?&](?:token|sig|signature|key|auth)=[^&\s]+/gi, "?[redacted]")
    .slice(0, limit) : "";
}

export async function recordQueueEvent(input: Record<string, unknown>) {
  const type = safeText(input.type, 80);
  if (!SAFE_EVENT_TYPES.has(type)) throw new DataError(400, "INVALID_EVENT", "Unsupported queue event");
  const queueItemId = safeText(input.queueItemId, 100);
  const d1 = getD1();
  const item = await d1.prepare("SELECT id, project_id AS projectId, provider, status FROM queue_items WHERE id = ? LIMIT 1")
    .bind(queueItemId).first<{ id: string; projectId: string; provider: string; status: string }>();
  if (!item) throw new DataError(404, "QUEUE_ITEM_NOT_FOUND", "Queue item not found");
  const now = new Date().toISOString();
  const sceneId = safeText(input.sceneId, 100);
  const scene = sceneId ? await d1.prepare("SELECT id FROM scenes WHERE id = ? AND project_id = ? LIMIT 1")
    .bind(sceneId, item.projectId).first<{ id: string }>() : null;
  if (sceneId && !scene) throw new DataError(404, "SCENE_NOT_FOUND", "Scene not found");
  const media = (input.media && typeof input.media === "object" ? input.media : {}) as Record<string, unknown>;
  const mediaId = safeText(media.mediaId, 200);
  const projectId = safeText(media.projectId, 200);
  const workflowId = safeText(media.workflowId, 200);
  const localUrl = safeText(media.localUrl, 500);
  const videoModel = normalizeVideoModelKey(safeText(media.videoModel || input.videoModel, 100));
  const durationSeconds = Number(media.durationSeconds || input.durationSeconds) || undefined;
  if (type === "scene.video.completed" || type === "queue.completed") {
    const fixedDuration = videoModel === "grok_imagine_10s"
      ? 10
      : (VIDEO_MODEL_DURATIONS as Record<string, number>)[videoModel] || 0;
    const sceneCount = type === "queue.completed" ? Number(input.sceneCount) : 1;
    if (!fixedDuration || !Number.isInteger(sceneCount) || sceneCount < 1 || !Number.isFinite(durationSeconds) || Number(durationSeconds) <= 0) {
      throw new DataError(400, "VIDEO_DURATION_INVALID", "Completed video metadata requires a playable non-zero actual duration");
    }
  }
  const metadata = Object.fromEntries(Object.entries({
    stage: type,
    sourceImageUrl: safeText(media.sourceImageUrl || (type === "scene.image.completed" ? localUrl : ""), 500),
    characterOutputUrl: safeText(media.characterOutputUrl || (type === "character.completed" ? localUrl : ""), 500),
    characterGeneratedMediaId: safeText(media.characterGeneratedMediaId || (type === "character.completed" ? mediaId : ""), 200),
    characterAcceptedMediaId: safeText(media.characterAcceptedMediaId || (type === "character.accepted" ? mediaId : ""), 200),
    characterProjectId: safeText(media.characterProjectId || (["character.accepted", "character.completed"].includes(type) ? projectId : ""), 200),
    characterSeed: Number.isInteger(Number(media.characterSeed ?? media.seed)) ? Number(media.characterSeed ?? media.seed) : undefined,
    imageMediaId: safeText(media.imageMediaId || (["scene.image.accepted", "scene.image.completed"].includes(type) ? mediaId : ""), 200),
    flowProjectId: projectId,
    videoMediaId: safeText(media.videoMediaId || (type === "scene.video.completed" ? mediaId : ""), 200),
    workflowId,
    pendingMediaName: safeText(media.pendingMediaName, 300),
    batchId: safeText(media.batchId, 200),
    seed: Number.isInteger(Number(media.seed)) ? Number(media.seed) : undefined,
    startImageMediaId: safeText(media.startImageMediaId, 200),
    videoGenerationMode: safeText(media.videoGenerationMode, 100),
    referenceImageIds: Array.isArray(media.referenceImageIds)
      ? media.referenceImageIds.map((value) => safeText(value, 200)).filter(Boolean).slice(0, 4)
      : undefined,
    width: Number(media.width) || undefined,
    height: Number(media.height) || undefined,
    characterMediaId: safeText(media.characterMediaId, 200),
    videoModel,
    durationSeconds,
    actualDurationSeconds: Number.isFinite(Number(media.actualDurationSeconds)) ? Number(media.actualDurationSeconds) : undefined,
    expectedDurationSeconds: Number.isFinite(Number(media.expectedDurationSeconds)) ? Number(media.expectedDurationSeconds) : undefined,
    modelDurationSeconds: Number.isFinite(Number(media.modelDurationSeconds)) ? Number(media.modelDurationSeconds) : undefined,
    sceneVideoMediaIds: Array.isArray(media.sceneVideoMediaIds)
      ? media.sceneVideoMediaIds.map((value) => safeText(value, 200)).filter(Boolean).slice(0, 12)
      : undefined,
    generatedVideoPrompt: safeText(media.generatedVideoPrompt, 8_000),
    generatedSpeech: safeText(media.generatedSpeech, 1_500),
    promptProvider: safeText(media.promptProvider, 80),
    promptModel: safeText(media.promptModel, 120),
    providerAttempt: Number.isInteger(Number(media.providerAttempt)) ? Number(media.providerAttempt) : undefined,
    nextProviderAttempt: Number.isInteger(Number(media.nextProviderAttempt)) ? Number(media.nextProviderAttempt) : undefined,
    maxProviderAttempts: Number.isInteger(Number(media.maxProviderAttempts)) ? Number(media.maxProviderAttempts) : undefined,
    retryReason: safeText(media.retryReason, 500),
    // Which step triggered this room, and which room it replaced — only meaningful on
    // flow.project.created, but harmless (dropped by the filter below) on every other event.
    reason: safeText(media.reason, 120),
    fallbackOf: safeText(media.fallbackOf, 200),
  }).filter(([, value]) => value !== "" && value !== undefined));

  if (type === "flow.project.created") {
    const flowProjectId = safeText(media.projectId, 200);
    if (!flowProjectId || flowProjectId === item.projectId) {
      throw new DataError(400, "INVALID_FLOW_PROJECT_ID", "Flow Project UUID must be separate from App Project ID");
    }
    const queue = await d1.prepare("SELECT snapshot_json AS snapshotJson FROM queue_items WHERE id=?")
      .bind(queueItemId).first<{ snapshotJson: string }>();
    let snapshot: Record<string, unknown> = {};
    try { snapshot = JSON.parse(queue?.snapshotJson || "{}"); } catch { snapshot = {}; }
    const runtime = snapshot.runtime && typeof snapshot.runtime === "object" ? snapshot.runtime as Record<string, unknown> : {};
    // A Blue Viral project can now span more than one Flow room (automatic fallback after
    // repeated failures in the current room) — keep the full history, not just the latest.
    const priorFlowProjectIds = Array.isArray(runtime.flowProjectIds)
      ? runtime.flowProjectIds.filter((value): value is string => typeof value === "string" && value.length > 0)
      : (typeof runtime.flowProjectId === "string" && runtime.flowProjectId ? [runtime.flowProjectId] : []);
    const flowProjectIds = priorFlowProjectIds.includes(flowProjectId)
      ? priorFlowProjectIds
      : [...priorFlowProjectIds, flowProjectId];
    await d1.prepare("UPDATE queue_items SET snapshot_json=?, updated_at=? WHERE id=?")
      .bind(JSON.stringify({ ...snapshot, runtime: { ...runtime, flowProjectId, flowProjectIds } }), now, queueItemId).run();
  }

  if (type === "queue.merge.completed") {
    const expectedDurationSeconds = Number(media.expectedDurationSeconds);
    const actualDurationSeconds = Number(media.actualDurationSeconds);
    const sceneVideoMediaIds = Array.isArray(media.sceneVideoMediaIds)
      ? media.sceneVideoMediaIds.map((value) => safeText(value, 200)).filter(Boolean)
      : [];
    if (!localUrl || !videoModel || !Number.isFinite(actualDurationSeconds)
      || actualDurationSeconds <= 0 || !Number.isFinite(expectedDurationSeconds) || expectedDurationSeconds <= 0
      || sceneVideoMediaIds.length < 2) {
      throw new DataError(400, "INVALID_MERGE_CHECKPOINT", "Local merge checkpoint is incomplete");
    }
    const queue = await d1.prepare("SELECT snapshot_json AS snapshotJson FROM queue_items WHERE id=?")
      .bind(queueItemId).first<{ snapshotJson: string }>();
    let snapshot: Record<string, unknown> = {};
    try { snapshot = JSON.parse(queue?.snapshotJson || "{}"); } catch { snapshot = {}; }
    const runtime = snapshot.runtime && typeof snapshot.runtime === "object" ? snapshot.runtime as Record<string, unknown> : {};
    await d1.prepare("UPDATE queue_items SET snapshot_json=?, updated_at=? WHERE id=?")
      .bind(JSON.stringify({ ...snapshot, runtime: { ...runtime, finalMerge: {
        localUrl, videoModel, expectedDurationSeconds, actualDurationSeconds, sceneVideoMediaIds,
      } } }), now, queueItemId).run();
  }

  if (type === "character.completed") {
    const characterSeed = Number(metadata.characterSeed);
    if (!localUrl || !mediaId || !projectId || projectId === item.projectId || !Number.isInteger(characterSeed)) {
      throw new DataError(400, "INVALID_CHARACTER_RESULT", "Generated character requires real media, output and Flow Project UUID");
    }
    const characterId = createId("chr");
    await d1.batch([
      d1.prepare("INSERT INTO characters (id, project_id, name, role, description, appearance_prompt, reference_asset_url, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM characters WHERE project_id=? AND reference_asset_url=?)")
        .bind(characterId, item.projectId, "Generated Project Character", "Main character", "Runtime-generated project character", safeText(input.characterPrompt, 2000), localUrl, now, now, item.projectId, localUrl),
      d1.prepare("UPDATE queue_items SET snapshot_json=json_set(snapshot_json, '$.runtime.flowProjectId', ?, '$.runtime.characterGeneratedMediaId', ?, '$.runtime.characterOutputUrl', ?, '$.runtime.characterProjectId', ?, '$.runtime.characterSeed', ?), updated_at=? WHERE id=?")
        .bind(projectId, mediaId, localUrl, projectId, characterSeed, now, queueItemId),
    ]);
  }

  if (type === "character.accepted") {
    const characterSeed = Number(metadata.characterSeed);
    if (!mediaId || !projectId || !Number.isInteger(characterSeed)) throw new DataError(400, "INVALID_CHARACTER_CHECKPOINT", "Accepted Character checkpoint requires mediaId, Flow Project UUID and deterministic seed");
    await d1.prepare("UPDATE queue_items SET snapshot_json=json_set(snapshot_json, '$.runtime.characterAcceptedMediaId', ?, '$.runtime.characterAcceptedProjectId', ?, '$.runtime.characterSeed', ?), updated_at=? WHERE id=?")
      .bind(mediaId, projectId, characterSeed, now, queueItemId).run();
  }

  if (type === "character.reference.completed") {
    const sourceImageUrl = safeText(media.sourceImageUrl, 500);
    if (!mediaId || !projectId || projectId === item.projectId || !sourceImageUrl) {
      throw new DataError(400, "INVALID_CHARACTER_REFERENCE", "Uploaded Character reference requires mediaId, source and Flow Project UUID");
    }
    await d1.prepare(
      "UPDATE queue_items SET snapshot_json=json_set(snapshot_json, '$.runtime.characterMediaId', ?, '$.runtime.characterMediaProjectId', ?, '$.runtime.characterReferenceSourceUrl', ?), updated_at=? WHERE id=?",
    ).bind(mediaId, projectId, sourceImageUrl, now, queueItemId).run();
  }

  if (type.startsWith("scene.") && sceneId) {
    const current = await d1.prepare("SELECT id, metadata_json AS metadataJson FROM results WHERE queue_item_id = ? AND scene_id = ? LIMIT 1")
      .bind(queueItemId, sceneId).first<{ id: string; metadataJson: string }>();
    let prior: Record<string, unknown> = {};
    try { prior = JSON.parse(current?.metadataJson || "{}"); } catch { prior = {}; }
    const nextMetadata = JSON.stringify({ ...prior, ...metadata });
    // Abra-only: a scene whose video Flow already billed but that we could never download
    // (bridge/flow-engine.mjs: ABRA_ARTIFACT_UNRECOVERABLE) is deliberately skipped rather
    // than retried into infinity — record it as a terminal failure (reusing the existing
    // 'failed' status, no schema change needed there) instead of leaving it "processing"
    // forever.
    const isSkipped = type === "scene.video.skipped";
    const resultStatus = type === "scene.video.completed" ? "completed" : isSkipped ? "failed" : "processing";
    const skipErrorMessage = isSkipped ? (safeText(input.error, 500) || "Scene video skipped after repeated download failures") : null;
    if (current) {
      await d1.prepare(
        "UPDATE results SET status = ?, output_url = COALESCE(?, output_url), duration_seconds = COALESCE(?, duration_seconds), metadata_json = ?, error_message = ?, updated_at = ? WHERE id = ?",
      ).bind(resultStatus, type === "scene.video.completed" ? localUrl : null,
        type === "scene.video.completed" ? durationSeconds : null, nextMetadata, skipErrorMessage, now, current.id).run();
    } else {
      await d1.prepare(
        "INSERT INTO results (id, project_id, scene_id, queue_item_id, provider, status, output_url, duration_seconds, metadata_json, error_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(createId("res"), item.projectId, sceneId, queueItemId, item.provider,
        resultStatus, type === "scene.video.completed" ? localUrl : null,
        durationSeconds || 8, nextMetadata, skipErrorMessage, now, now).run();
    }
    await d1.prepare("UPDATE scenes SET status = ?, updated_at = ? WHERE id = ?")
      .bind(resultStatus, now, sceneId).run();
    // scene.prompt.generated carries the API-assisted dialogue (media.generatedSpeech) that
    // project-runner.mjs actually used for the video — previously this was only logged
    // (recordGenerationLog below) and never written back to scenes.narrative, so the
    // AI-enhanced script never reached anywhere the user could actually read it (e.g. the
    // dialogue textareas in create-project-client.tsx, which reads scene.narrative straight
    // from this table). Writing it here makes API-assisted mode visibly differ from
    // local-template mode instead of silently discarding the API's output.
    if (type === "scene.prompt.generated" && metadata.generatedSpeech) {
      await d1.prepare("UPDATE scenes SET narrative = ?, updated_at = ? WHERE id = ?")
        .bind(metadata.generatedSpeech, now, sceneId).run();
    }
  }

  // Surfaces "how many scene videos have actually been saved so far" right in the log line,
  // computed from the same write above rather than trusted from the caller — so it reflects
  // what's really in `results`, including after a retry/room-switch re-saves the same scene.
  let sceneVideoSavedMessage: string | undefined;
  if (type === "scene.video.completed") {
    const [savedRow, totalRow] = await Promise.all([
      d1.prepare("SELECT COUNT(*) AS savedCount FROM results WHERE queue_item_id = ? AND scene_id IS NOT NULL AND status = 'completed'")
        .bind(queueItemId).first<{ savedCount: number }>(),
      d1.prepare("SELECT COUNT(*) AS totalScenes FROM scenes WHERE project_id = ?")
        .bind(item.projectId).first<{ totalScenes: number }>(),
    ]);
    const savedCount = Number(savedRow?.savedCount || 0);
    const totalScenes = Number(totalRow?.totalScenes || 0);
    sceneVideoSavedMessage = totalScenes > 0
      ? `เก็บวิดีโอฉากที่ ${savedCount}/${totalScenes} แล้ว`
      : `เก็บวิดีโอฉากที่ ${savedCount} แล้ว`;
  }

  if (type === "queue.completed") {
    if (!localUrl) throw new DataError(400, "FINAL_OUTPUT_REQUIRED", "Completed queue requires a real local output URL");
    await d1.batch([
      d1.prepare("UPDATE queue_items SET status='completed', completed_at=?, updated_at=?, error_message=NULL WHERE id=?").bind(now, now, queueItemId),
      d1.prepare("UPDATE projects SET status='completed', updated_at=? WHERE id=?").bind(now, item.projectId),
      d1.prepare("INSERT INTO results (id, project_id, scene_id, queue_item_id, provider, status, output_url, duration_seconds, metadata_json, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, 'completed', ?, ?, ?, ?, ?)")
        .bind(createId("res"), item.projectId, queueItemId, item.provider, localUrl, durationSeconds,
          JSON.stringify({
            stage: type,
            sceneCount: Number(input.sceneCount) || 1,
            videoModel,
            durationSeconds,
            actualDurationSeconds: Number.isFinite(Number(media.actualDurationSeconds)) ? Number(media.actualDurationSeconds) : durationSeconds,
            expectedDurationSeconds: Number.isFinite(Number(media.expectedDurationSeconds)) ? Number(media.expectedDurationSeconds) : undefined,
            modelDurationSeconds: Number.isFinite(Number(media.modelDurationSeconds)) ? Number(media.modelDurationSeconds) : undefined,
            sceneVideoMediaIds: Array.isArray(media.sceneVideoMediaIds)
              ? media.sceneVideoMediaIds.map((value) => safeText(value, 200)).filter(Boolean).slice(0, 12)
              : undefined,
          }), now, now),
    ]);
  } else if (type === "queue.failed" || type === "queue.stopped") {
    const status = type === "queue.stopped" ? "stopped" : "failed";
    let message = safeText(input.error, 500) || (status === "failed" ? "Queue runner failed" : "Queue runner stopped");
    const queue = await d1.prepare("SELECT snapshot_json AS snapshotJson FROM queue_items WHERE id=?").bind(queueItemId)
      .first<{ snapshotJson: string }>();
    let snapshot: Record<string, unknown> = {};
    try { snapshot = JSON.parse(queue?.snapshotJson || "{}"); } catch { snapshot = {}; }
    const runtime = snapshot.runtime && typeof snapshot.runtime === "object" ? snapshot.runtime as Record<string, unknown> : {};
    const failedStep = safeText(input.step, 120) || "runner.unknown";
    const blockedRetrySteps = runtime.blockedRetrySteps && typeof runtime.blockedRetrySteps === "object" ? runtime.blockedRetrySteps as Record<string, unknown> : {};
    if (/provider resubmit is blocked/i.test(message)) blockedRetrySteps[failedStep] = true;
    const retryCounts = runtime.retryCounts && typeof runtime.retryCounts === "object" ? runtime.retryCounts as Record<string, unknown> : {};
    if (status === "failed" && Number(retryCounts[failedStep] || 0) >= MAX_RETRIES_PER_STEP) {
      message = `${message} — Retry limit reached (${MAX_RETRIES_PER_STEP}/${MAX_RETRIES_PER_STEP})`;
    }
    const retryTimeline = Array.isArray(runtime.retryTimeline) ? runtime.retryTimeline.slice(-99) : [];
    retryTimeline.push({ at: now, event: status, step: failedStep, error: message });
    const nextSnapshot = JSON.stringify({ ...snapshot, runtime: { ...runtime, lastFailedStep: failedStep, blockedRetrySteps, retryTimeline } });
    await d1.batch([
      d1.prepare("UPDATE queue_items SET status=?, error_message=?, stopped_at=?, snapshot_json=?, updated_at=? WHERE id=?").bind(status, message, status === "stopped" ? now : null, nextSnapshot, now, queueItemId),
      d1.prepare("UPDATE projects SET status=?, updated_at=? WHERE id=?").bind(status, now, item.projectId),
      d1.prepare("UPDATE scenes SET status='failed', updated_at=? WHERE project_id=? AND status='processing'").bind(now, item.projectId),
      d1.prepare(
        `UPDATE results
            SET status='failed', error_message=?, updated_at=?
          WHERE queue_item_id=? AND status IN ('pending', 'processing')`,
      ).bind(message, now, queueItemId),
    ]);
  }
  await recordGenerationLog({
    type, queueItemId, projectId: item.projectId, sceneId: sceneId || undefined, metadata,
    error: safeText(input.error, 500) || undefined, step: safeText(input.step, 120) || undefined,
    messageOverride: sceneVideoSavedMessage,
  });
  return { type, queueItemId, recordedAt: now };
}

export async function listResults() {
  const d1 = getD1();
  const rows = await d1
    .prepare(
      `SELECT r.id, r.project_id AS projectId, r.scene_id AS sceneId,
              r.queue_item_id AS queueItemId, r.provider,
              CASE
                WHEN q.status IN ('failed', 'stopped') AND r.status IN ('pending', 'processing') THEN 'failed'
                ELSE r.status
              END AS status,
              r.output_url AS outputUrl, r.duration_seconds AS durationSeconds,
              r.metadata_json AS metadataJson,
              q.snapshot_json AS queueSnapshotJson,
              p.video_model AS projectVideoModel,
              p.scene_duration_sec AS projectSceneDurationSec,
              p.scene_count AS projectSceneCount,
              CASE
                WHEN q.status IN ('failed', 'stopped') AND r.status IN ('pending', 'processing')
                  THEN COALESCE(r.error_message, q.error_message, 'Queue runner stopped before the result completed')
                ELSE r.error_message
              END AS errorMessage,
              q.status AS queueStatus,
              r.created_at AS createdAt, r.updated_at AS updatedAt,
              p.title AS projectTitle,
              p.career AS projectCareer,
              p.summary AS projectSummary
       FROM results r
       JOIN projects p ON p.id = r.project_id
       LEFT JOIN queue_items q ON q.id = r.queue_item_id
       ORDER BY r.created_at DESC`,
    )
    .all<Record<string, unknown>>();
  const serialized = rows.results.map((row) => {
    const metadata = parseResultJson(row.metadataJson);
    const queueSnapshot = parseResultJson(row.queueSnapshotJson);
    const snapshotProject = queueSnapshot.project && typeof queueSnapshot.project === "object"
      ? queueSnapshot.project as Record<string, unknown>
      : {};
    const sceneCountCandidates = [
      metadata.sceneCount,
      queueSnapshot.sceneCount,
      snapshotProject.sceneCount,
      row.projectSceneCount,
    ].map(Number);
    const sceneCount = sceneCountCandidates.find((value) => Number.isInteger(value) && value > 0) || 1;
    const actualDurationSeconds = Number(metadata.actualDurationSeconds);
    const durationSeconds = Number.isFinite(actualDurationSeconds) && actualDurationSeconds > 0
      ? actualDurationSeconds
      : row.durationSeconds;
    const settings = resolveResultVideoSettings({
      provider: row.provider,
      metadata,
      queueSnapshot,
      projectVideoModel: row.projectVideoModel,
      projectSceneDurationSec: row.projectSceneDurationSec,
    });
    const publicRow = { ...row };
    delete publicRow.metadataJson;
    delete publicRow.queueSnapshotJson;
    delete publicRow.projectVideoModel;
    delete publicRow.projectSceneDurationSec;
    delete publicRow.projectSceneCount;
    // A project's gender is NOT a column on `projects` - it is one field inside the draft's
    // content_json (see createProject's `setup` object), which the queue snapshot carries along
    // as snapshot.draft.contentJson. Selecting it as `p.gender` made the whole query fail with
    // "no such column", which took out /api/results and with it the Dashboard and the ADB
    // page's media library.
    //
    // Exposed as "gender" so it lines up with the Bridge's Final-video-log rows, which the
    // /api/results route merges into this same list under that name. Two different key names
    // for the same fact would leave the consumer guessing which source a row came from.
    const snapshotDraft = queueSnapshot.draft && typeof queueSnapshot.draft === "object"
      ? queueSnapshot.draft as Record<string, unknown>
      : {};
    let draftContent: Record<string, unknown> = {};
    try { draftContent = JSON.parse(String(snapshotDraft.contentJson || "{}")) as Record<string, unknown>; } catch { draftContent = {}; }
    const rawGender = snapshotProject.gender ?? draftContent.gender;
    const gender = rawGender === "male" || rawGender === "female" ? rawGender : "";
    return { ...publicRow, ...settings, gender, durationSeconds, sceneCount, metadata };
  });
  return selectTopLevelResults(serialized);
}

export async function deleteResult(id: string) {
  const d1 = getD1();
  const result = await d1
    .prepare("DELETE FROM results WHERE id = ? RETURNING id, queue_item_id AS queueItemId")
    .bind(id)
    .first<{ id: string; queueItemId: string | null }>();
  if (!result) throw new DataError(404, "RESULT_NOT_FOUND", "Result not found");
  return result;
}

export async function markResultPosted(id: string) {
  const d1 = getD1();
  const now = new Date().toISOString();
  const result = await d1
    .prepare(
      "UPDATE results SET metadata_json = json_set(metadata_json, '$.tiktokPosted', json('true'), '$.tiktokPostedAt', ?), updated_at = ? WHERE id = ? RETURNING id",
    )
    .bind(now, now, id)
    .first<{ id: string }>();
  if (!result) throw new DataError(404, "RESULT_NOT_FOUND", "Result not found");
  return result;
}

export async function deletePostedResults() {
  const d1 = getD1();
  const rows = await d1
    .prepare("DELETE FROM results WHERE json_extract(metadata_json, '$.tiktokPosted') = 1 RETURNING id, queue_item_id AS queueItemId")
    .all<{ id: string; queueItemId: string | null }>();
  return {
    deletedIds: rows.results.map((row) => row.id),
    deletedQueueItemIds: rows.results.map((row) => row.queueItemId).filter((value): value is string => Boolean(value)),
  };
}
