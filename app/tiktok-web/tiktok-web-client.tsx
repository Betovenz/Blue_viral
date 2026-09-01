"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import {
  AlertTriangle, ArrowLeftRight, Bot, CalendarClock, CheckCircle2, CircleAlert, Clock3, FileVideo2, Globe2,
  Info, ListPlus, LoaderCircle, LockKeyhole, Pencil, Play, RefreshCw, Save, ScrollText, Search,
  Send, Shuffle, Square, Trash2, Upload, UserRound, X,
} from "lucide-react";
import { localBridgeFetch } from "@/lib/client/local-bridge";
import { loadPageSettings, overwritePageSettings } from "@/lib/client/page-settings";
import { normalizeTikTokHashtags, normalizeTikTokPostCopy, randomTikTokPostCopy } from "@/lib/data/tiktok-copy-randomizer.mjs";
import { autoplayTikTokCareer, tikTokResultDisplayTitle, tikTokResultSuggestedCaption } from "@/lib/data/tiktok-result-copy.mjs";
import { AppShell } from "../ui";
import styles from "./tiktok-web.module.css";

type ResultMetadata = Record<string, unknown>;
type ResultRow = {
  id: string;
  projectTitle: string;
  projectCareer?: string | null;
  projectSummary?: string | null;
  outputUrl?: string | null;
  durationSeconds?: number | null;
  status: string;
  metadata?: ResultMetadata | null;
};

type Clip = {
  id: string;
  label: string;
  mediaUrl: string;
  source: "result" | "upload";
  resultId?: string;
  career: string;
  caption: string;
  suggestedCaption: string;
  suggestedHashtags: string[];
};

type TikTokAccount = {
  installId: string;
  extensionRole?: "main" | "tiktok" | "";
  profileLabel: string;
  uniqueId: string;
  nickname: string;
  avatar: string;
  loginState: "signed_in" | "signed_out" | "unknown" | "offline";
  connected: boolean;
  scannedAt: string;
  extensionVersion?: string | null;
};

type PublishMode = "prepare" | "post" | "schedule";
type CaptionMode = "ai" | "random";
type JobStatus = "queued" | "publishing" | "done" | "failed" | "stopped";

type PostJob = {
  id: string;
  label: string;
  mediaUrl: string;
  resultId?: string;
  caption: string;
  hashtags: string[];
  finalize: PublishMode;
  scheduleAt: string;
  scheduleManual?: boolean;
  account: TikTokAccount | null;
  status: JobStatus;
  error: string;
  result?: { prepared?: boolean; posted?: boolean; scheduled?: boolean; steps?: string[]; submittedCaption?: string; note?: string } | null;
};

type TikTokStatus = {
  bridgeConnected: boolean;
  extensionVersion: string | null;
  profileLabel: string | null;
  loginState: "signed_in" | "signed_out" | "unknown" | "offline";
  ready: boolean;
};

type TikTokLog = {
  id: string;
  at: string;
  level: "info" | "warn" | "error";
  stage: string;
  message: string;
  metadata?: Record<string, string>;
};

const JOBS_KEY = "blue-viral.tiktok-web.jobs.v2";
const LEGACY_SETTINGS_KEY = "blue-viral.tiktok-web.settings.v2";

function id(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 9)}`;
}

function errorMessage(payload: unknown, fallback: string) {
  if (!payload || typeof payload !== "object") return fallback;
  const value = payload as { error?: string | { message?: string }; message?: string };
  if (typeof value.error === "string") return value.error;
  if (value.error && typeof value.error === "object" && typeof value.error.message === "string") return value.error.message;
  return typeof value.message === "string" ? value.message : fallback;
}

function metadataText(metadata: ResultMetadata | null | undefined, keys: string[]) {
  for (const key of keys) {
    const value = metadata?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function metadataTags(metadata: ResultMetadata | null | undefined) {
  for (const key of ["tiktokHashtags", "hashtags", "socialHashtags", "tags"]) {
    const value = metadata?.[key];
    if (Array.isArray(value)) return normalizeTikTokHashtags(value.map(String));
    if (typeof value === "string" && value.trim()) return normalizeTikTokHashtags(value);
  }
  return [];
}

function suggestFromResult(result: ResultRow) {
  const explicitCaption = metadataText(result.metadata, ["tiktokCaption", "socialCaption", "caption", "postCaption"]);
  const autoplayCareer = autoplayTikTokCareer(result);
  // Auto Play stores a descriptive internal summary for the project runner, but that text is
  // not public post copy. Its TikTok title and caption are intentionally the career only.
  const caption = autoplayCareer || explicitCaption || tikTokResultSuggestedCaption(result);
  const explicitTags = metadataTags(result.metadata);
  const careerTag = String(result.projectCareer || "").replace(/[^\p{L}\p{M}\p{N}_]+/gu, "");
  const titleTag = tikTokResultDisplayTitle(result).replace(/[^\p{L}\p{M}\p{N}_]+/gu, "").slice(0, 40);
  return {
    caption,
    hashtags: explicitTags.length ? explicitTags : normalizeTikTokHashtags([careerTag, titleTag, "เรื่องราวอาชีพ", "กำลังใจ", "แรงบันดาลใจ"]),
  };
}

function addMinutes(value: string, minutes: number) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  const next = new Date(time + minutes * 60_000);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T${pad(next.getHours())}:${pad(next.getMinutes())}`;
}

