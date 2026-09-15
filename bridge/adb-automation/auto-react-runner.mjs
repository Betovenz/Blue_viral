// Auto React: one button that hands the unposted library out to every online phone and drives
// each phone through Post -> F1 -> F2, one loop per clip, then tops up any flow still short of
// its target. Devices are started one after another (a random 1-2 minutes apart, per settings)
// because the ADB/Appium ports drop commands when several phones push media at once; after its
// own start each phone runs independently, so the moment one finishes posting it goes straight
// into F1 without waiting for the others.
//
// Built from the same primitives run-service.mjs uses for the /tiktok-adb page (postFlow,
// prepareTikTokFlow, warmupFeed, doSetup/doLoop, doFlow2) - only the sequencing is new.
import { isStopRequested, requestStop, sleepWithStop } from "./adb-exec.mjs";
import { isDeviceRunning, prepareTikTokFlow, runDeviceTask } from "./run-service.mjs";
import { fetchResults, resolveAndDownloadMedia } from "./media-source.mjs";
import { postFlow } from "./flows/post-flow.mjs";
import { doSetup } from "./flows/setup.mjs";
import { doLoop } from "./flows/loop.mjs";
import { doFlow2 } from "./flows/flow2.mjs";
import { warmupFeed } from "./flows/warmup.mjs";
import { rotateVpn } from "./flows/vpn.mjs";
import { prewarmAppiumForDevices, reserveAppiumPorts } from "./appium-manager.mjs";
import { getUsedMediaMap } from "../adb-post-store.mjs";
import { flushAutoReactRun, readAutoReactRun, saveAutoReactRun } from "../auto-react-store.mjs";
import {
  assignClipsToDevices, createDeviceRunState, pendingClips, remainingFlowWork, staggerStartTimes, summarizeRun,
} from "../../lib/data/auto-react-plan.mjs";
import { DEFAULT_F1_HASHTAG_LINES, DEFAULT_F2_SEARCH_LINES, DEFAULT_POST_COMMENT_LINES } from "../../lib/data/adb-text-pools.mjs";

const RETRY_PAUSE_MS = 15_000;
const STEP_LABEL = { post: "Post", f1: "F1", f2: "F2" };

// The live run. Restored from disk at boot as "interrupted" - the device tasks are gone with
// the old process, so it can only be looked at, never resumed.
let run = (() => {
  const stored = readAutoReactRun();
  if (stored?.status === "running") {
    stored.status = "interrupted";
    stored.finishedAt = stored.finishedAt || new Date().toISOString();
    for (const device of Object.values(stored.devices || {})) {
      if (!["done", "offline"].includes(device.phase)) device.phase = "stopped";
    }
    saveAutoReactRun(stored);
  }
  return stored;
})();

function persist() {
  if (!run) return;
  run.updatedAt = new Date().toISOString();
  saveAutoReactRun(run);
}

function touch(device, patch = {}) {
  Object.assign(device, patch, { updatedAt: new Date().toISOString() });
  persist();
}

export function isAutoReactRunning() {
  return run?.status === "running";
}

export function autoReactSnapshot() {
  return run ? { ...run, summary: summarizeRun(run) } : null;
}

function poolText(override, fallbackLines) {
  const lines = String(override || "").split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.length ? lines : fallbackLines).join("\n");
}

// The flat cfg the ported flows read (same field names config-map.mjs produces for the ADB page).
function flowConfig(settings, appBaseUrl) {
  return {
    f1SearchKeywords: poolText(settings.searchPool, DEFAULT_F2_SEARCH_LINES),
    f1CommentPool: poolText(settings.commentPool, DEFAULT_POST_COMMENT_LINES),
    loops: settings.f1PerRound,
    followAfterTapDelayMs: 500,
    f1WarmupMinutes: settings.f1WarmupFeed,
    f1MinWatchSeconds: settings.f1MinWatch,
    f1MaxWatchSeconds: settings.f1MaxWatch,
    flow2AddCount: settings.f2PerRound,
    flow2PickVisibleRows: 5,
    flow2ScrollEvery: 5,
    flow2FollowDelayMs: settings.delayMed,
    flow2WarmupMinutes: settings.f2WarmupFeed,
    flow2MinWatchSeconds: settings.f2MinWatch,
    flow2MaxWatchSeconds: settings.f2MaxWatch,
    delayShort: settings.delayShort,
    delayMed: settings.delayMed,
    delayLong: settings.delayLong,
    captionPool: poolText(settings.captionPool, DEFAULT_F1_HASHTAG_LINES),
    postPublishWaitAfterTapMs: 10_000,
    postReturnWaitMs: 0,
    appBaseUrl,
  };
}

