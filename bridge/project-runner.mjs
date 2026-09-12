import { createFlowProject, generateFlowMedia, mergeSceneVideos, uploadFlowReference, validateVideoFile, cleanError } from "./flow-engine.mjs";
import fs from "node:fs";
import path from "node:path";
import { assertStoryboardVideoCompatibility, isReferenceToVideoModel, resolveVideoConfig } from "../lib/pipeline/video-models.js";
import { generateGrokMedia } from "./grok-engine.mjs";
import { generateVideoPrompt } from "./video-prompt-generator.mjs";
import { generateStoryPlan } from "./content-assistant.mjs";
import { getCharacterLog } from "./character-log-store.mjs";
import { promoteSceneVideoToFinal, recordFinalVideoLog } from "./final-video-log-store.mjs";
import { injectVideoVoicePrompt } from "../lib/pipeline/character-voice.mjs";
import { FLOW_IMAGE_MODEL } from "../lib/pipeline/flow-image-model.js";
import { MAX_RETRIES_PER_STEP } from "../lib/pipeline/retry-policy.mjs";

const active = new Map();
const EVENT_RETRY_ATTEMPTS = 3;
const EVENT_RETRY_DELAY_MS = 1_000;
const STORYBOARD_GENERATION_ATTEMPTS = 3;
// Automatic in-run resilience layered *under* the existing manual Dashboard "Retry" button
// (lib/data/queue.ts: retryQueueItems), not a replacement for it: a step is retried in place
// up to MAX_RETRIES_PER_STEP times, then — if it's still failing, or the current room has an
// accepted-but-unresubmittable checkpoint — a brand-new Flow project ("room") is opened and
// the last successfully-generated artifact (character or storyboard image) is re-uploaded into
// it via uploadFlowReference, so generation can continue instead of failing the whole run. If
// a step may open up to MAX_FLOW_ROOMS_PER_STEP fallback rooms, after which it fails with
// FLOW_ROOM_LIMIT_REACHED instead of retrying for as long as the run stays alive.
// How many fresh Flow rooms one step may open before it gives up. Opening a new room is the
// recovery that actually works when a room goes bad, but it was previously uncapped: a step
// that could never succeed (a permanently rejected prompt, an account out of credit) would
// open rooms forever and the run would only ever end by being stopped by hand.
//
// 10, lowered from 30 by request. Each room also costs a 4-8s creation gap on top of its ten
// in-room attempts, so 30 let one hopeless step run for a very long time before admitting it;
// a step that has failed in ten separate rooms is not going to succeed in an eleventh.
const MAX_FLOW_ROOMS_PER_STEP = 10;
const STEP_RETRY_DELAY_MS = 2_000;
const STORYBOARD_RETRY_DELAY_MS = 1_500;
// The owner-approved reference implementation (AutoGT Pro, C:\Users\Blue\Documents\AutoGT Pro
// — see docs/autogt-flow-mapping.md) starts every runnable job together: its
// runFlowQueueProcess() launches all of them concurrently in one go, no per-job start delay
// and no concurrency cap at all, and each job opens its own Flow project immediately at
// start. Blue Viral matches that (start every claimed item right away, no artificial gap)
// but keeps its own explicit product requirement of a hard concurrency cap
// (RUNNER_MAX_CONCURRENCY) that AutoGT Pro doesn't have. Two named presets so a stagger
// stays reachable without touching code if it's ever needed again: set
// BLUE_VIRAL_ANTI_BOT_TIMING_PROFILE=blueviral for a flat 8s stagger. Either preset's fields
// can still be overridden individually via BLUE_VIRAL_RUNNER_START_STAGGER_MIN_MS / _MAX_MS.
const ANTI_BOT_TIMING_PROFILES = {
  blueviral: { staggerMinMs: 8_000, staggerMaxMs: 8_000 },
  bkode: { staggerMinMs: 0, staggerMaxMs: 0 },
};
const ANTI_BOT_TIMING_PROFILE = ANTI_BOT_TIMING_PROFILES[process.env.BLUE_VIRAL_ANTI_BOT_TIMING_PROFILE]
  || ANTI_BOT_TIMING_PROFILES.bkode;
const RUNNER_MAX_CONCURRENCY = Math.max(1, Number(process.env.BLUE_VIRAL_RUNNER_MAX_CONCURRENCY) || 10);
const RUNNER_START_STAGGER_MIN_MS = Number(process.env.BLUE_VIRAL_RUNNER_START_STAGGER_MIN_MS)
  || ANTI_BOT_TIMING_PROFILE.staggerMinMs;
const RUNNER_START_STAGGER_MAX_MS = Math.max(
  RUNNER_START_STAGGER_MIN_MS,
  Number(process.env.BLUE_VIRAL_RUNNER_START_STAGGER_MAX_MS) || ANTI_BOT_TIMING_PROFILE.staggerMaxMs,
);
let activeRunnerSlots = 0;
let lastSlotGrantedAt = 0;
const runnersWaitingForSlot = [];

// The stagger gap is applied here, between successive slot grants, rather
// than as a batch of setTimeouts computed once when a run starts. That
// bounds the wait for the Nth queued item to roughly ceil(N / concurrency)
// real job durations instead of N full gaps — a 9-item batch used to leave
// the last item waiting nearly an hour before it even attempted to start.
// It also makes a still-waiting item immediately abort-responsive: Stop
// removes it from this queue and resolves it right away instead of a
// pending timer silently ignoring the abort until it eventually fired.
function pumpRunnerSlotQueue() {
  if (activeRunnerSlots >= RUNNER_MAX_CONCURRENCY || runnersWaitingForSlot.length === 0) return;
  const waiter = runnersWaitingForSlot[0];
  if (waiter.dueAt === undefined) {
    waiter.dueAt = lastSlotGrantedAt === 0
      ? Date.now()
      : lastSlotGrantedAt + RUNNER_START_STAGGER_MIN_MS + Math.random() * (RUNNER_START_STAGGER_MAX_MS - RUNNER_START_STAGGER_MIN_MS);
  }
  const remaining = waiter.dueAt - Date.now();
  if (remaining <= 0) {
    runnersWaitingForSlot.shift();
    activeRunnerSlots += 1;
    lastSlotGrantedAt = Date.now();
    waiter.settle(true);
    pumpRunnerSlotQueue();
    return;
  }
  if (waiter.timer) return;
  waiter.timer = setTimeout(() => { waiter.timer = null; pumpRunnerSlotQueue(); }, remaining);
  waiter.timer.unref?.();
}

