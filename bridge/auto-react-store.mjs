// Auto React settings + last run snapshot, persisted next to the other Bridge stores
// (%LOCALAPPDATA%\Blue Viral\auto-react.json). The run itself is driven in memory by
// adb-automation/auto-react-runner.mjs; this file is what the Dashboard shows after a Bridge
// restart (marked "interrupted" - the device tasks did not survive the process).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AUTO_REACT_SETTINGS, normalizeAutoReactSettings } from "../lib/data/auto-react-plan.mjs";

const baseDir = path.resolve(process.env.BLUE_VIRAL_STATE_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Blue Viral"));
const storeFile = path.resolve(process.env.BLUE_VIRAL_AUTO_REACT_FILE || path.join(baseDir, "auto-react.json"));

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readAll() {
  const stored = readJson(storeFile, null);
  const settings = normalizeAutoReactSettings(stored?.settings && typeof stored.settings === "object" ? stored.settings : DEFAULT_AUTO_REACT_SETTINGS);
  const run = stored?.run && typeof stored.run === "object" ? stored.run : null;
  return { version: 1, settings, run };
}

export function readAutoReactSettings() {
  return readAll().settings;
}

export function saveAutoReactSettings(patch = {}) {
  const current = readAll();
  const settings = normalizeAutoReactSettings({ ...current.settings, ...patch });
  writeJson(storeFile, { ...current, settings });
  return settings;
}

export function readAutoReactRun() {
  return readAll().run;
}

// Writes are debounced: the runner updates progress after every follow, and a JSON rewrite per
// tap would be needless churn. The latest snapshot always lands within the window.
let pendingRun;
let flushTimer = null;
export function saveAutoReactRun(run) {
  pendingRun = run;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const current = readAll();
    writeJson(storeFile, { ...current, run: pendingRun });
  }, 300);
  flushTimer.unref?.();
}

export function flushAutoReactRun() {
  if (!flushTimer) return;
  clearTimeout(flushTimer);
  flushTimer = null;
  const current = readAll();
  writeJson(storeFile, { ...current, run: pendingRun });
}

export const AUTO_REACT_FILE = storeFile;
