import assert from "node:assert/strict";
import test from "node:test";
import { planDeviceCareers, usableCareerDevices } from "../lib/data/device-career-plan.mjs";

function devices(n) {
  return Array.from({ length: n }, (_, index) => ({
    serial: `dev${index + 1}`,
    career: `อาชีพ${index + 1}`,
    gender: index % 2 === 0 ? "male" : "female",
    authorized: true,
  }));
}

const counts = (plan) => plan.reduce((map, entry) => map.set(entry.serial, (map.get(entry.serial) || 0) + 1), new Map());

test("5 devices, 5 jobs — every device exactly once", () => {
  const plan = planDeviceCareers(devices(5), 5);
  assert.equal(plan.length, 5);
  assert.equal(counts(plan).size, 5, "all five devices are represented");
  assert.deepEqual([...new Set(counts(plan).values())], [1]);
});

test("10 devices, 5 jobs — five DIFFERENT devices, none twice", () => {
  const plan = planDeviceCareers(devices(10), 5);
  assert.equal(plan.length, 5);
  assert.equal(counts(plan).size, 5, "no device may be drawn twice while others are unused");
});

test("10 devices, 15 jobs — all ten once, then five different ones", () => {
  const plan = planDeviceCareers(devices(10), 15);
  assert.equal(plan.length, 15);
  const used = counts(plan);
  assert.equal(used.size, 10, "every device appears in the full round");
  // One full round for all ten, plus a partial round of five distinct devices.
  assert.equal([...used.values()].filter((n) => n === 2).length, 5);
  assert.equal([...used.values()].filter((n) => n === 1).length, 5);
});

test("10 devices, 20 jobs — every device exactly twice", () => {
  const plan = planDeviceCareers(devices(10), 20);
  assert.equal(plan.length, 20);
  assert.deepEqual([...new Set(counts(planDeviceCareers(devices(10), 20)).values())], [2]);
  assert.equal(counts(plan).size, 10);
});

test("the plan never leaves a device idle while another repeats", () => {
  // The property that matters, checked across a spread of shapes rather than the four examples.
  for (const [deviceCount, jobs] of [[3, 7], [4, 4], [7, 3], [6, 13], [9, 27], [2, 5]]) {
    const plan = planDeviceCareers(devices(deviceCount), jobs);
    assert.equal(plan.length, jobs, `${deviceCount} devices / ${jobs} jobs`);
    const used = [...counts(plan).values()];
    const min = Math.min(...used, jobs >= deviceCount ? Infinity : 0);
    const max = Math.max(...used);
    assert.ok(max - (jobs >= deviceCount ? min : 1) <= 1,
      `${deviceCount} devices / ${jobs} jobs must stay balanced, got ${used.join(",")}`);
  }
});

test("career and gender travel together from the device", () => {
  const plan = planDeviceCareers([
    { serial: "a", career: "ครู", gender: "female", authorized: true },
    { serial: "b", career: "ช่างยนต์", gender: "male", authorized: true },
  ], 2);
  const byCareer = new Map(plan.map((entry) => [entry.career, entry.gender]));
  assert.equal(byCareer.get("ครู"), "female");
  assert.equal(byCareer.get("ช่างยนต์"), "male");
});

test("devices without a career, and unauthorized ones, never take a slot", () => {
  const pool = [
    { serial: "a", career: "ครู", gender: "", authorized: true },
    { serial: "b", career: "   ", gender: "male", authorized: true },      // blank career
    { serial: "c", career: "", gender: "female", authorized: true },       // no career
    { serial: "d", career: "หมอ", gender: "male", authorized: false },     // not authorized
  ];
  assert.deepEqual(usableCareerDevices(pool).map((d) => d.serial), ["a"]);
  const plan = planDeviceCareers(pool, 3);
  assert.equal(plan.length, 3);
  assert.ok(plan.every((entry) => entry.career === "ครู"), "only the one usable device is dealt");
});

test("an unknown gender reads as no preference rather than leaking through", () => {
  const [entry] = planDeviceCareers([{ serial: "a", career: "ครู", gender: "other", authorized: true }], 1);
  assert.equal(entry.gender, "");
});

test("no usable device, or a zero count, plans nothing", () => {
  assert.deepEqual(planDeviceCareers([], 5), []);
  assert.deepEqual(planDeviceCareers(devices(3), 0), []);
  assert.deepEqual(planDeviceCareers([{ serial: "a", career: "", authorized: true }], 5), []);
});

test("rounds are shuffled, not dealt in a fixed order", () => {
  // A fixed random keeps this deterministic; the point is that the round is NOT handed back in
  // pool order, so the same device does not always land on project 1.
  const plan = planDeviceCareers(devices(4), 4, () => 0);
  const order = plan.map((entry) => entry.serial);
  assert.deepEqual(order, ["dev2", "dev3", "dev4", "dev1"]);
  assert.notDeepEqual(order, ["dev1", "dev2", "dev3", "dev4"]);
  assert.deepEqual([...order].sort(), ["dev1", "dev2", "dev3", "dev4"], "still a permutation");
});

test("Auto Play wires the switch to the plan without trusting the client", async () => {
  const { readFile } = await import("node:fs/promises");
  const [client, api, css] = await Promise.all([
    readFile(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/autoplay/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard-v2.css", import.meta.url), "utf8"),
  ]);
  // Two columns: the career text box and the switch, in the same grid the mood/gender row uses.
  assert.match(client, /<span>อาชีพจาก Device<\/span>/);
  assert.match(client, /role="switch"[\s\S]*aria-checked=\{autoPlayCareerFromDevice\}/);
  assert.match(client, /disabled=\{autoPlayCareerFromDevice\}/, "the text box is disabled while the switch is on");
  assert.match(css, /\.bv2-autoplay-switch\{[^}]*height:40px/, "the switch matches the input height beside it");

  // The client sends the device list; the SERVER builds the plan. A crafted body must not be able
  // to hand itself an unbalanced career list.
  assert.match(client, /deviceCareers: autoPlayCareerFromDevice \? careerDevices : undefined/);
  assert.match(api, /planDeviceCareers\(\s*Array\.isArray\(payload\.deviceCareers\)/);
  assert.doesNotMatch(api, /payload\.deviceCareerPlan/);

  // A device's own gender wins for its project; "either" falls back to the panel's choice.
  assert.match(api, /const career = fromDevice\?\.career \|\| requestedCareer \|\| randomAutoplayCareer\(\)/);
  assert.match(api, /const gender = fromDevice\?\.gender/);
});
