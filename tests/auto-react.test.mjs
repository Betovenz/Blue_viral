import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  assignClipsToDevices, careerMatchScore, createDeviceRunState, genderCompatible, normalizeAutoReactSettings,
  pendingClips, remainingFlowWork, staggerStartTimes, summarizeRun, DEFAULT_AUTO_REACT_SETTINGS,
} from "../lib/data/auto-react-plan.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("clips are dealt in rounds so a short library is shared evenly, best match first", () => {
  const devices = [
    { serial: "A", career: "หมอ", gender: "male" },
    { serial: "B", career: "ครู", gender: "female" },
    { serial: "C", career: "", gender: "" },
  ];
  const clips = [
    { id: "1", title: "ดราม่า: ครูบ้านนอก", gender: "female" },
    { id: "2", title: "ดราม่า: หมอเวรดึก", gender: "male" },
    { id: "3", title: "ตลก: หมอกับคนไข้", gender: "female" },
    { id: "4", title: "ช่างไฟ", gender: "" },
  ];
  const { assignments, unassigned } = assignClipsToDevices(devices, clips, 5);
  // Four clips, three phones, quota five: everyone gets one before anyone gets a second.
  // Round 1: A takes the male doctor clip, B the female teacher clip, C (no preference) the
  // first clip left in library order. Round 2: A gets the ungendered clip - gender
  // compatibility outranks a career match, so the FEMALE doctor clip is never A's to take.
  assert.deepEqual(assignments.A.map((clip) => clip.id), ["2", "4"]);
  assert.deepEqual(assignments.B.map((clip) => clip.id), ["1"]);
  assert.deepEqual(assignments.C.map((clip) => clip.id), ["3"]);
  assert.equal(unassigned.length, 0);
  assert.equal(careerMatchScore("หมอ", "ดราม่า: หมอเวรดึก") > 0, true);
  assert.equal(genderCompatible("male", "female"), false);
  assert.equal(genderCompatible("", "female"), true);
});

test("quota caps every phone and leftovers stay in the library", () => {
  const devices = [{ serial: "A", career: "", gender: "" }, { serial: "B", career: "", gender: "" }];
  const clips = Array.from({ length: 7 }, (_, index) => ({ id: String(index), title: `clip ${index}`, gender: "" }));
  const { assignments, unassigned } = assignClipsToDevices(devices, clips, 2);
  assert.equal(assignments.A.length, 2);
  assert.equal(assignments.B.length, 2);
  assert.equal(unassigned.length, 3);
});

test("devices start one after another, a random 1-2 minutes apart", () => {
  const times = staggerStartTimes(4, 1_000_000, 1, 2, () => 0.5);
  assert.equal(times[0], 1_000_000);
  for (let index = 1; index < times.length; index += 1) {
    const gap = times[index] - times[index - 1];
    assert.ok(gap >= 60_000 && gap <= 120_000, `gap ${gap}`);
  }
  assert.deepEqual(staggerStartTimes(2, 0, 0, 0), [0, 0]);
});

test("run state carries the targets the cards display: clips x per-round, rounds per loop", () => {
  const device = createDeviceRunState({
    serial: "A", name: "Galaxy A14", career: "หมอ", gender: "male", online: true,
    clips: [{ id: "1", title: "one" }, { id: "2", title: "two" }],
    clipsPerDevice: 5, settings: DEFAULT_AUTO_REACT_SETTINGS, startAt: "2026-09-15T02:00:00.000Z",
  });
  assert.equal(device.loops, 5);
  assert.equal(device.post.target, 5);
  assert.equal(device.f1.target, 150);
  assert.equal(device.f2.target, 500);
  assert.equal(device.f1.perRound, 30);
  assert.equal(pendingClips(device).length, 2);
  device.f1.total = 145;
  device.f2.total = 500;
  assert.deepEqual(remainingFlowWork(device), { f1: 5, f2: 0 });
  const offline = createDeviceRunState({ serial: "B", online: false, clips: [], clipsPerDevice: 5, settings: DEFAULT_AUTO_REACT_SETTINGS });
  assert.equal(offline.phase, "offline");
});

test("run summary totals every phone and picks the soonest next post", () => {
  const run = {
    devices: {
      A: { serial: "A", name: "A", online: true, phase: "f1", post: { done: 2, target: 5 }, f1: { total: 42, target: 150 }, f2: { total: 100, target: 500 }, nextPostAt: "2026-09-15T02:30:00.000Z" },
      B: { serial: "B", name: "B", online: true, phase: "waiting", post: { done: 1, target: 5 }, f1: { total: 30, target: 150 }, f2: { total: 37, target: 500 }, nextPostAt: "2026-09-15T02:10:00.000Z" },
      C: { serial: "C", name: "C", online: true, phase: "done", post: { done: 5, target: 5 }, f1: { total: 150, target: 150 }, f2: { total: 500, target: 500 }, nextPostAt: null },
      D: { serial: "D", name: "D", online: false, phase: "offline", post: { done: 0, target: 5 }, f1: { total: 0, target: 150 }, f2: { total: 0, target: 500 }, nextPostAt: null },
    },
  };
  const summary = summarizeRun(run);
  assert.equal(summary.posted, 8);
  assert.equal(summary.postTarget, 20);
  assert.equal(summary.f1Total, 222);
  assert.equal(summary.f2Total, 637);
  assert.equal(summary.online, 3);
  assert.equal(summary.done, 1);
  assert.equal(summary.nextPost.deviceId, "B");
});