// Resolves once a slot is actually granted (true) or the signal aborts while
// still waiting (false) — callers must not release a slot they were never
// granted.
function acquireRunnerSlot(signal) {
  return new Promise((resolve) => {
    let settled = false;
    const waiter = {
      timer: null,
      dueAt: undefined,
      settle(granted) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (waiter.timer) clearTimeout(waiter.timer);
        resolve(granted);
      },
    };
    function onAbort() {
      const index = runnersWaitingForSlot.indexOf(waiter);
      if (index !== -1) runnersWaitingForSlot.splice(index, 1);
      waiter.settle(false);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    runnersWaitingForSlot.push(waiter);
    pumpRunnerSlotQueue();
  });
}

function releaseRunnerSlot() {
  activeRunnerSlots = Math.max(0, activeRunnerSlots - 1);
  pumpRunnerSlotQueue();
}

async function appApi(baseUrl, pathname, payload, signal) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const envelope = await response.json().catch(() => null);
  if (!response.ok || envelope?.ok !== true) throw new Error(envelope?.error?.message || `App API ${pathname} failed (HTTP ${response.status})`);
  return envelope.data;
}

function waitForAppEventRetry(signal, milliseconds) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Queue runner stopped"));
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("Queue runner stopped"));
    }, { once: true });
  });
}

function isTransientAppEventFailure(error) {
  const message = String(error?.message || error || "");
  return /fetch failed|network|timeout|timed out|HTTP 5\d\d/i.test(message);
}

async function event(context, payload) {
  let failure;
  for (let attempt = 1; attempt <= EVENT_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await appApi(context.appBaseUrl, "/api/queue/events", { queueItemId: context.queueItemId, ...payload }, context.signal);
    } catch (error) {
      failure = error;
      if (!isTransientAppEventFailure(error) || attempt === EVENT_RETRY_ATTEMPTS) throw error;
      await waitForAppEventRetry(context.signal, EVENT_RETRY_DELAY_MS * attempt);
    }
  }
  throw failure;
}

