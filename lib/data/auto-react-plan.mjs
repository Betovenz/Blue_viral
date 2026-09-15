// Auto React planning and progress arithmetic. Pure functions with no I/O so the Bridge runner,
// the Dashboard page and the tests all agree on the same numbers.
//
// The flow per device is: Post one clip -> F1 one round -> F2 one round -> next loop. One loop
// per clip, so a device given 5 clips runs 5 loops, and "รอบ" for F1/F2 counts loops, never a
// separately configured round count. After the last loop, any flow still short of its target
// (clips x per-round) gets extra rounds until it reaches it, shown as "5/5 (+2)".

export const DEFAULT_AUTO_REACT_SETTINGS = Object.freeze({
  f1PerRound: 30,
  f1WarmupFeed: 10,
  f1MinWatch: 15,
  f1MaxWatch: 30,
  f2PerRound: 100,
  f2WaitAfterF1: 10,
  f2WarmupFeed: 10,
  f2MinWatch: 15,
  f2MaxWatch: 30,
  staggerMinMinutes: 1,
  staggerMaxMinutes: 2,
  maxRetries: 5,
  delayShort: 800,
  delayMed: 1200,
  delayLong: 1500,
  // "" means "use the built-in default pool" (lib/data/adb-text-pools.mjs).
  captionPool: "",
  searchPool: "",
  commentPool: "",
});

