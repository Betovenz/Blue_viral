"use client";

// Keeps the /tiktok-adb page's live run session alive ACROSS NAVIGATION.
//
// Every page in this app renders its own <AppShell>, so moving to another page unmounts the
// whole tiktok-adb client and React throws away all of its state. Two things were lost that
// way, and both made a run that was still going look like it had been wiped:
//
//   - logLines: held in useState, so the log panel came back empty.
//   - runStates: only ever written by the Start/Stop handlers, never rehydrated from the
//     Bridge, so on return it was {} - the log poller exits early when nothing is running, so
//     it never restarted, and Start/Stop showed "Start" for a device that was mid-run.
//
// The device keeps running the whole time (it is the ADB Bridge's job, not the page's), so the
// only real problem is that the page forgot. This module remembers instead of the component:
//
//   - a module-level cache, which survives client-side navigation (the JS context is kept), and
//   - a sessionStorage mirror, which additionally survives a hard reload / restored tab.
//
// seenCursors is stored alongside the lines so returning to the page resumes after the exact
// Bridge-side entry last copied. A line count cannot do this once the Bridge's ring buffer is
// full because its length then stays constant while old entries are replaced by new ones.

const STORAGE_KEY = "blueviral.tiktokAdb.runSession.v1";
const MAX_LINES = 500;

export type RunSession = {
  logLines: string[];
  logOrder: "newest-first";
  seenCounts: Record<string, number>;
  seenCursors: Record<string, string>;
};

const empty = (): RunSession => ({ logLines: [], logOrder: "newest-first", seenCounts: {}, seenCursors: {} });

let cache: RunSession | null = null;

function read(): RunSession {
  if (cache) return cache;
  if (typeof window === "undefined") return empty();
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as Partial<RunSession> : null;
    const storedLines = Array.isArray(parsed?.logLines) ? parsed.logLines.filter((line) => typeof line === "string") : [];
    cache = {
      // Sessions saved by the old build were oldest-first. Migrate them once so
      // the newest line is immediately visible at the top after an update.
      logLines: parsed?.logOrder === "newest-first" ? storedLines : storedLines.reverse(),
      logOrder: "newest-first",
      seenCounts: parsed?.seenCounts && typeof parsed.seenCounts === "object" ? { ...parsed.seenCounts } : {},
      seenCursors: parsed?.seenCursors && typeof parsed.seenCursors === "object" ? { ...parsed.seenCursors } : {},
    };
  } catch {
    // Private mode, quota, or a value written by an older build - start clean rather than
    // taking the page down over a cosmetic cache.
    cache = empty();
  }
  return cache;
}

function write(next: RunSession) {
  cache = next;
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable/full: the module-level cache still carries the session across
    // navigation, which is the case this exists for. Only a hard reload loses it.
  }
}

export function readRunSession(): RunSession {
  const current = read();
  return {
    logLines: [...current.logLines],
    logOrder: "newest-first",
    seenCounts: { ...current.seenCounts },
    seenCursors: { ...current.seenCursors },
  };
}

// UI order is newest-first, so trim the oldest entries from the END. This is a rolling
// window: the 501st new line takes index 0 and removes the old index 499.
export function saveLogLines(logLines: string[]) {
  const current = read();
  write({ ...current, logLines: logLines.slice(0, MAX_LINES) });
}

export function saveSeenCounts(seenCounts: Record<string, number>) {
  const current = read();
  write({ ...current, seenCounts: { ...seenCounts } });
}

export function saveSeenCursors(seenCursors: Record<string, string>) {
  const current = read();
  write({ ...current, seenCursors: { ...seenCursors } });
}

export function clearRunSession() {
  write(empty());
}