async function generateStoryboardMedia(input, context, sceneId) {
  let lastError;
  for (let attempt = 1; attempt <= STORYBOARD_GENERATION_ATTEMPTS; attempt += 1) {
    try {
      return await generateFlowMedia({ ...input, allowUncheckpointedImageResubmit: true }, context);
    } catch (error) {
      lastError = error;
      const mayResubmit = error?.code === "FLOW_STORYBOARD_NO_RESULT"
        && error?.storyboardResubmitAllowed === true;
      if (!mayResubmit || context.signal.aborted) throw error;
      if (attempt === STORYBOARD_GENERATION_ATTEMPTS) {
        const exhausted = new Error(`Storyboard generation returned no result after ${STORYBOARD_GENERATION_ATTEMPTS} attempts: ${cleanError(error)}`);
        exhausted.code = "FLOW_STORYBOARD_ATTEMPTS_EXHAUSTED";
        throw exhausted;
      }
      await event(context, {
        type: "scene.image.retrying",
        sceneId,
        media: {
          providerAttempt: attempt,
          nextProviderAttempt: attempt + 1,
          maxProviderAttempts: STORYBOARD_GENERATION_ATTEMPTS,
          retryReason: cleanError(error),
        },
      });
      await waitForAppEventRetry(context.signal, STORYBOARD_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError;
}

// Opens a brand-new Flow project ("room"), records it (extends the existing
// flow.project.created handling in lib/data/execution.ts, which appends to
// runtime.flowProjectIds — no new event type, no D1 migration), and returns its id.
// event() itself already retries transient App-API failures, so a thrown error here means
// creating the room (or persisting that it was created) genuinely failed.
async function openNewFlowRoom(context, plan, stepKey, previousFlowProjectId) {
  context.currentStep = `${stepKey}.new-room`;
  const created = await createFlowProject(context, plan.title);
  await event(context, {
    type: "flow.project.created",
    media: { projectId: created.projectId, reason: stepKey, fallbackOf: previousFlowProjectId || "" },
  });
  const priorIds = Array.isArray(plan.runtime?.flowProjectIds) && plan.runtime.flowProjectIds.length
    ? plan.runtime.flowProjectIds
    : (previousFlowProjectId ? [previousFlowProjectId] : []);
  plan.runtime = { ...(plan.runtime || {}), flowProjectId: created.projectId, flowProjectIds: [...priorIds, created.projectId] };
  console.log(`[project-runner] queueItemId=${context.queueItemId} step=${stepKey} opened new Flow room ${created.projectId} (was ${previousFlowProjectId || "none"})`);
  return created.projectId;
}

// Runs one generation step with automatic resilience: retries in place (same Flow room) up
// to MAX_RETRIES_PER_STEP times, then opens a new room (up to MAX_FLOW_ROOMS_PER_STEP) and re-uploads
// the given upstream artifact into it so the step can continue from there instead of failing
// the whole run. This sits *above* generateStoryboardMedia's own narrower
// no-result retry and generateFlowMedia's inline captcha/session recovery — it only engages
// once those have already given up.
//
// roomRef: { id: <active Flow project id> } — mutated in place when a new room opens, so the
//   caller's own `flowProjectId` local variable can be resynced after the call returns.
// carryForward: { url: <downloaded output URL to re-upload>, label: <for logs> } | null —
//   null for the Character step (nothing upstream to carry forward).
// attempt(activeFlowProjectId, freshMediaId): performs one generation call. freshMediaId is
//   the new room-scoped mediaId for carryForward.url after a room switch, or null on the very
//   first attempt (the caller already has the original mediaId in its own closure then).
async function runStepWithAutoRecovery(context, plan, roomRef, stepKey, carryForward, attempt) {
  let attemptsInRoom = 0;
  let roomsOpened = 0;
  let freshMediaId = null;
  for (;;) {
    try {
      return await attempt(roomRef.id, freshMediaId);
    } catch (error) {
      if (context.signal.aborted) throw error;
      // Abra-only: Flow already billed this generation (see flow-engine.mjs), so retrying
      // in-room or opening a new room here would generate — and bill — it again. Let the
      // caller (the scene loop) decide to skip the scene instead of resubmitting.
      if (error?.code === "ABRA_ARTIFACT_UNRECOVERABLE") throw error;
      const blockedInRoom = /provider resubmit is blocked/i.test(String(error?.message || ""));
      if (!blockedInRoom && attemptsInRoom < MAX_RETRIES_PER_STEP - 1) {
        attemptsInRoom += 1;
        console.log(`[project-runner] queueItemId=${context.queueItemId} step=${stepKey} attempt ${attemptsInRoom}/${MAX_RETRIES_PER_STEP - 1} in room ${roomRef.id} failed: ${cleanError(error)} — retrying`);
        await waitForAppEventRetry(context.signal, STEP_RETRY_DELAY_MS * attemptsInRoom);
        continue;
      }
      // Room budget exhausted: surface the failure the last attempt actually produced rather
      // than a generic "gave up", so the queue item shows why it could not be recovered.
      if (roomsOpened >= MAX_FLOW_ROOMS_PER_STEP) {
        console.log(`[project-runner] queueItemId=${context.queueItemId} step=${stepKey} opened ${roomsOpened}/${MAX_FLOW_ROOMS_PER_STEP} Flow rooms without success — giving up`);
        const exhausted = new Error(`Flow room limit reached (${MAX_FLOW_ROOMS_PER_STEP}/${MAX_FLOW_ROOMS_PER_STEP}) for step ${stepKey}: ${cleanError(error)}`);
        exhausted.code = "FLOW_ROOM_LIMIT_REACHED";
        exhausted.cause = error;
        throw exhausted;
      }
      const previousRoomId = roomRef.id;
      roomRef.id = await openNewFlowRoom(context, plan, stepKey, previousRoomId);
      roomsOpened += 1;
      if (carryForward?.url) {
        const uploaded = await uploadFlowReference({ projectId: roomRef.id, referenceImage: carryForward.url }, context);
        freshMediaId = uploaded.mediaId;
        console.log(`[project-runner] queueItemId=${context.queueItemId} re-uploaded ${carryForward.label || "artifact"} into room ${roomRef.id} -> mediaId=${freshMediaId}`);
      }
      attemptsInRoom = 0;
    }
  }
}

async function sceneVideoPrompt(context, plan, scene, durationSeconds) {
  if (plan.videoPromptMode !== "api-assisted") {
    return injectVideoVoicePrompt(scene.videoPrompt, plan.characterVoice, scene.sceneNumber);
  }
  if (scene.recovery?.generatedVideoPrompt) {
    return injectVideoVoicePrompt(scene.recovery.generatedVideoPrompt, plan.characterVoice, scene.sceneNumber);
  }
  context.currentStep = `scene.${scene.sceneNumber}.prompt-generate-video`;
  const generated = await generateVideoPrompt({
    sceneNumber: scene.sceneNumber,
    sceneText: scene.sceneText,
    career: plan.career,
    tone: plan.tone,
    storyType: plan.storyType,
    summary: plan.summary,
    cinematicMood: plan.cinematicMood,
    customMood: plan.customMood,
    sceneCount: plan.sceneCount,
    characterDescription: plan.characterDescription,
    baseVideoPrompt: scene.videoPrompt,
    durationSeconds,
    videoProvider: plan.provider,
    characterVoice: plan.characterVoice,
  });
  await event(context, {
    type: "scene.prompt.generated",
    sceneId: scene.id,
    media: {
      generatedVideoPrompt: generated.prompt,
      generatedSpeech: generated.speech,
      promptProvider: generated.provider,
      promptModel: generated.model,
    },
  });
  return generated.prompt;
}

async function applyApiStoryPlan(context, plan) {
  if (plan.videoPromptMode !== "api-assisted") return;
  context.currentStep = "story.plan.api";
  const generated = await generateStoryPlan({
    title: plan.title,
    career: plan.career,
    tone: plan.tone,
    storyType: plan.storyType,
    summary: plan.summary,
    cinematicMood: plan.cinematicMood,
    customMood: plan.customMood,
    sceneCount: plan.sceneCount,
    durationSeconds: plan.durationSeconds,
  });
  plan.storyType = generated.storyFormat;
  plan.summary = generated.storySummary;
  plan.sceneInputs = generated.sceneDialogues;
  plan.scenes = plan.scenes.map((scene, index) => {
    const sceneText = generated.sceneStories[index];
    const dialogue = generated.sceneDialogues[index];
    const storyDirection = [
      `API STORY FORMAT: ${generated.storyFormat}`,
      `API STORY SUMMARY: ${generated.storySummary}`,
      `API SCENE ${index + 1}: ${sceneText}`,
      `API THAI DIALOGUE: “${dialogue}”`,
      `Honor the selected cinematic mood (${plan.cinematicMood || "ดราม่า"}) in composition, lighting, acting and pacing.`,
    ].join("\n");
    return {
      ...scene,
      sceneText,
      imagePrompt: `${scene.imagePrompt}\n${storyDirection}`,
      videoPrompt: `${scene.videoPrompt}\n${storyDirection}`,
    };
  });
  console.log(`[project-runner] queueItemId=${context.queueItemId} API story plan provider=${generated.provider} model=${generated.model} mood=${plan.cinematicMood}`);
}

async function runGrokPlan(context, plan) {
  if (plan.runtime?.grokWorkflowVersion !== 1) throw new Error("Grok Image-to-Video workflow contract is unavailable");
  if (!Array.isArray(plan.scenes) || plan.scenes.length === 0) throw new Error("Runtime plan did not contain a Grok scene");
  const imageProvider = plan.grokImageProvider === "google-flow" || plan.runtime?.grokImageProvider === "google-flow"
    ? "google-flow"
    : "grok";
  let flowProjectId = imageProvider === "google-flow"
    ? plan.scenes.map((scene) => scene.recovery?.flowProjectId).find(Boolean) || ""
    : "";
  const clips = [];
  for (const scene of plan.scenes) {
    if (context.signal.aborted) throw new Error("Queue runner stopped");
    const recoveredFile = localFileForUrl(scene.recovery?.outputUrl || "", context.mediaDir);
    let clip = scene.recovery?.videoMediaId && scene.recovery?.workflowId
      && scene.recovery?.videoModel === "grok_imagine_10s"
      && recoveredFile && fs.existsSync(recoveredFile)
      ? {
          mediaId: scene.recovery.videoMediaId,
          workflowId: scene.recovery.workflowId,
          localUrl: scene.recovery.outputUrl,
          localFile: recoveredFile,
          durationSeconds: validateVideoFile(recoveredFile, 10, `Recovered Grok Scene ${scene.sceneNumber}`),
          videoModel: "grok_imagine_10s",
          videoGenerationMode: "GROK_IMAGE_TO_VIDEO",
          referenceImageIds: [],
        }
      : null;
    if (!clip) {
      let sourceImage = null;
      if (imageProvider === "google-flow") {
        const recoveredImageFile = localFileForUrl(scene.recovery?.sourceImageUrl || "", context.mediaDir);
        if (!flowProjectId && scene.recovery?.flowProjectId) flowProjectId = scene.recovery.flowProjectId;
        const acceptedImageCheckpoint = scene.recovery?.imageMediaId && scene.recovery?.pendingMediaName
          && scene.recovery?.flowProjectId === flowProjectId
          ? scene.recovery
          : null;
        if (scene.recovery?.imageMediaId && scene.recovery?.flowProjectId && recoveredImageFile && fs.existsSync(recoveredImageFile)) {
          sourceImage = {
            mediaId: scene.recovery.imageMediaId,
            projectId: scene.recovery.flowProjectId,
            localUrl: scene.recovery.sourceImageUrl,
            localFile: recoveredImageFile,
          };
          flowProjectId = sourceImage.projectId;
        } else if (scene.recovery?.imageMediaId && !acceptedImageCheckpoint) {
          throw new Error(`Accepted Google Flow Image Scene ${scene.sceneNumber} requires reconciliation; provider resubmit is blocked`);
        }
        if (!sourceImage) {
          if (!flowProjectId) {
            context.currentStep = "grok.flow-image-project";
            const created = await createFlowProject(context, plan.title);
            flowProjectId = created.projectId;
          }
          context.currentStep = `scene.${scene.sceneNumber}.flow-image`;
          await event(context, { type: "scene.image.started", sceneId: scene.id });
          sourceImage = await generateStoryboardMedia({
            provider: "google-flow",
            mediaType: "image",
            prompt: scene.imagePrompt,
            projectId: flowProjectId,
            referenceImageIds: [],
            seed: scene.storyboardSeed,
            imageModel: FLOW_IMAGE_MODEL,
            acceptedCheckpoint: acceptedImageCheckpoint,
            onAccepted: (accepted) => event(context, {
              type: "scene.image.accepted",
              sceneId: scene.id,
              media: accepted,
            }),
            jobId: `${context.queueItemId}-scene-${scene.sceneNumber}-flow-image`,
          }, context, scene.id);
          await event(context, {
            type: "scene.image.completed",
            sceneId: scene.id,
            media: { ...sourceImage, sourceImageUrl: sourceImage.localUrl },
          });
        }
      }
      const generatedVideoPrompt = await sceneVideoPrompt(context, plan, scene, 10);
      context.currentStep = `scene.${scene.sceneNumber}.grok-image-video`;
      await event(context, { type: "scene.video.started", sceneId: scene.id });
      clip = await generateGrokMedia({
        imagePrompt: scene.imagePrompt,
        videoPrompt: generatedVideoPrompt,
        sourceImageFile: sourceImage?.localFile || "",
        jobId: `${context.queueItemId}-scene-${scene.sceneNumber}-grok`,
      }, context);
      await event(context, {
        type: "scene.video.completed",
        sceneId: scene.id,
        media: {
          ...clip,
          videoMediaId: clip.mediaId,
          videoModel: "grok_imagine_10s",
          expectedDurationSeconds: 10,
          modelDurationSeconds: 10,
          actualDurationSeconds: clip.durationSeconds,
          durationSeconds: clip.durationSeconds,
          sourceImageUrl: sourceImage?.localUrl || "",
          startImageMediaId: sourceImage?.mediaId || clip.referenceImageIds?.[0] || "",
        },
      });
    }
    clips.push({ ...clip, sceneNumber: scene.sceneNumber });
  }
  const actualClipDurations = clips.map((clip, index) => validateVideoFile(clip.localFile, 10, `Grok Scene ${index + 1}`));
  const probedDuration = actualClipDurations.reduce((sum, value) => sum + value, 0);
  const sceneVideoMediaIds = clips.map((clip) => clip.mediaId);
  context.currentStep = "final.merge";
  await event(context, { type: "queue.finalizing", sceneCount: clips.length });
  const final = clips.length === 1
    ? { ...promoteSceneVideoToFinal(context.mediaDir, context.mediaBaseUrl, context.queueItemId, clips[0]), expectedDurationSeconds: actualClipDurations[0] }
    : await mergeSceneVideos(clips, context.queueItemId, context.mediaDir, context.mediaBaseUrl, {
        videoModel: "grok_imagine_10s",
        sceneDurationSeconds: 10,
      });
  const actualDuration = validateVideoFile(final.localFile, probedDuration, "Final Grok video");
  recordFinalVideoLog(context.mediaDir, {
    localFile: final.localFile,
    queueItemId: context.queueItemId,
    projectId: plan.projectId,
    projectTitle: plan.title,
    provider: "grok",
    durationSeconds: actualDuration,
    sceneCount: clips.length,
    videoModel: "grok_imagine_10s",
    gender: plan.gender,
  });
  await event(context, {
    type: "queue.completed",
    sceneCount: clips.length,
    durationSeconds: actualDuration,
    videoModel: "grok_imagine_10s",
    media: {
      localUrl: final.localUrl,
      videoModel: "grok_imagine_10s",
      durationSeconds: actualDuration,
      expectedDurationSeconds: probedDuration,
      actualDurationSeconds: actualDuration,
      modelDurationSeconds: clips.length * 10,
      sceneVideoMediaIds,
    },
  });
  context.result = {
    outputUrl: final.localUrl,
    sceneCount: clips.length,
    provider: "grok",
    grokImageProvider: imageProvider,
    videoModel: "grok_imagine_10s",
    durationSeconds: actualDuration,
    actualDurationSeconds: actualDuration,
  };
}

async function run(context) {
  const acquired = await acquireRunnerSlot(context.signal);
  try {
    if (context.signal.aborted) throw new Error("Queue runner stopped");
    const { plan } = await appApi(context.appBaseUrl, "/api/queue/plan", { queueItemId: context.queueItemId }, context.signal);
    const characterLog = plan.characterId ? getCharacterLog(plan.characterId) : null;
    if (characterLog?.voice) plan.characterVoice = characterLog.voice;
    await applyApiStoryPlan(context, plan);
    if (plan.provider === "grok") {
      await runGrokPlan(context, plan);
      context.state = "completed";
      return;
    }
    const videoConfig = resolveVideoConfig(plan);
    assertStoryboardVideoCompatibility(videoConfig);
    const isAbraModel = isReferenceToVideoModel(videoConfig.videoModel);
    // Trace which model this project actually resolved to and runs with — the UI lets the
    // user pick from several models (Omni Flash / Veo 3.1 Lite / Veo 3.1 Lite free); this
    // makes that selection auditable from the bridge console instead of only inferable from
    // Dashboard state.
    console.log(`[project-runner] queueItemId=${context.queueItemId} provider=${plan.provider} resolved videoModel=${videoConfig.videoModel} durationSeconds=${videoConfig.durationSeconds} isAbraModel=${isAbraModel}`);
    if (!Array.isArray(plan?.scenes) || plan.scenes.length === 0) throw new Error("Runtime plan did not contain a scene");
    if (plan.provider !== "google-flow") throw new Error("Dashboard direct Flow runner currently supports Google Flow only");
    if (plan.requiresSharedCharacter !== true || plan.runtime?.sharedCharacterWorkflowVersion !== 3) {
      throw new Error("Shared Character workflow contract is unavailable");
    }
    let flowProjectId = String(plan?.runtime?.flowProjectId || "");
    if (!flowProjectId) {
      context.currentStep = "flow.project.create";
      const created = await createFlowProject(context, plan.title);
      flowProjectId = created.projectId;
      await event(context, { type: "flow.project.created", media: { projectId: flowProjectId } });
      plan.runtime = { ...(plan.runtime || {}), flowProjectId, flowProjectIds: [flowProjectId] };
    } else if (!Array.isArray(plan.runtime?.flowProjectIds) || !plan.runtime.flowProjectIds.length) {
      // Recovered from an earlier run that predates room-history tracking — seed it so the
      // fallback-count check below has an accurate starting point.
      plan.runtime = { ...(plan.runtime || {}), flowProjectIds: [flowProjectId] };
    }
    const clips = [];
    const imageArtifactIds = new Set();
    const videoArtifactIds = new Set();
    // Abra only (see ABRA_ARTIFACT_UNRECOVERABLE below): a scene whose video Flow already
    // billed but that we could never download gets skipped rather than regenerated (which
    // would spend a second credit) — the merge invariants below account for this count.
    let skippedSceneCount = 0;
    const characterSeed = Number(plan.characterSeed);
    if (!plan.characterPrompt || !Number.isInteger(characterSeed)) {
      throw new Error("Shared Character identity contract is invalid");
    }
    const characterRecovery = plan.runtime || {};
    let character = characterRecovery.characterGeneratedMediaId && characterRecovery.characterOutputUrl
      && characterRecovery.characterProjectId === flowProjectId
      && Number(characterRecovery.characterSeed) === characterSeed
      ? {
          mediaId: characterRecovery.characterGeneratedMediaId,
          localUrl: characterRecovery.characterOutputUrl,
          projectId: characterRecovery.characterProjectId,
          seed: characterSeed,
        }
      : null;
    if (!character && characterRecovery.characterAcceptedMediaId) {
      throw new Error("Accepted shared Character checkpoint requires reconciliation; provider resubmit is blocked");
    }
    if (!character) {
      context.currentStep = "character.generate";
      await event(context, { type: "character.started" });
      const characterRoomRef = { id: flowProjectId };
      // No upstream artifact exists yet for the Character step, so a room fallback here just
      // retries the same prompt/seed fresh in the new room (carryForward: null).
      character = await runStepWithAutoRecovery(context, plan, characterRoomRef, "character.generate", null, (activeFlowProjectId) => generateFlowMedia({
        provider: plan.provider,
        mediaType: "image",
        prompt: plan.characterPrompt,
        seed: characterSeed,
        projectId: activeFlowProjectId,
        jobId: `${context.queueItemId}-character`,
        imageModel: FLOW_IMAGE_MODEL,
        referenceImageIds: [],
        onAccepted: (accepted) => event(context, {
          type: "character.accepted",
          media: {
            ...accepted,
            characterAcceptedMediaId: accepted.mediaId,
            characterProjectId: activeFlowProjectId,
            characterSeed,
          },
        }),
      }, context));
      flowProjectId = characterRoomRef.id;
      await event(context, {
        type: "character.completed",
        characterPrompt: plan.characterPrompt,
        media: {
          ...character,
          characterGeneratedMediaId: character.mediaId,
          characterOutputUrl: character.localUrl,
          characterProjectId: flowProjectId,
          characterSeed,
        },
      });
    }
    if (character.projectId !== flowProjectId || Number(character.seed) !== characterSeed) {
      throw new Error("Shared Character checkpoint identity does not match the Flow Project");
    }
    imageArtifactIds.add(character.mediaId);
    for (const scene of plan.scenes) {
      if (context.signal.aborted) throw new Error("Queue runner stopped");
      const recoveredImage = scene.recovery?.imageMediaId && scene.recovery?.sourceImageUrl
        && scene.recovery?.flowProjectId === flowProjectId
        && scene.recovery?.characterMediaId === character.mediaId
        ? {
            mediaId: scene.recovery.imageMediaId,
            localUrl: scene.recovery.sourceImageUrl,
            projectId: scene.recovery.flowProjectId,
          }
        : null;
      let acceptedImageCheckpoint = !recoveredImage && scene.recovery?.imageMediaId && scene.recovery?.pendingMediaName
        && scene.recovery?.flowProjectId === flowProjectId
        && scene.recovery?.characterMediaId === character.mediaId
        ? scene.recovery
        : null;
      if (!recoveredImage && scene.recovery?.imageMediaId && !acceptedImageCheckpoint) {
        throw new Error(`Accepted Storyboard Scene ${scene.sceneNumber} checkpoint requires reconciliation; provider resubmit is blocked`);
      }
      let image = recoveredImage;
      if (!image) {
        context.currentStep = `scene.${scene.sceneNumber}.storyboard`;
        await event(context, { type: "scene.image.started", sceneId: scene.id });
        const storyboardRoomRef = { id: flowProjectId };
        image = await runStepWithAutoRecovery(
          context, plan, storyboardRoomRef, `scene.${scene.sceneNumber}.storyboard`,
          { url: character.localUrl, label: "character image" },
          (activeFlowProjectId, freshCharacterMediaId) => {
            if (freshCharacterMediaId) {
              // The character was re-uploaded into a new room — from here on this scene (and
              // every later one) must reference it there, not the old room's mediaId. Any
              // accepted checkpoint we had belonged to the old room, so it's cleared here
              // (not by changing the acceptedCheckpoint expression below, which a source
              // contract test — tests/retry-policy-contract.test.mjs — pins to this exact
              // shape as a guard against accidentally reintroducing double-billing).
              character.mediaId = freshCharacterMediaId;
              character.projectId = activeFlowProjectId;
              acceptedImageCheckpoint = null;
            }
            return generateStoryboardMedia({
              provider: plan.provider, mediaType: "image", prompt: scene.imagePrompt,
              projectId: activeFlowProjectId, referenceImageIds: [character.mediaId], seed: scene.storyboardSeed,
              imageModel: FLOW_IMAGE_MODEL,
              acceptedCheckpoint: acceptedImageCheckpoint,
              onAccepted: (accepted) => event(context, {
                type: "scene.image.accepted", sceneId: scene.id,
                media: { ...accepted, characterMediaId: character.mediaId },
              }),
              jobId: `${context.queueItemId}-scene-${scene.sceneNumber}-storyboard`,
            }, context, scene.id);
          },
        );
        flowProjectId = storyboardRoomRef.id;
        if (!image.referenceImageIds?.includes(character.mediaId)) {
          throw new Error("Storyboard generation did not use its Scene Character mediaId");
        }
        await event(context, {
          type: "scene.image.completed", sceneId: scene.id,
          media: { ...image, sourceImageUrl: image.localUrl, characterMediaId: character.mediaId },
        });
      }
      if (image.projectId !== flowProjectId || image.mediaId === character.mediaId || imageArtifactIds.has(image.mediaId)) {
        throw new Error(`Storyboard Scene ${scene.sceneNumber} artifact identity is invalid`);
      }
      imageArtifactIds.add(image.mediaId);
      const recoveredVideoFile = localFileForUrl(scene.recovery?.outputUrl || "", context.mediaDir);
      const recoveredVideo = scene.recovery?.videoMediaId && scene.recovery?.workflowId && scene.recovery?.outputUrl
        && scene.recovery?.videoModel === videoConfig.videoModel
        && Number.isFinite(Number(scene.recovery?.durationSeconds))
        && Number(scene.recovery?.durationSeconds) > 0
        && recoveredVideoFile && fs.existsSync(recoveredVideoFile)
        ? {
            mediaId: scene.recovery.videoMediaId,
            workflowId: scene.recovery.workflowId,
            projectId: flowProjectId,
            localUrl: scene.recovery.outputUrl,
            localFile: recoveredVideoFile,
            videoModel: videoConfig.videoModel,
            durationSeconds: Number(scene.recovery.durationSeconds),
            videoGenerationMode: scene.recovery.videoGenerationMode || "",
            referenceImageIds: Array.isArray(scene.recovery.referenceImageIds) ? scene.recovery.referenceImageIds : [],
          }
        : null;
      if (!recoveredVideo && scene.recovery?.videoMediaId) {
        throw new Error(`Completed Video Scene ${scene.sceneNumber} checkpoint is incomplete; provider resubmit is blocked`);
      }
      let sceneVideo = recoveredVideo;
      try {
      if (!sceneVideo) {
        const generatedVideoPrompt = await sceneVideoPrompt(context, plan, scene, videoConfig.durationSeconds);
        context.currentStep = `scene.${scene.sceneNumber}.video`;
        await event(context, { type: "scene.video.started", sceneId: scene.id });
        const videoRoomRef = { id: flowProjectId };
        sceneVideo = await runStepWithAutoRecovery(
          context, plan, videoRoomRef, `scene.${scene.sceneNumber}.video`,
          { url: image.localUrl, label: `scene ${scene.sceneNumber} storyboard image` },
          (activeFlowProjectId, freshImageMediaId) => {
            if (freshImageMediaId) {
              // The Storyboard image was re-uploaded into a new room — video generation, and
              // any later lineage checks against `image`, must use it there from now on. Any
              // accepted checkpoint we had belonged to the old room, so it's cleared here by
              // mutating scene.recovery itself (not by changing the acceptedCheckpoint
              // expression below, which a source contract test —
              // tests/retry-policy-contract.test.mjs — pins to this exact shape as a guard
              // against accidentally reintroducing double-billing).
              image.mediaId = freshImageMediaId;
              image.projectId = activeFlowProjectId;
              if (scene.recovery) scene.recovery.pendingMediaName = undefined;
            }
            return generateFlowMedia({
              provider: plan.provider, mediaType: "video", prompt: generatedVideoPrompt,
              projectId: activeFlowProjectId, startImageMediaId: image.mediaId,
              videoModel: videoConfig.videoModel, durationSeconds: videoConfig.durationSeconds,
              seed: scene.videoSeed,
              acceptedCheckpoint: scene.recovery?.pendingMediaName ? scene.recovery : null,
              onAccepted: (accepted) => event(context, {
                type: "scene.video.accepted", sceneId: scene.id,
                media: { ...accepted, videoModel: videoConfig.videoModel, durationSeconds: videoConfig.durationSeconds },
              }),
              jobId: `${context.queueItemId}-scene-${scene.sceneNumber}`,
            }, context);
          },
        );
        flowProjectId = videoRoomRef.id;
        // Only Abra's R2V response contract is verified/documented (VIDEO_GENERATION_MODE_
        // REFERENCE_TO_VIDEO with the Storyboard mediaId echoed in referenceImageIds). Other
        // models (e.g. Veo 3.1 Lite) haven't been captured yet, so log the raw shape here —
        // this is the evidence needed to add their own lineage check instead of guessing at it.
        if (!isAbraModel) {
          console.log(`[project-runner] scene.${scene.sceneNumber}.video raw response for videoModel=${videoConfig.videoModel}:`, JSON.stringify(sceneVideo));
        }
        if (isAbraModel && (sceneVideo.videoGenerationMode !== "VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO"
          || !sceneVideo.referenceImageIds?.includes(image.mediaId))) {
          throw new Error("Abra video result did not preserve Reference-to-Video Storyboard lineage");
        }
        if (!isAbraModel && (!sceneVideo.mediaId || !sceneVideo.localFile || !sceneVideo.workflowId)) {
          throw new Error(`Video Scene ${scene.sceneNumber} is missing required media identity`);
        }
        await event(context, {
          type: "scene.video.completed", sceneId: scene.id,
          media: {
            ...sceneVideo, sourceImageUrl: image.localUrl, imageMediaId: image.mediaId,
            videoMediaId: sceneVideo.mediaId,
            videoGenerationMode: sceneVideo.videoGenerationMode,
            referenceImageIds: sceneVideo.referenceImageIds,
            videoModel: videoConfig.videoModel,
            actualDurationSeconds: sceneVideo.durationSeconds,
            modelDurationSeconds: videoConfig.durationSeconds,
            durationSeconds: sceneVideo.durationSeconds,
          },
        });
      }
      if (isAbraModel && (sceneVideo.videoGenerationMode !== "VIDEO_GENERATION_MODE_REFERENCE_TO_VIDEO"
        || !sceneVideo.referenceImageIds?.includes(image.mediaId))) {
        throw new Error(`Video Scene ${scene.sceneNumber} does not preserve its Storyboard lineage`);
      }
      if (!isAbraModel && (!sceneVideo.mediaId || !sceneVideo.localFile)) {
        throw new Error(`Video Scene ${scene.sceneNumber} is missing required media identity`);
      }
      if (videoArtifactIds.has(sceneVideo.mediaId)) throw new Error("Each scene must have a distinct generated Video mediaId");
      videoArtifactIds.add(sceneVideo.mediaId);
      clips.push({ ...sceneVideo, sceneNumber: scene.sceneNumber });
      } catch (error) {
        if (error?.code !== "ABRA_ARTIFACT_UNRECOVERABLE") throw error;
        skippedSceneCount += 1;
        await event(context, {
          type: "scene.video.skipped", sceneId: scene.id, error: cleanError(error),
          media: { videoModel: videoConfig.videoModel, reason: "download_unrecoverable_after_credit_spent" },
        });
        continue;
      }
    }
    if (imageArtifactIds.size !== plan.scenes.length + 1 || videoArtifactIds.size !== plan.scenes.length - skippedSceneCount) {
      throw new Error("Shared Character workflow did not produce exactly one Character and one Storyboard image per scene");
    }
    if (clips.length === 0) {
      throw new Error("Every scene video was skipped or missing; final output was not created");
    }
    if (clips.length !== plan.scenes.length - skippedSceneCount || clips.some((clip) => !clip.localUrl || !clip.localFile || !clip.mediaId || !clip.workflowId)) {
      throw new Error("One or more scene clips are missing; final output was not created");
    }
    const actualClipDurations = clips.map((clip, index) => validateVideoFile(
      clip.localFile,
      videoConfig.durationSeconds,
      `Scene ${index + 1}`,
    ));
    context.currentStep = "final.merge";
    await event(context, { type: "queue.finalizing", sceneCount: clips.length });
    const modelAggregateDuration = clips.length * videoConfig.durationSeconds;
    const probedAggregateDuration = actualClipDurations.reduce((sum, duration) => sum + duration, 0);
    const sceneVideoMediaIds = clips.map((clip) => clip.mediaId);
    const finalRecovery = plan.runtime?.finalMerge;
    const recoveredFinalFile = localFileForUrl(finalRecovery?.localUrl || "", context.mediaDir);
    let final = finalRecovery?.videoModel === videoConfig.videoModel
      && Array.isArray(finalRecovery?.sceneVideoMediaIds)
      && finalRecovery.sceneVideoMediaIds.length === sceneVideoMediaIds.length
      && finalRecovery.sceneVideoMediaIds.every((mediaId, index) => mediaId === sceneVideoMediaIds[index])
      && recoveredFinalFile && fs.existsSync(recoveredFinalFile)
      ? {
          localUrl: finalRecovery.localUrl,
          localFile: recoveredFinalFile,
          durationSeconds: validateVideoFile(recoveredFinalFile, probedAggregateDuration, "Recovered merged video"),
          expectedDurationSeconds: probedAggregateDuration,
        }
      : null;
    if (!final) {
      if (clips.length === 1) {
        final = {
          ...promoteSceneVideoToFinal(context.mediaDir, context.mediaBaseUrl, context.queueItemId, clips[0]),
          durationSeconds: actualClipDurations[0],
          expectedDurationSeconds: actualClipDurations[0],
        };
      } else {
        final = await mergeSceneVideos(clips, context.queueItemId, context.mediaDir, context.mediaBaseUrl, {
          videoModel: videoConfig.videoModel,
          sceneDurationSeconds: videoConfig.durationSeconds,
        });
        await event(context, {
          type: "queue.merge.completed",
          sceneCount: clips.length,
          media: {
            localUrl: final.localUrl,
            videoModel: videoConfig.videoModel,
            expectedDurationSeconds: probedAggregateDuration,
            actualDurationSeconds: final.durationSeconds,
            modelDurationSeconds: modelAggregateDuration,
            sceneVideoMediaIds,
          },
        });
      }
    }
    const actualAggregateDuration = validateVideoFile(final.localFile, probedAggregateDuration, "Final merged video");
    recordFinalVideoLog(context.mediaDir, {
      localFile: final.localFile,
      queueItemId: context.queueItemId,
      projectId: plan.projectId,
      projectTitle: plan.title,
      provider: plan.provider,
      durationSeconds: actualAggregateDuration,
      sceneCount: clips.length,
      videoModel: videoConfig.videoModel,
      gender: plan.gender,
    });
    await event(context, {
      type: "queue.completed", sceneCount: clips.length, durationSeconds: actualAggregateDuration,
      videoModel: videoConfig.videoModel,
      media: {
        localUrl: final.localUrl,
        videoModel: videoConfig.videoModel,
        durationSeconds: actualAggregateDuration,
        expectedDurationSeconds: probedAggregateDuration,
        actualDurationSeconds: actualAggregateDuration,
        modelDurationSeconds: modelAggregateDuration,
        sceneVideoMediaIds,
      },
    });
    context.state = "completed";
    context.result = {
      outputUrl: final.localUrl,
      sceneCount: clips.length,
      flowProjectId,
      videoModel: videoConfig.videoModel,
      durationSeconds: actualAggregateDuration,
      actualDurationSeconds: actualAggregateDuration,
    };
  } catch (error) {
    const stopped = context.signal.aborted;
    context.state = stopped ? "stopped" : "failed";
    context.error = cleanError(error);
    try { await event({ ...context, signal: AbortSignal.timeout(10_000) }, { type: stopped ? "queue.stopped" : "queue.failed", error: context.error, step: context.currentStep || "runner.unknown" }); } catch {}
  } finally {
    try { await context.onGenerationTerminal?.(); } catch {}
    context.finishedAt = new Date().toISOString();
    setTimeout(() => active.delete(context.queueItemId), 60_000).unref?.();
    // Only release a slot this runner actually acquired — a runner aborted
    // while still waiting in the queue never took one.
    if (acquired) releaseRunnerSlot();
  }
}

export function startProjectRunner(queueItemId, options) {
  return startProjectRunners([queueItemId], options)[0];
}

export function startProjectRunners(queueItemIds, options) {
  if (!Array.isArray(queueItemIds) || queueItemIds.length === 0) throw new Error("queueItemIds are required");
  const ids = queueItemIds.map((value) => typeof value === "string" ? value.trim() : "");
  if (ids.some((value) => !value) || new Set(ids).size !== ids.length) throw new Error("queueItemIds must be unique non-empty strings");
  if (ids.some((id) => active.get(id)?.state === "processing")) throw new Error("A requested queue runner is already processing");
  const contexts = ids.map((queueItemId) => {
    const controller = new AbortController();
    return {
      queueItemId, controller, signal: controller.signal, state: "processing", startedAt: new Date().toISOString(),
      appBaseUrl: options.appBaseUrl, mediaDir: options.mediaDir, mediaBaseUrl: options.mediaBaseUrl,
      extensionCommand: options.extensionCommand,
      accountProvider: options.accountProvider,
      refreshAccount: options.refreshAccount,
      onGenerationTerminal: options.onGenerationTerminal,
      grokSessionProvider: options.grokSessionProvider,
      extensionInstallId: options.extensionInstallId,
    };
  });
  for (const context of contexts) active.set(context.queueItemId, context);
  // Every runner is started right away; acquireRunnerSlot() above is what
  // actually paces them (concurrency cap + inter-grant stagger), and stays
  // responsive to Stop the whole time a runner is queued behind it.
  for (const context of contexts) void run(context);
  return contexts.map(publicRunner);
}

export function stopProjectRunners(queueItemIds) {
  const ids = Array.isArray(queueItemIds) ? [...new Set(queueItemIds.filter((value) => typeof value === "string" && value.trim()))] : [];
  const runners = ids.map((id) => active.get(id)).filter((runner) => runner?.state === "processing");
  if (!runners.length) throw new Error("No requested queue runner is processing");
  for (const runner of runners) runner.controller.abort();
  return runners.map(publicRunner);
}

const MEDIA_CATEGORIES = new Set(["character", "storyboard", "final"]);

function localFileForUrl(value, mediaDir) {
  try {
    const url = new URL(value);
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const name = segments.pop() || "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) return "";
    const category = segments.pop();
    const candidate = MEDIA_CATEGORIES.has(category) ? path.join(mediaDir, category, name) : path.join(mediaDir, name);
    if (fs.existsSync(candidate)) return candidate;
    // Compatibility for scene URLs persisted before scene videos moved from
    // final/ into storyboard/. New events always store the storyboard URL.
    if (category === "final" && /-scene-\d+-.*\.(?:mp4|webm|mov|m4v)$/i.test(name)) {
      const migrated = path.join(mediaDir, "storyboard", name);
      if (fs.existsSync(migrated)) return migrated;
    }
    return candidate;
  } catch {
    return "";
  }
}

export function stopProjectRunner(queueItemId) {
  return stopProjectRunners([queueItemId])[0];
}

export function projectRunnerStatus() {
  return [...active.values()].map(publicRunner);
}

function publicRunner(runner) {
  return {
    queueItemId: runner.queueItemId, state: runner.state, startedAt: runner.startedAt,
    finishedAt: runner.finishedAt || null, error: runner.error || null, result: runner.result || null,
  };
}
