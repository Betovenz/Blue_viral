// Top-level per-device dispatcher — port of BKode_tiktok_ADB's services/runService.js,
// "sequence" mode only for this pass (F1 rounds -> wait -> F2 rounds, Post run once up
// front if enabled) — the reference's separate weighted-random interleaving mode isn't
// ported yet; every run here is deterministic and easy to reason about while this is still
// being verified live.
import { requestStop, clearStop, isStopRequested, sleepWithStop } from "./adb-exec.mjs";
import { closeUi2Driver, getUi2Driver } from "./ui2.mjs";
import { cleanupLocalTempFile, resolveAndDownloadMedia } from "./media-source.mjs";
import { postFlow } from "./flows/post-flow.mjs";
import { doSetup } from "./flows/setup.mjs";
import { doLoop } from "./flows/loop.mjs";
import { doFlow2 } from "./flows/flow2.mjs";
import { warmupFeed } from "./flows/warmup.mjs";
import { rotateVpn } from "./flows/vpn.mjs";
import { cleanupDevice } from "./flows/cleanup.mjs";
import { forceStopTikTok, openTikTok } from "./tiktok-app.mjs";

const activeRuns = new Map(); // deviceId -> { startedAt, promise }
const TIKTOK_FLOW_START_ATTEMPTS = 2;

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

const COHORT_READY_TIMEOUT_MS = boundedInteger(
  process.env.BLUE_VIRAL_ADB_COHORT_READY_TIMEOUT_MS,
  600_000,
  30_000,
  3_600_000,
);

// A shared start barrier for Start All. Every device establishes its UiAutomator2 session
// first, then the healthy devices enter Flow together. Slow USB installs no longer let the
// first two phones get minutes ahead while the remaining phones are still creating sessions.
export function createRunCohort(deviceIds = [], { timeoutMs = COHORT_READY_TIMEOUT_MS } = {}) {
  const members = new Set(deviceIds.map((value) => String(value || "").trim()).filter(Boolean));
  const settled = new Set();
  let released = members.size === 0;
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  if (released) release();
  const timer = released ? null : setTimeout(() => {
    released = true;
    release();
  }, timeoutMs);
  timer?.unref?.();

  function markSettled(deviceId) {
    if (!members.has(deviceId)) return;
    settled.add(deviceId);
    if (!released && settled.size >= members.size) {
      released = true;
      if (timer) clearTimeout(timer);
      release();
    }
  }

  return {
    size: members.size,
    markSkipped(deviceId) {
      markSettled(deviceId);
    },
    async prepare(deviceId, prepare, log = () => {}) {
      if (!members.has(deviceId)) return prepare();
      let preparationError = null;
      log(`เตรียมระบบพร้อมกัน ${members.size} เครื่อง — กำลังเชื่อมต่อ Appium`);
      try {
        await prepare();
      } catch (error) {
        preparationError = error;
      } finally {
        markSettled(deviceId);
        log(`เตรียมระบบพร้อม ${settled.size}/${members.size} เครื่อง`);
      }
      await ready;
      if (preparationError) throw preparationError;
    },
  };
}

export function isDeviceRunning(deviceId) {
  return activeRuns.has(deviceId);
}

export function requestDeviceStop(deviceId) {
  requestStop(deviceId);
}