// Completed, downloadable, never posted anywhere - the pool Auto React deals from. A clip parked
// in a still-running Auto React device queue is spoken for too.
export async function unpostedLibrary(appBaseUrl) {
  const results = await fetchResults(appBaseUrl);
  const usedMap = getUsedMediaMap();
  const postedAnywhere = new Set();
  for (const entry of Object.values(usedMap)) for (const id of entry.posted || []) postedAnywhere.add(id);
  const reserved = new Set();
  if (run?.status === "running") {
    for (const device of Object.values(run.devices)) for (const clip of pendingClips(device)) reserved.add(clip.id);
  }
  return results
    .filter((row) => row.status === "completed" && row.outputUrl && !row.metadata?.tiktokPosted)
    .filter((row) => !postedAnywhere.has(row.id) && !reserved.has(row.id))
    .map((row) => ({
      id: row.id,
      title: row.projectTitle || row.id,
      gender: row.gender === "male" || row.gender === "female" ? row.gender : "",
      career: row.projectCareer || "",
      durationSeconds: row.durationSeconds ?? null,
      outputUrl: row.outputUrl,
    }));
}

/**
 * The plan the prompt shows before anything starts: which phones take part, how many clips
 * the library can give, and who gets what. `devices` are the eligible phones in start order.
 */
export async function planAutoReact({ clipsPerDevice, appBaseUrl, devices }) {
  const library = await unpostedLibrary(appBaseUrl);
  const { assignments, unassigned } = assignClipsToDevices(devices, library, clipsPerDevice);
  const short = devices.filter((device) => (assignments[device.serial] || []).length < clipsPerDevice);
  return {
    clipsPerDevice,
    libraryCount: library.length,
    devices: devices.map((device) => ({ ...device, clips: assignments[device.serial] || [] })),
    assignedCount: Object.values(assignments).reduce((total, clips) => total + clips.length, 0),
    unassignedCount: unassigned.length,
    shortDevices: short.map((device) => device.serial),
  };
}

// ---- per-device driving --------------------------------------------------------------------

function log(device, onLog, message) {
  device.lastMessage = message;
  onLog(device.serial, message);
}

// Runs one step with the retry rule: a failing step is retried up to maxRetries times; past
// that it counts as finished and the device moves on to the next step, so one phone with an
// unexpected error can never hold the whole run.
async function runStep(device, key, settings, onLog, fn) {
  const label = STEP_LABEL[key];
  for (;;) {
    if (isStopRequested(device.serial)) return false;
    try {
      await fn();
      touch(device, { retries: { ...device.retries, [key]: 0 }, lastError: "" });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retries = (device.retries[key] || 0) + 1;
      touch(device, { retries: { ...device.retries, [key]: retries }, lastError: message });
      if (retries > settings.maxRetries) {
        log(device, onLog, `${label}: ล้มเหลวเกิน ${settings.maxRetries} ครั้ง — ถือว่าเสร็จ ข้ามไปขั้นถัดไป`);
        touch(device, { retries: { ...device.retries, [key]: 0 } });
        return false;
      }
      log(device, onLog, `${label}: ล้มเหลว (${retries}/${settings.maxRetries}) — ${message} · ลองใหม่ใน ${RETRY_PAUSE_MS / 1000} วิ`);
      if (!(await sleepWithStop(device.serial, RETRY_PAUSE_MS))) return false;
    }
  }
}

async function postOneClip(device, cfg, settings, onLog) {
  const clip = pendingClips(device)[0];
  if (!clip) {
    log(device, onLog, "Post: ไม่มีคลิปค้างสำหรับลูปนี้ — ข้ามไป F1");
    return;
  }
  touch(device, { phase: "post" });
  const ok = await runStep(device, "post", settings, onLog, async () => {
    const resolved = await resolveAndDownloadMedia([clip.id], cfg.appBaseUrl);
    if (!resolved.length) throw new Error(`ไม่พบไฟล์ "${clip.title}" ใน Results แล้ว`);
    await postFlow(device.serial, resolved[0], cfg, { log: (message) => log(device, onLog, message) });
  });
  if (isStopRequested(device.serial)) return;
  clip.status = ok ? "posted" : "skipped";
  clip.postedAt = ok ? new Date().toISOString() : null;
  if (ok) device.post.done += 1;
  touch(device);
}