function bounded(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function text(value, limit) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

export function normalizeAutoReactSettings(raw = {}) {
  const d = DEFAULT_AUTO_REACT_SETTINGS;
  const next = {
    f1PerRound: bounded(raw.f1PerRound, d.f1PerRound, 1, 500),
    f1WarmupFeed: bounded(raw.f1WarmupFeed, d.f1WarmupFeed, 0, 120),
    f1MinWatch: bounded(raw.f1MinWatch, d.f1MinWatch, 1, 300),
    f1MaxWatch: bounded(raw.f1MaxWatch, d.f1MaxWatch, 1, 300),
    f2PerRound: bounded(raw.f2PerRound, d.f2PerRound, 1, 1000),
    f2WaitAfterF1: bounded(raw.f2WaitAfterF1, d.f2WaitAfterF1, 0, 240),
    f2WarmupFeed: bounded(raw.f2WarmupFeed, d.f2WarmupFeed, 0, 120),
    f2MinWatch: bounded(raw.f2MinWatch, d.f2MinWatch, 1, 300),
    f2MaxWatch: bounded(raw.f2MaxWatch, d.f2MaxWatch, 1, 300),
    staggerMinMinutes: bounded(raw.staggerMinMinutes, d.staggerMinMinutes, 0, 60),
    staggerMaxMinutes: bounded(raw.staggerMaxMinutes, d.staggerMaxMinutes, 0, 60),
    maxRetries: bounded(raw.maxRetries, d.maxRetries, 0, 20),
    delayShort: bounded(raw.delayShort, d.delayShort, 100, 10_000),
    delayMed: bounded(raw.delayMed, d.delayMed, 100, 10_000),
    delayLong: bounded(raw.delayLong, d.delayLong, 100, 10_000),
    captionPool: text(raw.captionPool, 20_000),
    searchPool: text(raw.searchPool, 5_000),
    commentPool: text(raw.commentPool, 10_000),
  };
  if (next.f1MaxWatch < next.f1MinWatch) next.f1MaxWatch = next.f1MinWatch;
  if (next.f2MaxWatch < next.f2MinWatch) next.f2MaxWatch = next.f2MinWatch;
  if (next.staggerMaxMinutes < next.staggerMinMinutes) next.staggerMaxMinutes = next.staggerMinMinutes;
  return next;
}

// ---- career / gender matching (same rules as the /tiktok-adb "กระจายงาน" button) ----------

// A device is tagged with a career in the Device Manager; distribution should hand it the clips
// about that career. Thai runs words together with no spaces and the career is usually written
// short in a clip title, so: strip the marks that differ between spellings, then score by the
// longest LEADING run of the career that appears in the title.
const CAREER_MATCH_MIN_CHARS = 4;

function normalizeThai(value) {
  // U+0E47-U+0E4E is mai taikhu, the four tone marks and thanthakhat.
  return String(value || "").toLowerCase().replace(/[\s็-๎]/g, "");
}

// Either side unset ("" = accepts anything) is compatible.
export function genderCompatible(deviceGender, clipGender) {
  if (!deviceGender || !clipGender) return true;
  return deviceGender === clipGender;
}

export function careerMatchScore(career, title) {
  const wanted = normalizeThai(career);
  const haystack = normalizeThai(title);
  if (!wanted || !haystack) return 0;
  for (let length = wanted.length; length >= 1; length -= 1) {
    // The floor applies only when the career is being SHORTENED, never to the whole word, so
    // the 3-letter careers ("ครู", "เชฟ") still match while "นัก" alone never does.
    if (length < wanted.length && length < CAREER_MATCH_MIN_CHARS) break;
    if (haystack.includes(wanted.slice(0, length))) return length;
  }
  return 0;
}

// ---- distribution -------------------------------------------------------------------------

/**
 * Deals `perDevice` clips to every device as evenly as possible. Dealt in ROUNDS - every
 * device gets its first clip before any device gets a second - so a short library is shared
 * out rather than exhausted by the first device in line. Within a round each device takes its
 * best remaining clip: gender compatibility first, then career match, then library order.
 *
 * @param devices [{ serial, career, gender }] in start order
 * @param clips   [{ id, title, gender }] unposted, library order
 * @returns { assignments: { [serial]: clip[] }, unassigned: clip[] }
 */
export function assignClipsToDevices(devices = [], clips = [], perDevice = 1) {
  const quota = Math.max(0, Math.trunc(Number(perDevice) || 0));
  const remaining = clips.map((clip, index) => ({ clip, index }));
  const assignments = {};
  for (const device of devices) assignments[device.serial] = [];
  for (let round = 0; round < quota; round += 1) {
    for (const device of devices) {
      if (!remaining.length) break;
      let bestAt = -1;
      let best = null;
      for (let at = 0; at < remaining.length; at += 1) {
        const entry = remaining[at];
        const genderOk = genderCompatible(device.gender, entry.clip.gender || "") ? 1 : 0;
        const score = device.career ? careerMatchScore(device.career, entry.clip.title || "") : 0;
        const candidate = { genderOk, score, index: entry.index };
        if (!best
          || candidate.genderOk > best.genderOk
          || (candidate.genderOk === best.genderOk && candidate.score > best.score)
          || (candidate.genderOk === best.genderOk && candidate.score === best.score && candidate.index < best.index)) {
          best = candidate;
          bestAt = at;
        }
      }
      if (bestAt === -1) break;
      assignments[device.serial].push(remaining[bestAt].clip);
      remaining.splice(bestAt, 1);
    }
  }
  return { assignments, unassigned: remaining.map((entry) => entry.clip) };
}

// ---- stagger ------------------------------------------------------------------------------

/**
 * Start times for devices started one after another, each a random 1-2 minutes (per settings)
 * after the previous one. The first starts immediately.
 */
export function staggerStartTimes(count, startMs, minMinutes, maxMinutes, random = Math.random) {
  const times = [];
  const min = Math.max(0, Number(minMinutes) || 0) * 60_000;
  const max = Math.max(min, (Number(maxMinutes) || 0) * 60_000);
  let cursor = startMs;
  for (let index = 0; index < count; index += 1) {
    if (index > 0) cursor += min + Math.floor(random() * (max - min + 1));
    times.push(cursor);
  }
  return times;
}

// ---- per-device run state -----------------------------------------------------------------

export function createDeviceRunState({ serial, name, career, gender, online, clips, clipsPerDevice, settings, startAt }) {
  const loops = Math.max(0, Math.trunc(Number(clipsPerDevice) || 0));
  return {
    serial,
    name: name || "",
    career: career || "",
    gender: gender || "",
    online: Boolean(online),
    // "queue" until the stagger start, then post/f1/f2/waiting per loop, "done" at the end.
    phase: online ? "queue" : "offline",
    loop: 0,
    loops,
    media: (clips || []).map((clip) => ({ id: clip.id, title: clip.title || clip.id, status: "pending", postedAt: null })),
    post: { done: 0, target: loops },
    f1: { inRound: 0, perRound: settings.f1PerRound, rounds: 0, extraRounds: 0, total: 0, target: loops * settings.f1PerRound },
    f2: { inRound: 0, perRound: settings.f2PerRound, rounds: 0, extraRounds: 0, total: 0, target: loops * settings.f2PerRound },
    // Consecutive failures of the step currently running; resets when a step succeeds or is
    // given up on.
    retries: { post: 0, f1: 0, f2: 0 },
    startAt: startAt || null,
    nextPostAt: null,
    startedAt: null,
    finishedAt: null,
    lastMessage: "",
    lastError: "",
    updatedAt: new Date().toISOString(),
  };
}

export function pendingClips(device) {
  return (device?.media || []).filter((clip) => clip.status === "pending");
}

// What is still owed after the loops: the follow shortfall each flow must top up.
export function remainingFlowWork(device) {
  return {
    f1: Math.max(0, (device?.f1?.target || 0) - (device?.f1?.total || 0)),
    f2: Math.max(0, (device?.f2?.target || 0) - (device?.f2?.total || 0)),
  };
}

export function summarizeRun(run) {
  const devices = Object.values(run?.devices || {});
  const sum = (pick) => devices.reduce((total, device) => total + (pick(device) || 0), 0);
  let nextPost = null;
  for (const device of devices) {
    if (!device.nextPostAt || device.phase === "done" || device.phase === "offline" || device.phase === "stopped") continue;
    if (!nextPost || device.nextPostAt < nextPost.at) nextPost = { deviceId: device.serial, at: device.nextPostAt, name: device.name || device.serial };
  }
  return {
    posted: sum((device) => device.post?.done),
    postTarget: sum((device) => device.post?.target),
    f1Total: sum((device) => device.f1?.total),
    f1Target: sum((device) => device.f1?.target),
    f2Total: sum((device) => device.f2?.total),
    f2Target: sum((device) => device.f2?.target),
    online: devices.filter((device) => device.online).length,
    total: devices.length,
    done: devices.filter((device) => device.phase === "done").length,
    nextPost,
  };
}