async function runPostOnce(deviceId, cfg, selectedMediaOrder, appBaseUrl, log) {
  if (!cfg.postEnabled) return;
  if (!selectedMediaOrder?.length) { log("Post: ยังไม่ได้เลือกไฟล์จาก Result — ข้าม"); return; }
  const resolved = await resolveAndDownloadMedia(selectedMediaOrder, appBaseUrl);
  if (!resolved.length) { log("Post: ไม่พบไฟล์ที่เลือกไว้ใน Result แล้ว — ข้าม"); return; }
  let mediaIndex = 0;
  try {
    for (; mediaIndex < resolved.length; mediaIndex += 1) {
      const media = resolved[mediaIndex];
      if (isStopRequested(deviceId)) break;
      try {
        await postFlow(deviceId, media, { ...cfg, appBaseUrl }, { log });
      } catch (error) {
        log(`Post: ข้าม "${media.title}" — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    // postFlow releases files it attempted. Release any prefetched files left behind when a
    // device is stopped before reaching them, otherwise a batch cancellation pins the cache.
    await Promise.all(resolved.slice(mediaIndex).map((media) => (
      cleanupLocalTempFile(media.localFilePath, media.cacheKey)
    )));
  }
}

async function openTikTokWithTiming(deviceId, flowLabel, log) {
  const startedAt = Date.now();
  const opened = await openTikTok(deviceId, {
    onRecovery: (message) => log(`${flowLabel}: ${message}`),
  });
  const elapsedSeconds = (Date.now() - startedAt) / 1_000;
  if (opened && elapsedSeconds >= 5) log(`${flowLabel}: TikTok พร้อมใน ${elapsedSeconds.toFixed(1)} วิ`);
  return opened;
}

async function prepareTikTokFlow(deviceId, flowLabel, log) {
  for (let attempt = 1; attempt <= TIKTOK_FLOW_START_ATTEMPTS; attempt += 1) {
    if (isStopRequested(deviceId)) return false;
    await cleanupDevice(deviceId);
    if (await openTikTokWithTiming(deviceId, flowLabel, log)) return true;

    // openTikTok already performs one in-launch recovery. If that whole launch still fails,
    // terminate TikTok once more and restart this Flow from its cleanup step, as requested.
    await forceStopTikTok(deviceId);
    if (attempt < TIKTOK_FLOW_START_ATTEMPTS) {
      log(`${flowLabel}: เปิด TikTok ไม่สำเร็จ — force-stop แล้วเริ่ม Flow ใหม่ (${attempt + 1}/${TIKTOK_FLOW_START_ATTEMPTS})`);
    }
  }
  log(`${flowLabel}: เปิด TikTok ไม่สำเร็จหลังเริ่ม Flow ใหม่`);
  return false;
}

async function runF1Once(deviceId, cfg, log) {
  for (let round = 0; round < cfg.rounds; round += 1) {
    if (isStopRequested(deviceId)) return;
    log(`F1: รอบที่ ${round + 1}/${cfg.rounds}`);
    if (!(await prepareTikTokFlow(deviceId, "F1", log))) return;
    if (cfg.f1WarmupMinutes > 0) {
      await warmupFeed(deviceId, { minutes: cfg.f1WarmupMinutes, minWatchSeconds: cfg.f1MinWatchSeconds, maxWatchSeconds: cfg.f1MaxWatchSeconds, log });
    }
    if (isStopRequested(deviceId)) return;
    const opened = await doSetup(deviceId, cfg, { log });
    if (opened) await doLoop(deviceId, cfg, { log });
    await rotateVpn(deviceId, { log }).catch(() => {});
    if (round < cfg.rounds - 1 && cfg.waitAfterLoopMs > 0) {
      log(`F1: พัก ${Math.round(cfg.waitAfterLoopMs / 1000)} วิ ก่อนรอบถัดไป`);
      if (!(await sleepWithStop(deviceId, cfg.waitAfterLoopMs))) return;
    }
  }
}

async function runF2Once(deviceId, cfg, log) {
  for (let round = 0; round < cfg.flow2Rounds; round += 1) {
    if (isStopRequested(deviceId)) return;
    log(`F2: รอบที่ ${round + 1}/${cfg.flow2Rounds}`);
    if (!(await prepareTikTokFlow(deviceId, "F2", log))) return;
    if (cfg.flow2WarmupMinutes > 0) {
      await warmupFeed(deviceId, { minutes: cfg.flow2WarmupMinutes, minWatchSeconds: cfg.flow2MinWatchSeconds, maxWatchSeconds: cfg.flow2MaxWatchSeconds, log });
    }
    if (isStopRequested(deviceId)) return;
    await doFlow2(deviceId, cfg, { log });
    await rotateVpn(deviceId, { log }).catch(() => {});
    if (round < cfg.flow2Rounds - 1 && cfg.flow2WaitNextRoundMs > 0) {
      log(`F2: พัก ${Math.round(cfg.flow2WaitNextRoundMs / 1000)} วิ ก่อนรอบถัดไป`);
      if (!(await sleepWithStop(deviceId, cfg.flow2WaitNextRoundMs))) return;
    }
  }
}

async function runSequence(deviceId, cfg, selectedMediaOrder, appBaseUrl, log) {
  await runPostOnce(deviceId, cfg, selectedMediaOrder, appBaseUrl, log);
  if (isStopRequested(deviceId)) return;
  if (cfg.runF1) await runF1Once(deviceId, cfg, log);
  if (isStopRequested(deviceId)) return;
  if (cfg.runF1 && cfg.runF2 && cfg.waitAfterF1ToF2Ms > 0) {
    if (!(await sleepWithStop(deviceId, cfg.waitAfterF1ToF2Ms))) return;
  }
  if (cfg.runF2) await runF2Once(deviceId, cfg, log);
}

// Claims the device for one task: registers it as running (so Start on the /tiktok-adb page and
// a second Auto React cannot double-drive the same phone), routes Stop to it, and releases the
// UiAutomator2 session when the task ends. The task receives a `log` that never throws.
// Fire-and-forget: callers track completion via isDeviceRunning().
export function runDeviceTask(deviceId, task, { onLog = () => {} } = {}) {
  if (activeRuns.has(deviceId)) throw new Error(`Device ${deviceId} is already running`);
  clearStop(deviceId);
  const log = (message) => { try { onLog(message); } catch { /* logging must never crash the run */ } };
  const promise = Promise.resolve()
    .then(() => task(log))
    .catch((error) => log(`เกิดข้อผิดพลาด — ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      // Publish the terminal run state BEFORE waiting for Appium cleanup. The UI polls this
      // map to decide whether Start is available, so keeping the entry until deleteSession()
      // finished made a failed job look Running and forced the user to press Stop first.
      activeRuns.delete(deviceId);
      clearStop(deviceId);
      // closeUi2Driver removes the cached session synchronously before its first await, so a
      // new run can safely create a fresh session while the old driver's delete request drains.
      void closeUi2Driver(deviceId).catch(() => {});
    });
  activeRuns.set(deviceId, { startedAt: new Date().toISOString(), promise });
  return { startedAt: activeRuns.get(deviceId).startedAt };
}

export function startDeviceRun(deviceId, cfg, {
  selectedMediaOrder = [], appBaseUrl, cohort = null, onLog = () => {},
} = {}) {
  return runDeviceTask(deviceId, async (log) => {
    if (cohort) await cohort.prepare(deviceId, () => getUi2Driver(deviceId), log);
    return runSequence(deviceId, cfg, selectedMediaOrder, appBaseUrl, log);
  }, { onLog });
}

export { prepareTikTokFlow };