test("settings are bounded and the watch/stagger ranges cannot invert", () => {
  const settings = normalizeAutoReactSettings({ f1PerRound: "abc", f1MinWatch: 40, f1MaxWatch: 10, staggerMinMinutes: 5, staggerMaxMinutes: 1, maxRetries: 999 });
  assert.equal(settings.f1PerRound, 30);
  assert.equal(settings.f1MaxWatch, 40);
  assert.equal(settings.staggerMaxMinutes, 5);
  assert.equal(settings.maxRetries, 20);
});

test("Dashboard is Auto React and the old Dashboard lives on as Generate video", async () => {
  const [ui, page, generate, dashboard, client] = await Promise.all([
    source("../app/ui.tsx"), source("../app/page.tsx"), source("../app/generate-video/page.tsx"),
    source("../app/dashboard-client.tsx"), source("../app/auto-react/auto-react-client.tsx"),
  ]);
  assert.match(ui, /label: "Dashboard", href: "\/"/);
  assert.match(ui, /label: "Generate video", href: "\/generate-video"/);
  assert.match(page, /AutoReactClient/);
  assert.match(generate, /DashboardClient/);
  assert.match(dashboard, /<AppShell active="generate">/);
  assert.match(dashboard, /<h1>Generate video<\/h1>/);
  assert.match(client, /<AppShell active="dashboard">/);
  // The brief's card anatomy: posts, F1/F2 per round with rounds and totals, and the overflow rounds.
  assert.match(client, /rounds=\{\[run\.f1\.rounds, run\.loops\]\}/);
  assert.match(client, /extra=\{run\.f1\.extraRounds\}/);
  assert.match(client, /\(\+\{extra\}\)/);
});

test("the Bridge runner drives Post -> F1 -> F2 per loop on the shared device task with a retry cap", async () => {
  const [runner, runService, bridge, loop, flow2] = await Promise.all([
    source("../bridge/adb-automation/auto-react-runner.mjs"),
    source("../bridge/adb-automation/run-service.mjs"),
    source("../bridge/adb-bridge.mjs"),
    source("../bridge/adb-automation/flows/loop.mjs"),
    source("../bridge/adb-automation/flows/flow2.mjs"),
  ]);
  // One claim mechanism for every run so the ADB page and Auto React can never double-drive a phone.
  assert.match(runService, /export function runDeviceTask\(deviceId, task/);
  assert.match(runner, /runDeviceTask\(serial, async \(\) => \{/);
  assert.match(runner, /await postOneClip\(device, cfg, settings, onLog\);[\s\S]*runFlowRound\(device, "f1"[\s\S]*runFlowRound\(device, "f2"/);
  assert.match(runner, /retries > settings\.maxRetries/);
  assert.match(runner, /extra: true/);
  assert.match(runner, /staggerStartTimes\(online\.length/);
  // Live follow counts come from the flows themselves.
  assert.match(loop, /onFollow\(followSuccess\)/);
  assert.match(flow2, /onFollow\(followSuccess\)/);
  for (const route of ["/auto-react", "/auto-react/settings", "/auto-react/preview", "/auto-react/start", "/auto-react/stop", "/auto-react/device-media", "/auto-react/library"]) {
    assert.ok(bridge.includes(`"${route}"`), `bridge exposes ${route}`);
  }
});

test("the device registry is saved through the ADB bridge, not the Extension bridge", async () => {
  const [store, bridge] = await Promise.all([
    source("../app/device-manager/device-registry-store.ts"),
    source("../bridge/adb-bridge.mjs"),
  ]);
  // A phone authorized in Device Manager reached the Dashboard's eligible list only if the
  // Extension bridge happened to be up to persist it - the ADB bridge, which reads the file, saw
  // nothing. The ADB bridge owns the registry routes now (same store, same file).
  assert.match(store, /localAdbBridgeFetch\(`\/device-registry\$\{path\}`/);
  assert.doesNotMatch(store, /fetch\("\/api\/device-registry"/);
  for (const route of ["/device-registry", "/device-registry/import"]) {
    assert.ok(bridge.includes(`"${route}"`), `adb bridge exposes ${route}`);
  }
  assert.match(bridge, /Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS"/);
  assert.match(bridge, /eligible: Boolean\(entry\?\.authorized && entry\?\.shownOnPost\)/);
});

test("F1 and Warmup swipe past sponsored clips instead of opening the brand profile", async () => {
  const [feedAd, loop, warmup] = await Promise.all([
    source("../bridge/adb-automation/feed-ad.mjs"),
    source("../bridge/adb-automation/flows/loop.mjs"),
    source("../bridge/adb-automation/flows/warmup.mjs"),
  ]);
  // Detected by the app's own label, never an obfuscated id, and bounded so a run of ads
  // back to back cannot spin the loop forever.
  assert.match(feedAd, /text: "สนับสนุน", className: "android\.widget\.Button"/);
  assert.match(feedAd, /MAX_CONSECUTIVE_ADS = 5/);
  assert.doesNotMatch(feedAd, /:id\/i76/);
  // The skip runs BEFORE the profile is opened in F1, and before each watch in Warmup.
  assert.ok(loop.indexOf("await skipSponsoredClips(deviceId, { log });") < loop.indexOf("if (!(await openProfileFromVideo(deviceId))) break;"));
  assert.ok(warmup.indexOf("await skipSponsoredClips(deviceId, { log });") < warmup.indexOf("const watchMs ="));
});