// One F1 or F2 round of `count` follows. Follows land in `total` as they happen (onFollow), so
// a round that fails halfway still keeps what it achieved and the retry only owes the rest.
async function runFlowRound(device, key, count, cfg, settings, onLog, { extra = false } = {}) {
  const label = STEP_LABEL[key];
  touch(device, { phase: key, [key]: { ...device[key], inRound: 0 } });
  const stepLog = (message) => log(device, onLog, message);
  await runStep(device, key, settings, onLog, async () => {
    // A retry owes only what the failed attempt did not get: follows already landed stay in
    // inRound/total, and the attempt below asks the flow for the remainder.
    const remaining = Math.max(1, count - device[key].inRound);
    const roundBase = device[key].inRound;
    const totalBase = device[key].total;
    const progress = (n) => touch(device, { [key]: { ...device[key], inRound: roundBase + n, total: totalBase + n } });
    if (!(await prepareTikTokFlow(device.serial, label, stepLog))) throw new Error("เปิด TikTok ไม่สำเร็จ");
    const warmupMinutes = key === "f1" ? cfg.f1WarmupMinutes : cfg.flow2WarmupMinutes;
    if (warmupMinutes > 0) {
      await warmupFeed(device.serial, {
        minutes: warmupMinutes,
        minWatchSeconds: key === "f1" ? cfg.f1MinWatchSeconds : cfg.flow2MinWatchSeconds,
        maxWatchSeconds: key === "f1" ? cfg.f1MaxWatchSeconds : cfg.flow2MaxWatchSeconds,
        log: stepLog,
      });
    }
    if (isStopRequested(device.serial)) return;
    if (key === "f1") {
      const opened = await doSetup(device.serial, cfg, { log: stepLog });
      if (!opened) throw new Error("F1: เข้าหน้าค้นหาแฮชแท็กไม่สำเร็จ");
      await doLoop(device.serial, { ...cfg, loops: remaining }, { log: stepLog, onFollow: progress });
    } else {
      await doFlow2(device.serial, { ...cfg, flow2AddCount: remaining }, { log: stepLog, onFollow: progress });
    }
    await rotateVpn(device.serial, { log: stepLog }).catch(() => {});
  });
  if (isStopRequested(device.serial)) return;
  const next = { ...device[key] };
  if (extra) next.extraRounds += 1; else next.rounds += 1;
  touch(device, { [key]: next });
  log(device, onLog, `${label}: จบรอบ — ฟอลได้ ${next.inRound}/${count} (รวม ${next.total}/${next.target})`);
}

async function driveDevice(device, settings, cfg, onLog) {
  const intervalMs = run.intervalMinutes * 60_000;
  const startAtMs = Date.parse(device.startAt) || Date.now();
  touch(device, { startedAt: new Date().toISOString(), nextPostAt: new Date(startAtMs).toISOString() });
  const stopped = () => isStopRequested(device.serial);

  for (let loop = device.loop + 1; loop <= device.loops; loop += 1) {
    const postAtMs = startAtMs + (loop - 1) * intervalMs;
    touch(device, { loop, phase: "waiting", nextPostAt: new Date(postAtMs).toISOString() });
    if (postAtMs > Date.now()) {
      log(device, onLog, `ลูป ${loop}/${device.loops}: รอถึงเวลาโพสต์ ${new Date(postAtMs).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`);
      if (!(await sleepWithStop(device.serial, postAtMs - Date.now()))) return;
    }
    log(device, onLog, `ลูป ${loop}/${device.loops}: เริ่ม`);
    await postOneClip(device, cfg, settings, onLog);
    if (stopped()) return;
    // The next post is already scheduled; F1/F2 fill the gap until then.
    const following = loop < device.loops ? new Date(startAtMs + loop * intervalMs).toISOString() : null;
    touch(device, { nextPostAt: following });
    await runFlowRound(device, "f1", settings.f1PerRound, cfg, settings, onLog);
    if (stopped()) return;
    if (settings.f2WaitAfterF1 > 0) {
      touch(device, { phase: "waiting" });
      log(device, onLog, `รอ ${settings.f2WaitAfterF1} นาที ก่อนเริ่ม F2`);
      if (!(await sleepWithStop(device.serial, settings.f2WaitAfterF1 * 60_000))) return;
    }
    await runFlowRound(device, "f2", settings.f2PerRound, cfg, settings, onLog);
    if (stopped()) return;
  }

  // Every loop is done. Any flow still short of its target keeps going in extra rounds - shown
  // as "5/5 (+n)" - but never more than maxRetries of them, so a phone that cannot follow
  // anyone (a locked account, an empty feed) still ends.
  for (const key of ["f1", "f2"]) {
    for (let extra = 0; extra < settings.maxRetries; extra += 1) {
      const owed = remainingFlowWork(device)[key];
      if (owed <= 0 || stopped()) break;
      log(device, onLog, `${STEP_LABEL[key]}: ยังขาดอีก ${owed} — เริ่มรอบเพิ่ม (+${extra + 1})`);
      await runFlowRound(device, key, owed, cfg, settings, onLog, { extra: true });
    }
  }
  if (stopped()) return;
  touch(device, { phase: "done", nextPostAt: null, finishedAt: new Date().toISOString() });
  log(device, onLog, "ครบตามที่กำหนดแล้ววันนี้");
}

