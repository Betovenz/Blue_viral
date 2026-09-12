// Turns the careers configured on Device Manager's authorized devices into one career+gender per
// Auto Play project.
//
// The rule the operator asked for is "every device must get its turn before any device gets a
// second one". So the plan is dealt in ROUNDS: floor(count / devices) complete rounds where every
// device appears exactly once, then the leftover is drawn from DISTINCT devices so no device is
// used twice inside that final partial round.
//
//   5 devices, 5 jobs   -> 1 full round                     every device once
//   10 devices, 5 jobs  -> 0 full rounds + 5 distinct       5 different devices
//   10 devices, 15 jobs -> 1 full round + 5 distinct        all 10, then 5 different ones
//   10 devices, 20 jobs -> 2 full rounds                    every device exactly twice
//
// Each round is shuffled independently, so which project lands on which device varies while the
// per-device totals stay balanced.

const GENDERS = new Set(["male", "female"]);

function normalizeDevice(device) {
  const career = typeof device?.career === "string" ? device.career.trim() : "";
  if (!career) return null;
  return {
    serial: typeof device?.serial === "string" ? device.serial : "",
    career,
    // "" means the device accepts either, so it carries no gender preference into the project and
    // the caller's own gender choice stands.
    gender: GENDERS.has(device?.gender) ? device.gender : "",
  };
}

/**
 * Devices that can actually contribute: authorized, and with a career typed in. A device with no
 * career has nothing to give, so it is dropped BEFORE the rounds are counted - otherwise it would
 * take a slot and hand back an empty career.
 */
export function usableCareerDevices(devices = []) {
  return (Array.isArray(devices) ? devices : [])
    .filter((device) => device?.authorized !== false)
    .map(normalizeDevice)
    .filter(Boolean);
}

function shuffled(items, random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

/**
 * @param devices  Device Manager entries: { serial, career, gender, authorized }
 * @param count    how many projects Auto Play is about to create
 * @param random   injectable for tests; defaults to Math.random
 * @returns        exactly `count` entries, or [] when no device has a career
 */
export function planDeviceCareers(devices = [], count = 0, random = Math.random) {
  const pool = usableCareerDevices(devices);
  const total = Number.isInteger(count) && count > 0 ? count : 0;
  if (!pool.length || !total) return [];

  const plan = [];
  const fullRounds = Math.floor(total / pool.length);
  for (let round = 0; round < fullRounds; round += 1) {
    plan.push(...shuffled(pool, random));
  }
  const remainder = total - plan.length;
  if (remainder > 0) plan.push(...shuffled(pool, random).slice(0, remainder));
  return plan;
}