function nowPlusMinutes(minutes: number) {
  const next = new Date(Date.now() + minutes * 60_000);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T${pad(next.getHours())}:${pad(next.getMinutes())}`;
}

const THAI_MONTHS_SHORT = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];

function formatScheduleChip(value: string) {
  const [datePart, timePart] = value.split("T");
  if (!datePart || !timePart) return "";
  const [year, month, day] = datePart.split("-").map(Number);
  if (!year || !month || !day) return "";
  return `${day} ${THAI_MONTHS_SHORT[month - 1] || ""} ${timePart.slice(0, 5)} น.`;
}

const MIN_SCHEDULE_LEAD_MINUTES = 20;

function isScheduleLeadOk(value: string) {
  if (!value) return true;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return true;
  return time - Date.now() >= MIN_SCHEDULE_LEAD_MINUTES * 60_000;
}

function jobScheduleOrder(a: PostJob, b: PostJob) {
  if (a.finalize === "schedule" && b.finalize === "schedule" && a.scheduleAt && b.scheduleAt) {
    return a.scheduleAt.localeCompare(b.scheduleAt);
  }
  return 0;
}

function modeLabel(mode: PublishMode) {
  if (mode === "post") return "โพสต์ทันที";
  if (mode === "schedule") return "ตั้งเวลา";
  return "เตรียมไว้ตรวจสอบ";
}

function statusLabel(status: JobStatus) {
  return ({ queued: "รอทำ", publishing: "กำลังทำ", done: "สำเร็จ", failed: "ไม่สำเร็จ", stopped: "หยุดแล้ว" })[status];
}

function LogLevelIcon({ level }: { level: TikTokLog["level"] }) {
  if (level === "error") return <CircleAlert />;
  if (level === "warn") return <AlertTriangle />;
  return <Info />;
}

function accountLabel(account: TikTokAccount | null) {
  if (!account) return "รอเลือกบัญชีก่อน Run";
  return account.uniqueId ? `@${account.uniqueId}` : account.nickname || account.profileLabel;
}

export default function TikTokWebClient() {
  const [results, setResults] = useState<ResultRow[]>([]);
  const [jobs, setJobs] = useState<PostJob[]>([]);
  const [accounts, setAccounts] = useState<TikTokAccount[]>([]);
  const [selectedInstallId, setSelectedInstallId] = useState("");
  const [accountSearch, setAccountSearch] = useState("");
  const [mode, setMode] = useState<PublishMode>("post");
  const [captionMode, setCaptionMode] = useState<CaptionMode>("ai");
  const [editingJobId, setEditingJobId] = useState("");
  // One field holds caption and hashtags together, the way it reaches TikTok.
  const [editingCopy, setEditingCopy] = useState("");
  const [editingTimeId, setEditingTimeId] = useState("");
  const [autoSetSchedule, setAutoSetSchedule] = useState(false);
  const [scheduleAt, setScheduleAt] = useState("");
  const [scheduleGap, setScheduleGap] = useState(60);
  const [status, setStatus] = useState<TikTokStatus | null>(null);
  const [logs, setLogs] = useState<TikTokLog[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [logMode, setLogMode] = useState<"general" | "dev">("general");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loadingResults, setLoadingResults] = useState(true);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [running, setRunning] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [finalsPopupOpen, setFinalsPopupOpen] = useState(false);
  const [justAddedIds, setJustAddedIds] = useState<Map<string, PublishMode>>(new Map());
  const [jobAccountPopupId, setJobAccountPopupId] = useState("");
  const [runBlockedOpen, setRunBlockedOpen] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<{ message: string; onConfirm: () => void } | null>(null);
  const [accountPopupOpen, setAccountPopupOpen] = useState(false);
  const stopRequested = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const selectedAccount = useMemo(
    () => accounts.find((account) => account.installId === selectedInstallId) || null,
    [accounts, selectedInstallId],
  );
  const filteredAccounts = useMemo(() => {
    const query = accountSearch.trim().toLocaleLowerCase();
    if (!query) return accounts;
    return accounts.filter((account) => [account.uniqueId, account.nickname, account.profileLabel]
      .some((value) => value.toLocaleLowerCase().includes(query)));
  }, [accountSearch, accounts]);

  const loadResults = useCallback(async () => {
    setLoadingResults(true);
    try {
      const response = await fetch("/api/results", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; data?: { results?: ResultRow[] } };
      if (!response.ok || !payload.ok) throw new Error("โหลด Results ไม่สำเร็จ");
      setResults((payload.data?.results || []).filter((row) => row.status === "completed" && row.outputUrl));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "โหลด Results ไม่สำเร็จ");
    } finally {
      setLoadingResults(false);
    }
  }, []);

  const loadAccounts = useCallback(async (refresh = false) => {
    setLoadingAccounts(true);
    try {
      const response = await localBridgeFetch(`/api/tiktok/accounts${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; error?: unknown; data?: { accounts?: TikTokAccount[] } };
      const rows = payload.data?.accounts || [];
      setAccounts(rows);
      setSelectedInstallId((current) => rows.some((row) => row.installId === current)
        ? current
        : rows.find((row) => row.connected && row.loginState === "signed_in")?.installId || "");
      if (!response.ok || !payload.ok) throw new Error(errorMessage(payload, "โหลดบัญชี TikTok ไม่สำเร็จ"));
      if (refresh) setNotice(`สแกนพบ ${rows.length} บัญชี/โปรไฟล์ TikTok`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "โหลดบัญชี TikTok ไม่สำเร็จ");
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const response = await localBridgeFetch("/api/tiktok/post-web/status", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; data?: TikTokStatus };
      if (!response.ok || !payload.ok || !payload.data) throw new Error("อ่านสถานะ TikTok ไม่สำเร็จ");
      setStatus(payload.data);
    } catch {
      setStatus({ bridgeConnected: false, extensionVersion: null, profileLabel: null, loginState: "offline", ready: false });
    }
  }, []);

  const loadLogs = useCallback(async () => {
    try {
      const response = await localBridgeFetch("/api/tiktok/post-web/logs?limit=200", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; data?: { logs?: TikTokLog[] } };
      if (response.ok && payload.ok) setLogs(payload.data?.logs || []);
    } catch {
      // The connection banner already communicates Bridge availability.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    try {
      const savedJobs = JSON.parse(localStorage.getItem(JOBS_KEY) || "[]");
      // Restore the operational Queue once when this page mounts.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (Array.isArray(savedJobs)) setJobs(savedJobs.map((job) => ({
        ...job,
        caption: String(job.caption || ""),
        hashtags: normalizeTikTokHashtags(Array.isArray(job.hashtags) ? job.hashtags : []),
        status: job.status === "publishing" ? "stopped" : job.status,
      })));
    } catch { /* Invalid legacy Queue state is ignored. */ }
    void (async () => {
      let legacy: Record<string, unknown> = {};
      try { legacy = JSON.parse(localStorage.getItem(LEGACY_SETTINGS_KEY) || "{}"); } catch { legacy = {}; }
      const stored = await loadPageSettings("tiktok-web");
      const settings = Object.keys(stored).length ? stored : legacy;
      if (cancelled) return;
      if (["post", "schedule"].includes(String(settings.mode))) setMode(settings.mode as PublishMode);
      if (settings.captionMode === "ai" || settings.captionMode === "random") setCaptionMode(settings.captionMode);
      else if (typeof settings.autoThink === "boolean") setCaptionMode(settings.autoThink ? "ai" : "random");
      if (typeof settings.scheduleAt === "string") setScheduleAt(settings.scheduleAt);
      if (Number.isFinite(Number(settings.scheduleGap))) setScheduleGap(Number(settings.scheduleGap));
      if (typeof settings.autoSetSchedule === "boolean") setAutoSetSchedule(settings.autoSetSchedule);
      if (typeof settings.selectedInstallId === "string") setSelectedInstallId(settings.selectedInstallId);
      setHydrated(true);
    })();
    void loadResults();
    void loadAccounts(false);
    void refreshStatus();
    return () => { cancelled = true; };
  }, [loadAccounts, loadResults, refreshStatus]);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(JOBS_KEY, JSON.stringify(jobs));
  }, [jobs, hydrated]);

  useEffect(() => {
    if (!results.length) return;
    const autoplayByResultId = new Map(results
      .map((result) => [result.id, autoplayTikTokCareer(result)] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[1])));
    if (!autoplayByResultId.size) return;
    // Migrate Queue rows already saved by an older build so a reload fixes the visible title
    // and caption instead of requiring the user to delete and add every Final again.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setJobs((current) => {
      let changed = false;
      const next = current.map((job) => {
        const career = job.resultId ? autoplayByResultId.get(job.resultId) : "";
        if (!career || (job.label === career && job.caption === career)) return job;
        changed = true;
        return { ...job, label: career, caption: career };
      });
      return changed ? next : current;
    });
  }, [results]);

  useEffect(() => {
    if (!hydrated) return;
    overwritePageSettings("tiktok-web", {
      mode, captionMode, scheduleAt, scheduleGap, autoSetSchedule, selectedInstallId,
    });
  }, [autoSetSchedule, captionMode, hydrated, mode, scheduleAt, scheduleGap, selectedInstallId]);
  useEffect(() => {
    if (!showLogs && !running) return;
    const initial = window.setTimeout(() => void loadLogs(), 0);
    const timer = window.setInterval(() => void loadLogs(), 2_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [loadLogs, running, showLogs]);

  const counts = useMemo(() => ({
    total: jobs.length,
    done: jobs.filter((job) => job.status === "done").length,
    failed: jobs.filter((job) => ["failed", "stopped"].includes(job.status)).length,
  }), [jobs]);

  const sortedJobs = useMemo(() => [...jobs].sort(jobScheduleOrder), [jobs]);

  const belowLeadJobs = jobs.filter((job) => ["queued", "failed", "stopped"].includes(job.status)
    && job.finalize === "schedule" && !isScheduleLeadOk(job.scheduleAt));

  useEffect(() => {
    if (!hydrated || !autoSetSchedule || mode !== "schedule") return;
    applyScheduleToQueue(true);
  }, [autoSetSchedule, hydrated, mode, scheduleAt, scheduleGap]);

  async function addResult(result: ResultRow, queuedAt: number, finalizeOverride?: PublishMode) {
    if (!result.outputUrl) return;
    const suggestion = suggestFromResult(result);
    const autoplayCareer = autoplayTikTokCareer(result);
    await enqueueClips([{
      id: id("result"),
      label: tikTokResultDisplayTitle(result),
      mediaUrl: result.outputUrl || "",
      source: "result",
      resultId: result.id,
      career: String(result.projectCareer || "").trim(),
      caption: autoplayCareer,
      suggestedCaption: suggestion.caption,
      suggestedHashtags: suggestion.hashtags,
    }], queuedAt, finalizeOverride);
  }

  function quickAddResult(result: ResultRow, finalizeOverride: PublishMode) {
    void addResult(result, Date.now(), finalizeOverride);
    setJustAddedIds((current) => new Map(current).set(result.id, finalizeOverride));
  }

  function openFinalsPopup() {
    setJustAddedIds(new Map());
    setFinalsPopupOpen(true);
  }

  async function uploadFiles(files: FileList | null, queuedAt: number) {
    if (!files?.length || uploading) return;
    if (!queueSettingsValid(files.length, queuedAt)) return;
    setUploading(true); setError(""); setNotice("");
    try {
      const uploaded: Clip[] = [];
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("video/") && !/\.(mp4|webm|mov|m4v)$/i.test(file.name)) {
          throw new Error(`ไฟล์ “${file.name}” ไม่ใช่วิดีโอที่รองรับ`);
        }
        const response = await localBridgeFetch("/api/tiktok/upload", {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) },
          body: file,
        });
        const payload = await response.json() as { ok?: boolean; data?: { mediaUrl?: string } };
        if (!response.ok || !payload.ok || !payload.data?.mediaUrl) throw new Error(errorMessage(payload, `อัปโหลด “${file.name}” ไม่สำเร็จ`));
        uploaded.push({
          id: id("upload"), label: file.name, mediaUrl: payload.data?.mediaUrl || "", source: "upload", career: "",
          caption: "", suggestedCaption: file.name.replace(/\.[^.]+$/, ""), suggestedHashtags: ["BlueViral"],
        });
      }
      await enqueueClips(uploaded, queuedAt);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "อัปโหลดวิดีโอไม่สำเร็จ");
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function refreshOneAccount(installId: string) {
    setLoadingAccounts(true); setError("");
    try {
      const response = await localBridgeFetch("/api/tiktok/accounts/profile", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installId }),
      });
      const payload = await response.json() as { ok?: boolean; data?: { accounts?: TikTokAccount[] } };
      if (!response.ok || !payload.ok) throw new Error(errorMessage(payload, "รีเฟรชบัญชี TikTok ไม่สำเร็จ"));
      setAccounts(payload.data?.accounts || []);
      setNotice("รีเฟรชบัญชี TikTok แล้ว");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "รีเฟรชบัญชี TikTok ไม่สำเร็จ");
    } finally {
      setLoadingAccounts(false);
    }
  }

  function removeAccount(account: TikTokAccount) {
    setConfirmDialog({
      message: `ลบบัญชี ${accountLabel(account)} ออกจากรายการในเครื่องหรือไม่?`,
      onConfirm: () => void performRemoveAccount(account),
    });
  }

  async function performRemoveAccount(account: TikTokAccount) {
    setLoadingAccounts(true); setError("");
    try {
      const response = await localBridgeFetch("/api/tiktok/accounts/delete", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account }),
      });
      const payload = await response.json() as { ok?: boolean; data?: { accounts?: TikTokAccount[] } };
      if (!response.ok || !payload.ok) throw new Error(errorMessage(payload, "ลบบัญชี TikTok ไม่สำเร็จ"));
      const rows = payload.data?.accounts || [];
      setAccounts(rows);
      if (selectedInstallId === account.installId) setSelectedInstallId("");
      setNotice("ลบบัญชีออกจาก cache แล้ว สามารถสแกนใหม่ได้ภายหลัง");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "ลบบัญชี TikTok ไม่สำเร็จ");
    } finally {
      setLoadingAccounts(false);
    }
  }

  function queueSettingsValid(clipCount: number, now: number, financeMode: PublishMode = mode) {
    if (financeMode === "schedule") {
      const first = Date.parse(scheduleAt);
      const existingScheduled = jobs.filter((job) => job.finalize === "schedule").length;
      const last = first + Math.max(0, existingScheduled + clipCount - 1) * scheduleGap * 60_000;
      if (!Number.isFinite(first) || first < now + 20 * 60_000 || last > now + 10 * 24 * 60 * 60_000) {
        setError("เวลาตั้งโพสต์ต้องล่วงหน้าอย่างน้อย 20 นาที และไม่เกิน 10 วัน");
        return false;
      }
    }
    return true;
  }

  async function enqueueClips(queuedClips: Clip[], queuedAt: number, finalizeOverride?: PublishMode) {
    const effectiveMode = finalizeOverride ?? mode;
    if (!queuedClips.length || !queueSettingsValid(queuedClips.length, queuedAt, effectiveMode)) return;
    const scheduleOffset = jobs.filter((job) => job.finalize === "schedule").length;
    const assisted = await Promise.all(queuedClips.map(async (clip) => {
      if (captionMode !== "ai" || clip.caption.trim()) return null;
      try {
        const response = await localBridgeFetch("/api/content-assistant/tiktok-copy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: clip.label, career: clip.career, summary: clip.suggestedCaption }),
          signal: AbortSignal.timeout(45_000),
        });
        const payload = await response.json() as { ok?: boolean; data?: { caption?: string; hashtags?: string[] } };
        if (!response.ok || !payload.ok || !payload.data?.caption) return null;
        const hashtags = normalizeTikTokHashtags(payload.data.hashtags || []);
        return hashtags.length === 5 ? { caption: payload.data.caption.trim(), hashtags } : null;
      } catch {
        // A missing/unreachable key must not block queueing; existing metadata/local copy
        // remains the deterministic fallback.
        return null;
      }
    }));
    const next = queuedClips.map((clip, index): PostJob => {
      const randomCopy = randomTikTokPostCopy({ career: clip.career, suggestedHashtags: clip.suggestedHashtags });
      const aiCopy = assisted[index];
      const aiHashtags = aiCopy?.hashtags || normalizeTikTokHashtags([...clip.suggestedHashtags, ...randomCopy.hashtags]);
      return {
        id: id("tiktok"),
        label: clip.label,
        mediaUrl: clip.mediaUrl,
        resultId: clip.resultId,
        caption: (clip.caption || (captionMode === "ai" ? aiCopy?.caption || clip.suggestedCaption : randomCopy.caption) || randomCopy.caption).trim(),
        hashtags: captionMode === "ai" ? aiHashtags : randomCopy.hashtags,
        finalize: effectiveMode,
        scheduleAt: effectiveMode === "schedule" ? addMinutes(scheduleAt, scheduleGap * (scheduleOffset + index)) : "",
        account: selectedAccount ? { ...selectedAccount } : null,
        status: "queued",
        error: "",
        result: null,
      };
    });
    setJobs((current) => [...current, ...next]);
    setError("");
    setNotice(selectedAccount
      ? `เพิ่ม ${next.length} งานเข้า Queue Post แล้ว และล็อกไว้ที่ ${accountLabel(selectedAccount)}`
      : `เพิ่ม ${next.length} งานเข้า Queue Post แล้ว · เลือกบัญชีก่อนกด Run`);
  }

  function patchJob(jobId: string, patch: Partial<PostJob>) {
    setJobs((current) => current.map((job) => job.id === jobId ? { ...job, ...patch } : job));
  }

  function toggleJobMode(job: PostJob) {
    if (job.finalize === "schedule") {
      patchJob(job.id, { finalize: "post" });
    } else {
      patchJob(job.id, { finalize: "schedule", scheduleAt: job.scheduleAt || scheduleAt || nowPlusMinutes(MIN_SCHEDULE_LEAD_MINUTES) });
    }
  }

  function applyModeToQueue(nextMode: "post" | "schedule") {
    setJobs((current) => current.map((job) => {
      if (job.finalize === nextMode) return job;
      return nextMode === "schedule"
        ? { ...job, finalize: "schedule", scheduleAt: job.scheduleAt || scheduleAt || nowPlusMinutes(MIN_SCHEDULE_LEAD_MINUTES) }
        : { ...job, finalize: "post" };
    }));
  }

  function applyScheduleToQueue(silent = false) {
    if (!scheduleAt) return;
    const scheduleOrder = sortedJobs.filter((job) => job.finalize === "schedule" && !job.scheduleManual).map((job) => job.id);
    if (!scheduleOrder.length) return;
    setJobs((current) => current.map((job) => {
      const index = scheduleOrder.indexOf(job.id);
      return index === -1 ? job : { ...job, scheduleAt: addMinutes(scheduleAt, scheduleGap * index) };
    }));
    if (!silent) setNotice(`ตั้งเวลาให้ ${scheduleOrder.length} งานในคิวตามค่าที่กำหนดแล้ว`);
  }

  function startEditingJob(job: PostJob) {
    setEditingJobId(job.id);
    setEditingCopy([job.caption, job.hashtags.map((tag) => `#${tag}`).join(" ")].filter(Boolean).join(" "));
  }

  function saveEditingJob() {
    const edited = editingCopy.trim();
    if (!editingJobId || !edited) return setError("กรุณาใส่ Caption ก่อนบันทึก");
    // Split the one field back into the caption/hashtag pair the Queue and Bridge work with.
    // This is the same composer the Bridge uses, so an edit cannot smuggle past the five-tag
    // cap or leave a duplicate tag behind.
    const copy = normalizeTikTokPostCopy(edited, [], 5);
    patchJob(editingJobId, { caption: copy.caption.slice(0, 2_200), hashtags: copy.hashtags });
    setEditingJobId("");
    setEditingCopy("");
    setError("");
    setNotice(`บันทึก Caption ใน Queue แล้ว (${copy.hashtags.length}/5 Hashtag)`);
  }

  function runQueue() {
    const pending = jobs.filter((job) => ["queued", "failed", "stopped"].includes(job.status));
    if (!pending.length || running) return;
    if (pending.some((job) => job.finalize === "schedule" && !isScheduleLeadOk(job.scheduleAt))) {
      setError(`มีงานตั้งเวลาไว้น้อยกว่า ${MIN_SCHEDULE_LEAD_MINUTES} นาทีจากตอนนี้ กรุณาแก้เวลาก่อนกด Run Queue`);
      return;
    }
    if (pending.some((job) => !job.account?.installId) && !selectedReady) {
      setRunBlockedOpen(true);
      return;
    }
    const runnable = pending.map((job) => job.account?.installId
      ? job
      : { ...job, account: selectedAccount ? { ...selectedAccount } : null });
    void executeRunQueue(runnable);
  }

  async function executeRunQueue(runnable: PostJob[]) {
    for (const job of runnable) {
      if (!jobs.find((item) => item.id === job.id)?.account?.installId && job.account) patchJob(job.id, { account: job.account });
    }
    setRunning(true); stopRequested.current = false; setError(""); setNotice("");
    try {
      for (const job of runnable) {
        if (stopRequested.current) {
          patchJob(job.id, { status: "stopped" });
          continue;
        }
        patchJob(job.id, { status: "publishing", error: "" });
        try {
          const response = await localBridgeFetch("/api/tiktok/post-web/publish", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jobId: job.id,
              mediaUrl: job.mediaUrl,
              caption: job.caption,
              hashtags: job.hashtags,
              finalize: job.finalize,
              scheduleAt: job.scheduleAt,
              account: job.account,
              basketDisabled: true,
            }),
          });
          const payload = await response.json() as { ok?: boolean; data?: PostJob["result"] };
          if (!response.ok || !payload.ok) throw new Error(errorMessage(payload, "TikTok Web ทำงานไม่สำเร็จ"));
          patchJob(job.id, { status: "done", result: payload.data || null, error: "" });
          if (job.finalize === "post" && payload.data?.posted && job.resultId) {
            fetch(`/api/results?id=${encodeURIComponent(job.resultId)}`, { method: "PATCH" }).catch(() => {});
          }
        } catch (reason) {
          patchJob(job.id, { status: stopRequested.current ? "stopped" : "failed", error: reason instanceof Error ? reason.message : "TikTok Web ทำงานไม่สำเร็จ" });
          if (!stopRequested.current) break;
        }
      }
      setNotice(stopRequested.current ? "หยุด Queue หลังงานปัจจุบันแล้ว" : "Queue ทำงานถึงจุดสิ้นสุดแล้ว");
    } finally {
      setRunning(false);
      void refreshStatus();
      void loadAccounts(false);
      void loadLogs();
      void loadResults();
    }
  }

  function retryFailed() {
    if (running) return;
    setJobs((current) => current.map((job) => ["failed", "stopped"].includes(job.status)
      ? { ...job, status: "queued", error: "", result: null }
      : job));
  }

  const selectedReady = Boolean(selectedAccount?.connected && selectedAccount.loginState === "signed_in");

  return <AppShell active="tiktok-web"><div className={styles.page}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>Unit 1 · TikTok Web</p><h1><Globe2 />โพสต์ TikTok Web</h1></div>
      <div className={`${styles.connection} ${status?.bridgeConnected ? styles.ready : styles.offline}`}>
        <i />
        <div><strong>{status?.bridgeConnected ? "Bridge และ Extension เชื่อมต่อแล้ว" : "Extension ยังไม่พร้อม"}</strong><small>{selectedAccount ? `${accountLabel(selectedAccount)} · ${selectedAccount.profileLabel}` : status?.bridgeConnected ? "เลือกบัญชี TikTok ด้านล่าง" : "เปิด Bridge และ Reconnect Extension"}</small></div>
        <button type="button" onClick={() => { void refreshStatus(); void loadAccounts(false); }} aria-label="ตรวจสถานะอีกครั้ง"><RefreshCw /></button>
      </div>
    </header>

    {(error || notice) && <div className={`${styles.notice} ${error ? styles.noticeError : ""}`} role="status">
      {error ? <CircleAlert /> : <CheckCircle2 />}<span>{error || notice}</span><button type="button" onClick={() => { setError(""); setNotice(""); }}>×</button>
    </div>}

    <div className={styles.layout}>
      <div className={styles.mainColumn}>
        <section className={styles.panel}>
          <div className={styles.sectionHead}><div><h2><FileVideo2 />Completed Finals</h2><p>Final ที่พร้อมโพสต์ทั้งหมด</p></div><b>{results.length} Final</b></div>
          <div className={styles.finalsActions}>
            <button type="button" className={styles.finalsTile} onClick={openFinalsPopup}>
              <strong><ListPlus />เพิ่มจาก Finals</strong>
              <small>เลือกจาก Final ที่มีอยู่แล้ว</small>
            </button>
            <button type="button" className={styles.finalsTileGhost} disabled={uploading} onClick={() => fileInput.current?.click()}>
              <strong>{uploading ? <LoaderCircle className={styles.spin} /> : <Upload />}{uploading ? "กำลังอัปโหลด..." : "อัปโหลดไฟล์ใหม่"}</strong>
              <small>อัปโหลดวิดีโอเข้า Queue โดยตรง</small>
            </button>
            <input ref={fileInput} type="file" accept="video/mp4,video/webm,video/quicktime,.m4v" multiple hidden onChange={(event) => void uploadFiles(event.target.files, Date.now())} />
          </div>
        </section>

        <section className={styles.panel}>
          <div className={styles.sectionHead}><div><h2><Play />Queue Post</h2><p>เพิ่ม Queue ได้แม้ Offline; งานที่ยังไม่ผูกบัญชีจะล็อกบัญชีที่เลือกตอนกด Run</p></div><button className={styles.logButton} type="button" onClick={() => setShowLogs(true)}><ScrollText />Open Logs</button></div>
          <div className={styles.stats}><article><strong>{counts.total}</strong><span>ทั้งหมด</span></article><article className={styles.success}><strong>{counts.done}</strong><span>สำเร็จ</span></article><article className={styles.danger}><strong>{counts.failed}</strong><span>ต้องตรวจ</span></article></div>
          <div className={styles.jobList}>{sortedJobs.map((job) => <article key={job.id} className={styles.jobCard}>
            <video className={styles.jobThumb} src={job.mediaUrl} muted preload="metadata" />
            <div className={styles.jobCardBody}>
              <div className={styles.jobCardHead}>
                <span className={`${styles.jobStatus} ${styles[job.status]}`}>{statusLabel(job.status)}</span><strong>{job.label}</strong>
                <button type="button" className={`${styles.modeToggleChip} ${job.finalize === "schedule" ? styles.modeToggleSchedule : ""}`} onClick={() => toggleJobMode(job)} title={job.finalize === "schedule" ? "คลิกเพื่อเปลี่ยนเป็นโพสต์ทันที" : "คลิกเพื่อเปลี่ยนเป็นตั้งเวลา"}>{job.finalize === "schedule" ? <CalendarClock /> : <Play />}{job.finalize === "schedule" ? "ตั้งเวลา" : "โพสต์ทันที"}</button>
                {job.finalize === "schedule" && (editingTimeId === job.id
                  ? <input type="datetime-local" className={styles.jobTimeEdit} value={job.scheduleAt} autoFocus onChange={(event) => patchJob(job.id, { scheduleAt: event.target.value, scheduleManual: true })} onBlur={() => setEditingTimeId("")} />
                  : <button type="button" className={styles.jobTimeChip} onClick={() => setEditingTimeId(job.id)} title="แก้ไขเวลาโพสต์"><Clock3 />{formatScheduleChip(job.scheduleAt) || "ตั้งเวลา"}</button>)}
              </div>
              {editingJobId === job.id
                ? <div className={styles.jobEditor}>
                    <label><span>Caption (ใส่ #Hashtag ได้เลย สูงสุด 5)</span><textarea maxLength={2200} rows={4} value={editingCopy} onChange={(event) => setEditingCopy(event.target.value)} placeholder="ข้อความ #อาชีพ #กำลังใจ" /></label>
                    <div><button type="button" onClick={saveEditingJob}><Save />บันทึก</button><button type="button" onClick={() => setEditingJobId("")}><X />ยกเลิก</button></div>
                  </div>
                : <div className={styles.jobCopy}>
                    <span className={styles.jobCaption}>{job.caption}</span>
                    <span className={styles.jobHashtags}>{job.hashtags.map((tag) => <b key={tag}>#{tag}</b>)}</span>
                  </div>}
              {job.error && <p>{job.error}</p>}{job.result?.note && <em>{job.result.note}</em>}
            </div>
            <div className={styles.jobCardTools}>
              <button type="button" className={styles.jobAcctChip} disabled={running} onClick={() => setJobAccountPopupId(job.id)} title="เลือกบัญชีสำหรับงานนี้"><UserRound />{accountLabel(job.account)}</button>
              {!running && <div className={styles.jobTools}>
                <button type="button" onClick={() => startEditingJob(job)} aria-label={`แก้ไข Caption และ Hashtag ของ ${job.label}`} title="แก้ไข Caption และ Hashtag"><Pencil /></button>
                <button type="button" onClick={() => setJobs((current) => current.filter((item) => item.id !== job.id))} aria-label={`ลบงาน ${job.label}`} title="ลบงาน"><Trash2 /></button>
              </div>}
            </div>
          </article>)}{!jobs.length && <div className={styles.empty}>ยังไม่มีงานใน Queue</div>}</div>
          {belowLeadJobs.length > 0 && <div className={`${styles.runBlockNote} ${styles.runBlockNoteInline}`}><CircleAlert /><span>มี {belowLeadJobs.length} งานตั้งเวลาไว้น้อยกว่า {MIN_SCHEDULE_LEAD_MINUTES} นาทีจากตอนนี้ กด Run Queue ไม่ได้จนกว่าจะแก้เวลา</span></div>}
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={running || !jobs.some((job) => ["queued", "failed", "stopped"].includes(job.status)) || belowLeadJobs.length > 0} onClick={() => void runQueue()}>{running ? <LoaderCircle className={styles.spin} /> : <Play />}Run Queue</button>
            <button type="button" className={styles.stop} disabled={!running} onClick={() => { stopRequested.current = true; }}><Square />หยุดหลังงานปัจจุบัน</button>
            <button type="button" disabled={running || !counts.failed} onClick={retryFailed}><RefreshCw />Retry failed</button>
            <button type="button" disabled={running || !jobs.length} onClick={() => setJobs([])}><Trash2 />ล้าง Queue</button>
          </div>
        </section>
      </div>

      <aside className={styles.sideColumn}>
        <section className={styles.panel}>
          <div className={styles.sectionHead}><div><h2><UserRound />TikTok Account</h2><p>เลือกบัญชีก่อนสร้าง Queue</p></div></div>
          <div className={styles.accountSlot}>
            {selectedAccount
              ? <>
                  {selectedAccount.avatar ? <Image src={selectedAccount.avatar} alt="" width={32} height={32} unoptimized /> : <span className={styles.avatarFallback}>{(selectedAccount.nickname || selectedAccount.profileLabel).slice(0, 1).toUpperCase()}</span>}
                  <span className={styles.accountSlotInfo}><strong>{accountLabel(selectedAccount)}</strong><small>{selectedAccount.connected ? selectedAccount.loginState : "extension offline"}</small></span>
                </>
              : <span className={styles.accountSlotInfo}><strong>ยังไม่ได้เลือกบัญชี</strong><small>กดปุ่มขวาเพื่อเลือก</small></span>}
            <button type="button" className={styles.accountSwap} onClick={() => setAccountPopupOpen(true)} aria-label="สลับบัญชี" title="สลับบัญชี"><ArrowLeftRight /></button>
          </div>
          {selectedReady && <p className={styles.accountLockHint}><LockKeyhole />Queue ใหม่จะล็อกที่ {accountLabel(selectedAccount)}</p>}
        </section>

        <section className={styles.panel}>
          <div className={styles.sectionHead}>
            <div><h2>Post Settings</h2><p>ค่าจะถูกคัดลอกและล็อกเข้าแต่ละงาน</p></div>
            {mode === "schedule" && <div className={styles.scheduleSetTools}>
              <button type="button" className={`${styles.setButton} ${styles.autoSetButton} ${autoSetSchedule ? styles.autoSetActive : ""}`} onClick={() => setAutoSetSchedule((current) => !current)} title="เมื่อเปิดไว้ เวลาในการ์ดจะอัปเดตอัตโนมัติทุกครั้งที่แก้เวลาโพสต์แรก/ระยะห่าง (ยกเว้นการ์ดที่แก้เวลาเองแบบ manual)"><Clock3 />Auto Set{autoSetSchedule ? " · เปิด" : ""}</button>
              <button type="button" className={styles.setButton} disabled={!scheduleAt || !jobs.some((job) => job.finalize === "schedule" && !job.scheduleManual)} onClick={() => applyScheduleToQueue()} title="ส่งเวลาโพสต์แรกและระยะห่างนี้เข้าการ์ดที่ตั้งเวลาไว้ทั้งหมดในคิว (ยกเว้นการ์ดที่แก้เวลาเองแบบ manual)"><Send />Set</button>
            </div>}
          </div>
          <div className={styles.modeGroup} role="radiogroup" aria-label="วิธีลงคลิป">
            {(["post", "schedule"] as const).map((value) => <button type="button" role="radio" aria-checked={mode === value} className={mode === value ? styles.activeMode : ""} onClick={() => { setMode(value); applyModeToQueue(value); }} key={value}>{value === "schedule" ? <CalendarClock /> : <Play />}<span><strong>{modeLabel(value)}</strong><small>{value === "post" ? "กด Post หลังวิดีโอพร้อม" : "ตั้งวันเวลาใน TikTok Studio"}</small></span></button>)}
          </div>
          {mode !== "prepare" && <div className={styles.risk}><CircleAlert /><span>{mode === "post" ? "โหมดนี้จะเผยแพร่จริงเมื่อกด Run Queue และยืนยัน" : "โหมดนี้จะสร้างโพสต์แบบตั้งเวลาจริงเมื่อกด Run Queue และยืนยัน"}</span></div>}
          {mode === "schedule" && <div className={styles.scheduleFields}><label><span>เวลาโพสต์แรก</span><input type="datetime-local" value={scheduleAt} onChange={(event) => setScheduleAt(event.target.value)} /></label><label><span>ระยะห่างต่อคลิป (นาที)</span><input type="number" min="5" step="5" value={scheduleGap} onChange={(event) => setScheduleGap(Math.max(5, Number(event.target.value) || 60))} /></label></div>}

          <div className={styles.captionModeField}>
            <span>รูปแบบการสร้าง Caption</span>
            <div className={styles.captionModeSwitch} role="radiogroup" aria-label="รูปแบบการสร้าง Caption">
              <button type="button" role="radio" aria-checked={captionMode === "ai"} className={captionMode === "ai" ? styles.activeCaptionMode : ""} onClick={() => setCaptionMode("ai")}><Bot />AI คิด Caption</button>
              <button type="button" role="radio" aria-checked={captionMode === "random"} className={captionMode === "random" ? styles.activeCaptionMode : ""} onClick={() => setCaptionMode("random")}><Shuffle />สุ่มจากระบบ</button>
            </div>
            <small>{captionMode === "ai" ? "ถ้ามี API Key ระบบจะคิด Caption และ 5 Hashtag จากชื่อวิดีโอ แล้วใช้ Metadata เป็นตัวสำรอง" : "สุ่มแนวอาชีพและให้กำลังใจตอนเพิ่มเข้า Queue"} · ระบบจำค่าที่เลือกล่าสุดเป็นค่าเริ่มต้น</small>
          </div>
        </section>
      </aside>
    </div>

    {finalsPopupOpen && <div className={styles.popupScrim} onClick={() => setFinalsPopupOpen(false)}>
      <div className={styles.popup} onClick={(event) => event.stopPropagation()}>
        <div className={styles.popupHead}>
          <div><strong>เพิ่มจาก Completed Finals</strong><p>เลือก Post ทันที หรือรอโพสต์ (เข้าคิว) — เพิ่มได้หลายรายการติดกัน</p></div>
          <button type="button" onClick={() => void loadResults()} aria-label="โหลด Finals ใหม่" title="โหลดใหม่"><RefreshCw className={loadingResults ? styles.spin : ""} /></button>
          <button type="button" className={styles.popupClose} onClick={() => setFinalsPopupOpen(false)} aria-label="ปิด"><X /></button>
        </div>
        <div className={styles.popupBody}>
          {loadingResults ? <div className={styles.empty}><LoaderCircle className={styles.spin} />กำลังโหลด Results...</div>
            : results.length ? results.map((result) => {
              const added = justAddedIds.get(result.id);
              const posted = Boolean(result.metadata?.tiktokPosted);
              return <div className={styles.finalItem} key={result.id}>
                <video src={result.outputUrl || undefined} muted preload="metadata" />
                <div className={styles.finalInfo}><strong>{tikTokResultDisplayTitle(result)}</strong><small>{typeof result.durationSeconds === "number" ? `${result.durationSeconds.toFixed(3)} วินาที` : "Final video"}</small></div>
                {posted ? <span className={styles.finalStatusPosted}>โพสต์แล้ว</span>
                  : added ? <span className={styles.finalStatus}><CheckCircle2 />Added</span>
                  : <div className={styles.finalActions}>
                      <button type="button" className={styles.finalPost} onClick={() => quickAddResult(result, mode)}>Add Queue</button>
                    </div>}
              </div>;
            })
            : <div className={styles.empty}>ยังไม่มี Final ที่พร้อมโพสต์</div>}
        </div>
      </div>
    </div>}

    {jobAccountPopupId && (() => {
      const job = jobs.find((item) => item.id === jobAccountPopupId);
      if (!job) return null;
      const closePopup = () => setJobAccountPopupId("");
      return <div className={styles.popupScrim} onClick={closePopup}>
        <div className={styles.popup} onClick={(event) => event.stopPropagation()}>
          <div className={styles.popupHead}>
            <div><strong>เลือกบัญชีสำหรับ {job.label}</strong><p>{accounts.length} บัญชีที่สแกนพบ</p></div>
            <button type="button" className={styles.popupClose} onClick={closePopup} aria-label="ปิด"><X /></button>
          </div>
          <div className={styles.popupBody}>
            <div className={styles.accountList}>{accounts.map((account) => <article className={job.account?.installId === account.installId ? styles.selectedAccount : ""} key={account.installId}>
              <button className={styles.accountMain} type="button" disabled={!account.connected || account.loginState !== "signed_in"} onClick={() => { patchJob(job.id, { account }); closePopup(); }}>
                {account.avatar ? <Image src={account.avatar} alt="" width={38} height={38} unoptimized /> : <span className={styles.avatarFallback}>{(account.nickname || account.profileLabel).slice(0, 1).toUpperCase()}</span>}
                <span><strong>{accountLabel(account)}</strong><small>{account.nickname !== account.uniqueId ? `${account.nickname} · ` : ""}{account.profileLabel}</small><em className={account.connected && account.loginState === "signed_in" ? styles.online : styles.accountOffline}>{account.connected ? account.loginState : "extension offline"}</em></span>
                {job.account?.installId === account.installId && <CheckCircle2 />}
              </button>
            </article>)}{!accounts.length && <div className={styles.empty}>ยังไม่พบบัญชี กดสแกน/รีเฟรชที่การ์ด TikTok Account</div>}</div>
          </div>
        </div>
      </div>;
    })()}

    {showLogs && createPortal(<div className={styles.popupScrim} onClick={() => setShowLogs(false)}>
      <div className={`${styles.popup} ${styles.logsPopup}`} onClick={(event) => event.stopPropagation()}>
        <div className={styles.popupHead}>
          <div><strong>Logs</strong></div>
          <div className={styles.logModeToggle}>
            <button type="button" className={logMode === "general" ? styles.logModeActive : ""} onClick={() => setLogMode("general")}>ทั่วไป</button>
            <button type="button" className={logMode === "dev" ? styles.logModeActive : ""} onClick={() => setLogMode("dev")}>Dev</button>
          </div>
          <button type="button" onClick={() => void loadLogs()} aria-label="รีเฟรช" title="รีเฟรช"><RefreshCw /></button>
          <button type="button" className={styles.popupClose} onClick={() => setShowLogs(false)} aria-label="ปิด"><X /></button>
        </div>
        <div className={`${styles.popupBody} ${styles.logsPopupBody}`}>
          {logs.map((log) => <article key={log.id} className={`${styles.logCard} ${log.level !== "info" ? styles[log.level] : ""}`}>
            <span className={`${styles.logIcon} ${log.level !== "info" ? styles[log.level] : ""}`} aria-hidden="true"><LogLevelIcon level={log.level} /></span>
            <div className={styles.logCardBody}>
              <div className={styles.logCardHead}>
                <strong>{log.message}</strong>
                <time>{new Date(log.at).toLocaleTimeString("th-TH")}</time>
              </div>
              {logMode === "dev" && <div className={styles.logDevDetail}>
                <div><span>Event</span><code>{log.stage}</code></div>
                {log.metadata && Object.keys(log.metadata).length > 0 && <pre>{JSON.stringify(log.metadata, null, 2)}</pre>}
              </div>}
            </div>
          </article>)}{!logs.length && <div className={styles.empty}>ยังไม่มี TikTok Post Log</div>}
        </div>
      </div>
    </div>, document.body)}

    {confirmDialog && <div className={`${styles.popupScrim} ${styles.confirmScrim}`} onClick={() => setConfirmDialog(null)}>
      <div className={`${styles.popup} ${styles.confirmPopup}`} onClick={(event) => event.stopPropagation()}>
        <div className={styles.confirmBody}>
          <span className={styles.confirmIcon}><CircleAlert /></span>
          <p>{confirmDialog.message}</p>
        </div>
        <div className={styles.confirmActions}>
          <button type="button" onClick={() => setConfirmDialog(null)}>ยกเลิก</button>
          <button type="button" className={styles.primary} onClick={() => { const action = confirmDialog.onConfirm; setConfirmDialog(null); action(); }}>ตกลง</button>
        </div>
      </div>
    </div>}

    {accountPopupOpen && <div className={styles.popupScrim} onClick={() => setAccountPopupOpen(false)}>
      <div className={styles.popup} onClick={(event) => event.stopPropagation()}>
        <div className={styles.popupHead}>
          <div><strong>เลือกบัญชี TikTok</strong><p>{accounts.length} บัญชีที่สแกนพบ</p></div>
          <button type="button" disabled={loadingAccounts} onClick={() => void loadAccounts(true)} aria-label="สแกน/รีเฟรช" title="สแกน/รีเฟรช">{loadingAccounts ? <LoaderCircle className={styles.spin} /> : <RefreshCw />}</button>
          <button type="button" className={styles.popupClose} onClick={() => setAccountPopupOpen(false)} aria-label="ปิด"><X /></button>
        </div>
        <label className={styles.accountSearch}><Search /><input value={accountSearch} onChange={(event) => setAccountSearch(event.target.value)} placeholder="ค้นหา @บัญชี หรือชื่อ Profile" />{accountSearch && <button type="button" onClick={() => setAccountSearch("")} aria-label="ล้างคำค้น"><X /></button>}</label>
        <div className={styles.popupBody}>
          <div className={styles.accountList}>{filteredAccounts.map((account) => <article className={selectedInstallId === account.installId ? styles.selectedAccount : ""} key={account.installId}>
            <button className={styles.accountMain} type="button" disabled={!account.connected || account.loginState !== "signed_in"} onClick={() => { setSelectedInstallId(account.installId); setAccountPopupOpen(false); }}>
              {account.avatar ? <Image src={account.avatar} alt="" width={38} height={38} unoptimized /> : <span className={styles.avatarFallback}>{(account.nickname || account.profileLabel).slice(0, 1).toUpperCase()}</span>}
              <span><strong>{accountLabel(account)}</strong><small>{account.nickname !== account.uniqueId ? `${account.nickname} · ` : ""}{account.profileLabel}</small><em className={account.connected && account.loginState === "signed_in" ? styles.online : styles.accountOffline}>{account.connected ? account.loginState : "extension offline"}</em></span>
              {selectedInstallId === account.installId && <CheckCircle2 />}
            </button>
            <div className={styles.accountTools}><button type="button" title="รีเฟรชบัญชีนี้" onClick={() => void refreshOneAccount(account.installId)}><RefreshCw /></button><button type="button" title="ลบบัญชีออกจาก cache" onClick={() => void removeAccount(account)}><Trash2 /></button></div>
          </article>)}{!filteredAccounts.length && <div className={styles.empty}>{loadingAccounts ? "กำลังสแกน TikTok Profiles..." : "ไม่พบบัญชี กดสแกน/รีเฟรช"}</div>}</div>
        </div>
      </div>
    </div>}

    {runBlockedOpen && <div className={styles.popupScrim} onClick={() => setRunBlockedOpen(false)}>
      <div className={styles.popup} onClick={(event) => event.stopPropagation()}>
        <div className={styles.popupHead}>
          <div><strong>เพิ่ม Queue ได้ แต่ยัง Run ไม่ได้</strong><p>เชื่อม Extension และเลือกบัญชี TikTok ก่อนกด Run</p></div>
          <button type="button" className={styles.popupClose} onClick={() => setRunBlockedOpen(false)} aria-label="ปิด"><X /></button>
        </div>
        <div className={styles.popupBody}>
          <div className={styles.runBlockNote}><LockKeyhole /><span>งานใน Queue ที่ยังไม่ได้ผูกบัญชีจะรอจนกว่าจะเลือกบัญชี TikTok ที่เชื่อมต่อและ signed in แล้วในการ์ด TikTok Account</span></div>
        </div>
      </div>
    </div>}
  </div></AppShell>;
}