function finishRunIfIdle() {
  if (!run || run.status !== "running") return;
  const active = Object.values(run.devices).some((device) => device.online && device.phase !== "done" && device.phase !== "stopped");
  if (active) return;
  run.status = Object.values(run.devices).some((device) => device.phase === "stopped") ? "stopped" : "completed";
  run.finishedAt = new Date().toISOString();
  persist();
  flushAutoReactRun();
}

// ---- public control --------------------------------------------------------------------------

/**
 * @param devices  eligible phones in start order: { serial, name, career, gender, online }
 */
export async function startAutoReact({ clipsPerDevice, intervalMinutes, appBaseUrl, devices, settings, onLog = () => {} }) {
  if (run?.status === "running") throw new Error("Auto React กำลังทำงานอยู่แล้ว");
  const online = devices.filter((device) => device.online && !isDeviceRunning(device.serial));
  if (!online.length) throw new Error("ไม่มีมือถือออนไลน์ที่พร้อมเริ่ม");
  const plan = await planAutoReact({ clipsPerDevice, appBaseUrl, devices: online });
  if (!plan.assignedCount) throw new Error("ไม่มีวิดีโอที่ยังไม่โพสต์ในคลัง");

  const startMs = Date.now();
  const startTimes = staggerStartTimes(online.length, startMs, settings.staggerMinMinutes, settings.staggerMaxMinutes);
  const runDevices = {};
  online.forEach((device, index) => {
    const planned = plan.devices.find((entry) => entry.serial === device.serial);
    runDevices[device.serial] = createDeviceRunState({
      ...device,
      clips: planned?.clips || [],
      clipsPerDevice,
      settings,
      startAt: new Date(startTimes[index]).toISOString(),
    });
  });
  for (const device of devices) {
    if (runDevices[device.serial]) continue;
    runDevices[device.serial] = createDeviceRunState({ ...device, online: false, clips: [], clipsPerDevice, settings });
  }

  run = {
    id: `ar-${startMs}`,
    status: "running",
    startedAt: new Date(startMs).toISOString(),
    finishedAt: null,
    clipsPerDevice,
    intervalMinutes,
    settings: { ...settings },
    order: online.map((device) => device.serial),
    devices: runDevices,
    updatedAt: new Date(startMs).toISOString(),
  };
  persist();
  flushAutoReactRun();

  const cfg = flowConfig(settings, appBaseUrl);
  reserveAppiumPorts(run.order);
  void prewarmAppiumForDevices(run.order).catch((error) => {
    onLog("*", `Appium prewarm ล้มเหลว: ${error?.message || error}`);
  });
  for (const serial of run.order) {
    const device = run.devices[serial];
    try {
      runDeviceTask(serial, async () => {
        try {
          await driveDevice(device, settings, cfg, onLog);
        } finally {
          if (device.phase !== "done") touch(device, { phase: "stopped", nextPostAt: null, finishedAt: new Date().toISOString() });
          finishRunIfIdle();
        }
      }, { onLog: (message) => onLog(serial, message) });
    } catch (error) {
      touch(device, { phase: "stopped", lastError: String(error?.message || error) });
    }
  }
  finishRunIfIdle();
  return autoReactSnapshot();
}

export function stopAutoReact() {
  if (!run || run.status !== "running") return autoReactSnapshot();
  run.stopRequestedAt = new Date().toISOString();
  for (const serial of run.order) {
    if (isDeviceRunning(serial)) requestStop(serial);
    else if (run.devices[serial].phase !== "done") touch(run.devices[serial], { phase: "stopped", nextPostAt: null });
  }
  persist();
  // Each device task ends at its next stop check and finishRunIfIdle() then flips the run to
  // "stopped" once the last one is out.
  finishRunIfIdle();
  return autoReactSnapshot();
}

// Replaces the clips a device has not posted yet. Posted/skipped entries stay as the record.
export function replaceDeviceMedia(serial, clips) {
  if (!run) throw new Error("ยังไม่มีรอบ Auto React");
  const device = run.devices[serial];
  if (!device) throw new Error("ไม่พบเครื่องนี้ในรอบปัจจุบัน");
  const settled = device.media.filter((clip) => clip.status !== "pending");
  device.media = [...settled, ...clips.map((clip) => ({ id: clip.id, title: clip.title || clip.id, status: "pending", postedAt: null }))];
  touch(device);
  return device;
}
