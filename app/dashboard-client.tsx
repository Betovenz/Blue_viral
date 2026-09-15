"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Activity, ArrowDown, ArrowRight, ArrowUp, Check, CirclePause,
  Clapperboard, FilePenLine, FileText, GripVertical,
  List, LoaderCircle, Minus, MoreVertical, Play, Plus, RefreshCcw,
  Settings2, Shuffle, Sparkles, TimerReset, Trash2,
} from "lucide-react";
import { GROK_ENABLED } from "@/lib/client/feature-flags";
import { useExtensionBridgeStatus } from "@/lib/client/extension-status";
import { localBridgeFetch } from "@/lib/client/local-bridge";
import { resolveDashboardVideoSummary } from "@/lib/data/dashboard-video-summary.mjs";
import { CINEMATIC_MOODS } from "@/lib/data/create-project-settings.mjs";
import { usableCareerDevices } from "@/lib/data/device-career-plan.mjs";
import { AppShell, GoogleGIcon, GrokLogo, ProviderBadge } from "./ui";
import { ConfirmDeleteModal, ModalFrame, VideoModal, VideoPlayButton } from "./shared-modals";
import { DraftsModal } from "./drafts-modal";

type Provider = "google-flow" | "grok";
type VideoModel = "abra_r2v_4s" | "abra_r2v_6s" | "abra_r2v_8s" | "abra_r2v_10s" | "veo_3_1_r2v_lite_low_priority" | "veo_3_1_r2v_lite";
type PersistedVideoModel = VideoModel | "abra_t2v_10s";
type Character = { id: string; name: string; referenceAssetUrl?: string | null };
type Scene = { id: string; sceneNumber: number; durationSeconds: number; status: string };
type Result = {
  id: string; projectId: string; projectTitle?: string; sceneId?: string | null; queueItemId?: string | null;
  outputUrl?: string | null; status: string; createdAt: string; provider: Provider;
  durationSeconds?: number | null;
  metadata?: { sourceImageUrl?: string; stage?: string };
};
type Project = {
  id: string; title: string; career: string; summary: string; status: string; updatedAt: string;
  videoModel?: PersistedVideoModel | null; sceneDurationSec?: number | null; sceneCount?: number | null;
  characters?: Character[]; scenes?: Scene[]; results?: Result[];
  draft?: { content?: { provider?: Provider; videoModel?: PersistedVideoModel | null; sceneDurationSec?: number | null; sceneCount?: number | null } } | null;
};
type Snapshot = { project?: Project; scenes?: Scene[]; characters?: Character[]; videoModel?: PersistedVideoModel | null; sceneDurationSec?: number | null; sceneCount?: number | null };
type QueueItem = {
  id: string; projectId: string; position: number; provider: Provider; status: string;
  startedAt?: string | null; errorMessage?: string | null; snapshot?: Snapshot;
};
type GenerationLog = { id: string; queueItemId: string | null; eventType: string; createdAt: string };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });
  const rawBody = await response.text();
  let payload: { ok: boolean; data?: T; error?: { message?: string } } | null = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    // Server returned a non-JSON body (e.g. a raw network/runtime error page during a
    // transient hiccup) — surface a clean, translated message instead of a JSON parse error.
    throw new Error(`เชื่อมต่อ Blue Viral API ไม่สำเร็จ (server ตอบกลับผิดปกติชั่วคราว ลองใหม่อีกครั้ง)`);
  }
  if (!response.ok || !payload?.ok || payload.data === undefined) {
    throw new Error(payload?.error?.message || "เชื่อมต่อ Blue Viral API ไม่สำเร็จ");
  }
  return payload.data;
}

const fallbackStage: Record<string, { label: string; short: string; step: number }> = {
  queued: { label: "รอคิว", short: "รอเริ่มงาน", step: 0 },
  processing: { label: "กำลังประมวลผล", short: "Process", step: 1 },
  stopped: { label: "หยุดชั่วคราว", short: "Stopped", step: 0 },
  failed: { label: "เกิดข้อผิดพลาด", short: "Failed", step: 0 },
  completed: { label: "เสร็จแล้ว", short: "Completed", step: 3 },
};

function elapsed(start?: string | null) {
  if (!start) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(start).getTime()) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

const LOG_EVENT_STEP: Array<{ prefix: string; step: number }> = [
  { prefix: "queue.finalizing", step: 3 },
  { prefix: "queue.merge.", step: 3 },
  { prefix: "queue.completed", step: 3 },
  { prefix: "scene.video.", step: 2 },
  { prefix: "scene.image.", step: 1 },
  { prefix: "flow.project.", step: 1 },
  { prefix: "character.", step: 1 },
];

function stepFromLogs(queueItemId: string, logs: GenerationLog[]) {
  const latest = logs.find((log) => log.queueItemId === queueItemId);
  if (!latest) return null;
  return LOG_EVENT_STEP.find(({ prefix }) => latest.eventType.startsWith(prefix))?.step ?? null;
}

function runnerStep(item: QueueItem, rows: Result[], logs: GenerationLog[]) {
  if (item.status === "completed") return 3;
  const logStep = stepFromLogs(item.id, logs);
  if (logStep) return logStep;
  const stages = rows.filter((result) => result.queueItemId === item.id).map((result) => result.metadata?.stage || "");
  if (stages.some((stage) => stage.startsWith("scene.video"))) return 2;
  // status is "processing" (claimed) but nothing has been logged for this item yet — it's
  // still waiting its turn behind the shared Flow account (captcha/tab serialization), not
  // genuinely on Storyboard Image. 0 is a distinct "not started" state, not a real step.
  return item.status === "processing" ? 0 : 1;
}

function displayProjectId(id: string) {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return String(100000 + (hash % 900000));
}

function videoDisplay(item: QueueItem | undefined, project: Project | undefined) {
  return resolveDashboardVideoSummary(item, project);
}

function portrait(project: Project | undefined, className = "") {
  const url = project?.characters?.[0]?.referenceAssetUrl;
  return url
    // Local runner assets are dynamic localhost URLs and intentionally bypass image optimization.
    // eslint-disable-next-line @next/next/no-img-element
    ? <img className={`bv-character-img ${className}`} src={url} alt={project?.characters?.[0]?.name || "ตัวละครหลัก"} />
    : <span className={`bv-character-loading ${className}`} aria-hidden="true"><LoaderCircle className="spin" /></span>;
}

function formatDuration(seconds?: number | null) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function relativeTime(iso: string) {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "เมื่อสักครู่";
  if (minutes < 60) return `${minutes} นาทีที่แล้ว`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ชม. ที่แล้ว`;
  return `${Math.floor(hours / 24)} วันที่แล้ว`;
}

const LOG_EVENT_PROGRESS: Record<string, number> = {
  "character.started": 4,
  "character.accepted": 8,
  "character.reference.started": 10,
  "character.reference.completed": 14,
  "character.completed": 18,
  "flow.project.created": 20,
  "scene.image.started": 28,
  "scene.image.retrying": 30,
  "scene.image.accepted": 38,
  "scene.image.completed": 48,
  "scene.video.started": 58,
  "scene.video.accepted": 72,
  "scene.video.completed": 85,
  "queue.finalizing": 92,
  "queue.merge.completed": 97,
};

function progressFromLogs(queueItemId: string, logs: GenerationLog[]) {
  const latest = logs.find((log) => log.queueItemId === queueItemId);
  return latest ? LOG_EVENT_PROGRESS[latest.eventType] ?? null : null;
}

function itemProgress(item: QueueItem, rows: Result[], sceneCount: number, logs: GenerationLog[]) {
  if (item.status === "completed") return 100;
  if (item.status !== "processing") return 0;
  const completedScenes = rows.filter((result) => result.queueItemId === item.id && result.sceneId && result.status === "completed").length;
  const sceneBased = Math.round((completedScenes / Math.max(sceneCount, 1)) * 90);
  const logBased = progressFromLogs(item.id, logs) ?? 0;
  // No floor here: a claimed-but-not-yet-logged item must read 0%, not a fake baseline —
  // otherwise it's visually identical to a job that's genuinely a few percent in, which is
  // exactly what made "is item 2 actually running yet?" impossible to answer from the UI.
  return Math.min(97, Math.max(sceneBased, logBased));
}

function queueTimeLabel(item: QueueItem, queuedPosition: number) {
  if (item.status === "processing") {
    const started = item.startedAt ? new Date(item.startedAt) : null;
    const clock = started ? `${String(started.getHours()).padStart(2, "0")}:${String(started.getMinutes()).padStart(2, "0")}` : "";
    return <><strong>{elapsed(item.startedAt)}</strong>{clock && <small>เริ่มเมื่อ {clock}</small>}</>;
  }
  if (item.status === "stopped" || item.status === "failed") return <strong>—</strong>;
  const position = Math.max(1, queuedPosition);
  return <><strong>คิวที่ {position}</strong><small>พร้อมเริ่มแบบ Parallel</small></>;
}

function TablePipelineSteps({ step, status }: { step: number; status: string }) {
  const steps = [
    { n: 1, label: "Storyboard Image" },
    { n: 2, label: "Scene Video" },
    { n: 3, label: "Finalize" },
  ];
  // step === 0 means "processing" but nothing logged yet — still waiting its turn on the
  // shared Flow account, not genuinely on step 1. Show that distinctly instead of claiming
  // Storyboard Image has started.
  const waitingForTurn = status === "processing" && step === 0;
  const currentStep = status === "queued" ? 1 : Math.min(3, Math.max(1, step));
  const currentLabel = waitingForTurn ? "รอคิวเริ่มงาน" : steps[currentStep - 1].label;
  const labelTone = status === "completed" ? "done" : ["stopped", "failed"].includes(status) ? "interrupted" : status === "processing" ? "active" : "";
  return <div className="bv-table-pipeline" aria-label={waitingForTurn ? "รอคิวเริ่มงาน" : `ขั้นตอน ${currentStep}/3 ${currentLabel}`}>
    <span className={`bv-table-pipeline-label ${labelTone}`}>{currentLabel}{!waitingForTurn && <b> ({currentStep}/3)</b>}</span>
    <div className="bv-table-pipeline-nodes">
      {steps.map(({ n, label }) => {
        const done = status === "completed" || (!waitingForTurn && currentStep > n);
        const active = status === "processing" && !waitingForTurn && currentStep === n;
        const interrupted = ["stopped", "failed"].includes(status) && currentStep === n;
        return <div key={n} className={done ? "done" : active ? "active" : interrupted ? "interrupted" : "pending"} title={label}>
          <b>{done ? <Check /> : null}</b>
        </div>;
      })}
    </div>
  </div>;
}

function StatusBadge({ item, progress }: { item: QueueItem; progress: number }) {
  if (item.status === "processing") {
    return <span className="bv2-status-stack">
      <span className="bv2-status-badge processing"><LoaderCircle className="spin" />Processing</span>
      <small>{progress}%</small>
    </span>;
  }
  if (item.status === "queued") return <span className="bv2-status-badge queued">Queued</span>;
  if (item.status === "stopped") return <span className="bv2-status-badge stopped">Stopped</span>;
  if (item.status === "failed") return <span className="bv2-status-badge failed">Failed</span>;
  return <span className="bv2-status-badge completed">Completed</span>;
}

export default function DashboardClient() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [logs, setLogs] = useState<GenerationLog[]>([]);
  const extensionStatus = useExtensionBridgeStatus();
  const extensionConnected = extensionStatus.connected;
  const [autoProvider, setAutoProvider] = useState<Provider>("google-flow");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; right: number } | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [manageMode, setManageMode] = useState(false);
  const [selectedQueueIds, setSelectedQueueIds] = useState<string[]>([]);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState("");
  const [deleteCandidate, setDeleteCandidate] = useState<QueueItem | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [selectedVideo, setSelectedVideo] = useState<Result | null>(null);
  const [draftsModalOpen, setDraftsModalOpen] = useState(false);
  const [draftDeleteCandidate, setDraftDeleteCandidate] = useState<Project | null>(null);
  const [draftDeleteError, setDraftDeleteError] = useState("");
  const [autoPlayOpen, setAutoPlayOpen] = useState(false);
  const [autoPlayCareer, setAutoPlayCareer] = useState("");
  const [autoPlayCount, setAutoPlayCount] = useState("1");
  const [autoPlaySceneCount, setAutoPlaySceneCount] = useState(1);
  const [autoPlayMood, setAutoPlayMood] = useState("random");
  // "random" is the default and sits at the top of the list, matching the mood selector above
  // it. The API keeps randomising per project when this is "random", so a run of 10 projects
  // still gets a mix rather than one coin flip applied to all of them.
  const [autoPlayGender, setAutoPlayGender] = useState("random");
  // Careers come from Device Manager instead of the text box. The device list is loaded when the
  // panel opens rather than kept live: it only has to be right at the moment Auto Play is fired.
  const [autoPlayCareerFromDevice, setAutoPlayCareerFromDevice] = useState(false);
  const [careerDevices, setCareerDevices] = useState<Array<{ serial: string; career: string; gender: string; authorized: boolean }>>([]);
  const [autoPlayVideoModel, setAutoPlayVideoModel] = useState<VideoModel>("abra_r2v_10s");
  const [autoPlayPromptMode, setAutoPlayPromptMode] = useState<"local-template" | "api-assisted">("local-template");
  const [promptApiReady, setPromptApiReady] = useState(false);

  const load = useCallback(async () => {
    try {
      const [{ projects: rows }, { queueItems }, { results: resultRows }, { logs: logRows }] = await Promise.all([
        api<{ projects: Project[] }>("/api/projects"),
        api<{ queueItems: QueueItem[] }>("/api/queue"),
        api<{ results: Result[] }>("/api/results"),
        api<{ logs: GenerationLog[] }>("/api/logs"),
      ]);
      const wanted = rows.filter((project) => project.status === "draft" || queueItems.some((item) => item.projectId === project.id));
      const details = await Promise.all(wanted.map(async (project) => (await api<{ project: Project }>(`/api/projects/${project.id}`)).project));
      setProjects(details);
      setQueue(queueItems);
      setResults(resultRows);
      setLogs(logRows);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "โหลดข้อมูล Dashboard ไม่สำเร็จ");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (!draggedId) void load(); }, 2500);
    return () => window.clearInterval(timer);
  }, [load, draggedId]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const close = () => setMenuOpen(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, []);
  useEffect(() => {
    let cancelled = false;
    localBridgeFetch("/api/settings/api-keys", { cache: "no-store", signal: AbortSignal.timeout(5_000) })
      .then((response) => response.json())
      .then((payload: { ok?: boolean; data?: { providers?: Record<string, { configured?: boolean }> } }) => {
        if (cancelled || payload.ok !== true) return;
        const providers = payload.data?.providers || {};
        const ready = ["openai", "openrouter", "gemini"].some((key) => providers[key]?.configured);
        setPromptApiReady(ready);
        if (ready) setAutoPlayPromptMode("api-assisted");
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const projectMap = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const activeQueue = queue.filter((item) => ["queued", "processing", "stopped", "failed"].includes(item.status));
  const liveSelectedQueueIds = selectedQueueIds.filter((id) => queue.some((item) => item.id === id));

  const processingItems = queue.filter((item) => item.status === "processing");
  const retryableQueue = queue.filter((item) => item.status === "stopped" || item.status === "failed");
  const allDrafts = projects.filter((project) => project.status === "draft");
  const drafts = allDrafts.slice(0, 4);
  const draftRows = allDrafts.map((project) => {
    const video = videoDisplay(undefined, project);
    return {
      id: project.id,
      title: project.title,
      updatedLabel: `อัปเดต ${relativeTime(project.updatedAt)} · 9:16`,
      modelLabel: `${video.label}${video.durationSec ? ` · ${video.sceneCount} ฉาก` : ""}`,
    };
  });
  const visibleResults = results.filter((result) => result.status === "completed" && result.outputUrl).slice(0, 4);
  const draftCount = projects.filter((project) => project.status === "draft").length;
  const completedCount = results.filter((result) => result.status === "completed" && result.outputUrl).length;

  const perform = async (key: string, action: () => Promise<void>, success?: string) => {
    setBusy(key); setError("");
    try {
      await action();
      if (success) setToast(success);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "ทำรายการไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  };

  const addDraftToQueue = async (project: Project) => {
    const provider = project.draft?.content?.provider === "grok" ? "grok" : "google-flow";
    await api("/api/queue", { method: "POST", body: JSON.stringify({ projectId: project.id, provider }) });
  };

  const queueDraftById = (id: string) => {
    const project = allDrafts.find((candidate) => candidate.id === id);
    if (project) void perform(`queue-${id}`, () => addDraftToQueue(project), "เพิ่ม Draft เข้า Queue แล้ว");
  };

  const requestDeleteDraft = (id: string) => {
    const project = allDrafts.find((candidate) => candidate.id === id);
    if (!project) return;
    setDraftDeleteError("");
    setDraftDeleteCandidate(project);
  };

  const confirmDeleteDraft = async () => {
    if (!draftDeleteCandidate || busy) return;
    const candidate = draftDeleteCandidate;
    setBusy(`delete-draft-${candidate.id}`);
    setDraftDeleteError("");
    try {
      await api(`/api/projects/${candidate.id}`, { method: "DELETE" });
      setDraftDeleteCandidate(null);
      setToast("ลบ Draft Project แล้ว");
      await load();
    } catch (reason) {
      setDraftDeleteError(reason instanceof Error ? reason.message : "ลบ Draft Project ไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  };

  const persistOrder = async (items: QueueItem[]) => {
    const orderedIds = items.filter((item) => ["queued", "processing", "stopped", "failed"].includes(item.status)).map((item) => item.id);
    await api("/api/queue", { method: "PATCH", body: JSON.stringify({ orderedIds }) });
  };

  const moveQueue = async (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const current = [...activeQueue];
    const from = current.findIndex((item) => item.id === sourceId);
    const to = current.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0) return;
    const [moved] = current.splice(from, 1);
    current.splice(to, 0, moved);
    const reordered = current.map((item, index) => ({ ...item, position: index + 1 }));
    setQueue((rows) => [...reordered, ...rows.filter((item) => !activeQueue.some((active) => active.id === item.id))]);
    try {
      await persistOrder(reordered);
      setToast("บันทึกลำดับ Queue ใหม่แล้ว");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "บันทึกลำดับ Queue ไม่สำเร็จ");
      await load();
    }
  };

  const moveBy = (id: string, direction: -1 | 1) => {
    const index = activeQueue.findIndex((item) => item.id === id);
    const target = activeQueue[index + direction];
    if (target) void moveQueue(id, target.id);
    setMenuOpen(null);
  };

  const removeFromQueue = (item: QueueItem) => {
    setMenuOpen(null);
    if (item.status === "processing") {
      setError("ต้องหยุด Project นี้ก่อนจึงจะลบออกจาก Queue ได้");
      return;
    }
    setDeleteError("");
    setDeleteCandidate(item);
  };

  const confirmRemoveFromQueue = async () => {
    if (!deleteCandidate || busy) return;
    const candidate = deleteCandidate;
    setBusy(`delete-${candidate.id}`);
    setDeleteError("");
    try {
      await api(`/api/queue?id=${encodeURIComponent(candidate.id)}`, { method: "DELETE" });
      setDeleteCandidate(null);
      setToast("นำ Project ออกจาก Queue แล้ว");
      await load();
    } catch (reason) {
      setDeleteError(reason instanceof Error ? reason.message : "นำ Project ออกจาก Queue ไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  };

  const selectableQueueIds = activeQueue.filter((item) => item.status !== "processing").map((item) => item.id);
  const allSelectableQueueSelected = selectableQueueIds.length > 0 && selectableQueueIds.every((id) => liveSelectedQueueIds.includes(id));

  const toggleQueueSelection = (id: string) => {
    setSelectedQueueIds((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  };

  const toggleSelectAllQueue = () => {
    setSelectedQueueIds(allSelectableQueueSelected ? [] : selectableQueueIds);
  };

  const confirmBulkDeleteFromQueue = async () => {
    if (liveSelectedQueueIds.length === 0 || busy) return;
    const ids = liveSelectedQueueIds;
    setBusy("bulk-delete");
    setBulkDeleteError("");
    try {
      await Promise.all(ids.map((id) => api(`/api/queue?id=${encodeURIComponent(id)}`, { method: "DELETE" })));
      setBulkDeleteOpen(false);
      setSelectedQueueIds([]);
      setToast(`ลบ ${ids.length} Project ออกจาก Queue แล้ว`);
      await load();
    } catch (reason) {
      setBulkDeleteError(reason instanceof Error ? reason.message : "ลบ Project ที่เลือกไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  };

  const autoPlayCountValue = Math.min(100, Math.max(1, parseInt(autoPlayCount, 10) || 1));

  // Only devices that are authorized AND have a career typed in can contribute one, so the panel
  // counts those rather than every connected phone - otherwise the caption would promise careers
  // that do not exist and Auto Play would quietly fall back to random ones.
  const usableCareerDeviceList = useMemo(() => usableCareerDevices(careerDevices), [careerDevices]);

  const openAutoPlay = async () => {
    setAutoPlayOpen(true);
    try {
      const response = await fetch("/api/device-registry", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; data?: { devices?: Record<string, { career?: string; gender?: string; authorized?: boolean }> } };
      const devices = payload?.data?.devices;
      if (!response.ok || !payload.ok || !devices) return;
      setCareerDevices(Object.entries(devices).map(([serial, entry]) => ({
        serial,
        career: String(entry?.career || ""),
        gender: String(entry?.gender || ""),
        authorized: entry?.authorized !== false,
      })));
    } catch {
      // Bridge down: the switch simply reports no usable device instead of failing the panel.
      setCareerDevices([]);
    }
  };

  const autoPlay = async () => {
    await api("/api/autoplay", {
      method: "POST",
      body: JSON.stringify({
        provider: autoProvider,
        career: autoPlayCareer.trim() || undefined,
        deviceCareers: autoPlayCareerFromDevice ? careerDevices : undefined,
        count: autoPlayCountValue,
        sceneCount: autoPlaySceneCount,
        cinematicMood: autoPlayMood,
        gender: autoPlayGender,
        videoModel: autoProvider === "google-flow" ? autoPlayVideoModel : undefined,
        videoPromptMode: autoPlayPromptMode,
      }),
    });
  };

  const submitAutoPlay = () => {
    setAutoPlayOpen(false);
    void perform("autoplay", autoPlay, `สร้าง ${autoPlayCountValue} Project อัตโนมัติด้วย ${autoProvider === "grok" ? "Grok" : "Flow"} แล้ว`);
  };

  const runNext = async () => {
    if (!extensionConnected) throw new Error("Extension is not connected to Local Bridge");
    const preflightResponse = await localBridgeFetch("/api/runner/preflight", { method: "POST" });
    const preflight = await preflightResponse.json() as { ok?: boolean; data?: { ready?: boolean; video?: { grokImageProvider?: "google-flow" | "grok"; videoModel?: string; creditRequired?: boolean } }; error?: string };
    if (!preflightResponse.ok || preflight.ok !== true || preflight.data?.ready !== true) {
      throw new Error(preflight.error || "Flow account/Extension preflight failed");
    }
    const { queueItems } = await api<{ queueItems: QueueItem[]; queueItem: QueueItem }>("/api/queue/run", { method: "POST" });
    if (!queueItems.length) throw new Error("ไม่มี Project ที่พร้อมเริ่มงาน");
    try {
      const response = await localBridgeFetch("/api/runner/start", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          queueItemIds: queueItems.map((item) => item.id),
          provider: queueItems[0].provider,
          grokImageProvider: preflight.data?.video?.grokImageProvider,
          videoModel: preflight.data?.video?.videoModel,
          creditRequired: preflight.data?.video?.creditRequired,
        }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error || "Local Bridge could not start the queue runner");
      setToast(queueItems[0].provider === "google-flow"
        ? `เริ่ม Google Flow ${queueItems.length} Project พร้อมกันแล้ว`
        : "เริ่ม Grok Project แล้ว");
    } catch (reason) {
      await Promise.all(queueItems.map((item) => api("/api/queue/events", {
        method: "POST", body: JSON.stringify({
          queueItemId: item.id, type: "queue.failed",
          error: reason instanceof Error ? reason.message : "Local Bridge batch start failed",
        }),
      }).catch(() => undefined)));
      throw reason;
    }
  };

  const stopProcessing = async () => {
    if (!processingItems.length) throw new Error("ไม่มี Project ที่กำลังประมวลผลให้หยุด");
    const response = await localBridgeFetch("/api/runner/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queueItemIds: processingItems.map((item) => item.id) }),
    });
    const payload = await response.json() as {
      ok?: boolean; error?: string | { message?: string };
      data?: { forceStopFailedIds?: string[] };
    };
    if (!response.ok || payload.ok !== true) {
      const message = typeof payload.error === "string" ? payload.error : payload.error?.message;
      throw new Error(message || "Local Bridge ไม่สามารถหยุด Queue Runner ได้");
    }
    const failedCount = payload.data?.forceStopFailedIds?.length || 0;
    if (failedCount > 0) {
      throw new Error(`หยุดไม่สำเร็จ ${failedCount} Project (ลองกด Stop All อีกครั้ง)`);
    }
  };

  const retryAll = async () => {
    const data = await api<{ retriedCount: number }>("/api/queue/retry", { method: "POST" });
    if (data.retriedCount === 0) throw new Error("ไม่มี Project ที่หยุดหรือล้มเหลวให้ Retry");
    // Resetting status back to "queued" alone leaves the job sitting idle;
    // Retry means resend the command now, so immediately claim and start it
    // the same way Run All does instead of waiting for a separate click.
    await runNext();
  };

  return <AppShell active="generate">
    <div className="page bv2-dashboard">
      <header className="bv2-page-head">
        <div className="bv2-title">
          <h1>Generate video</h1>
          <p>ภาพรวมการทำงานและสถานะโปรเจกต์</p>
        </div>
        <Link className="primary big bv2-create-btn" href="/create-project"><Plus />สร้าง Project ใหม่</Link>
      </header>

      {error && <div className="api-notice error"><strong>ดำเนินการไม่สำเร็จ</strong><span>{error}</span><button onClick={() => setError("")}>ปิด</button></div>}
      {toast && <div className="bv2-toast"><Check />{toast}</div>}

      <div className="bv2-body-layout">
        <div className="bv2-main-column">
          <section id="queue" className={`panel bv2-queue-panel ${manageMode ? "manage" : ""}`}>
            <div className="bv2-queue-head">
              <h2>คิวงานที่กำลังดำเนินการ</h2>
              <div className="bv2-queue-actions">
                <button type="button" className="primary" disabled={Boolean(busy) || !extensionConnected || !queue.some((item) => item.status === "queued")} onClick={() => void perform("run", runNext)}><Play />{busy === "run" ? "กำลังเริ่ม..." : "Run All"}</button>
                {processingItems.length > 0 && <button type="button" className="stop" disabled={busy === "stop"} onClick={() => void perform("stop", stopProcessing, `ส่งคำสั่งหยุด ${processingItems.length} Queue Runner แล้ว`)}><CirclePause />{busy === "stop" ? "กำลังหยุด..." : <>Stop All <b>{processingItems.length}</b></>}</button>}
                {retryableQueue.length > 0 && <button type="button" className="retry" disabled={Boolean(busy)} onClick={() => void perform("retry-all", retryAll)}><RefreshCcw />{busy === "retry-all" ? "กำลัง Retry..." : <>Retry All <b>{retryableQueue.length}</b></>}</button>}
                <button type="button" className="bv2-autoplay" disabled={Boolean(busy)} title={`Auto Play ด้วย ${autoProvider === "grok" ? "Grok" : "Flow"}`} onClick={() => void openAutoPlay()}><Shuffle />Auto Play</button>
                {manageMode && liveSelectedQueueIds.length > 0 && <button type="button" className="bulk-delete" disabled={Boolean(busy)} onClick={() => { setBulkDeleteError(""); setBulkDeleteOpen(true); }}><Trash2 />ลบที่เลือก ({liveSelectedQueueIds.length})</button>}
                <button type="button" className={manageMode ? "manage active" : "manage"} disabled={Boolean(busy)} onClick={() => setManageMode((value) => { if (value) setSelectedQueueIds([]); return !value; })}><Settings2 />จัดการคิว</button>
              </div>
            </div>
            <div className="bv2-queue-table">
              <div className="bv2-queue-columns">{manageMode && <span className="bv2-queue-select"><input type="checkbox" aria-label="เลือกทั้งหมด" checked={allSelectableQueueSelected} onChange={toggleSelectAllQueue} /></span>}<span>#</span><span>Story / Project</span><span>Provider</span><span>ขั้นตอนปัจจุบัน</span><span>เวลา</span><span>สถานะ</span><span className="bv2-queue-actions-head" aria-hidden="true"><MoreVertical /></span></div>
              {activeQueue.length === 0 && <div className="bv2-empty-row">ยังไม่มี Project ในคิวงาน</div>}
              {activeQueue.map((item, index) => {
                const project = projectMap.get(item.projectId) || item.snapshot?.project;
                const baseInfo = fallbackStage[item.status] || fallbackStage.queued;
                const info = { ...baseInfo, step: runnerStep(item, results, logs) };
                const canReorder = item.status !== "processing" && !busy;
                const video = videoDisplay(item, project);
                const progress = itemProgress(item, results, video.sceneCount, logs);
                const creator = project?.characters?.[0]?.name || project?.career || "Blue Viral";
                return <div
                  className={`bv2-queue-row ${draggedId === item.id ? "dragging" : ""} ${dragOverId === item.id ? "drag-over" : ""}`}
                  key={item.id}
                  draggable={canReorder}
                  onDragStart={(event) => { if (!canReorder) { event.preventDefault(); return; } setDraggedId(item.id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", item.id); }}
                  onDragOver={(event) => { if (!canReorder) return; event.preventDefault(); setDragOverId(item.id); event.dataTransfer.dropEffect = "move"; }}
                  onDrop={(event) => { event.preventDefault(); const source = event.dataTransfer.getData("text/plain") || draggedId; if (source) void moveQueue(source, item.id); setDraggedId(null); setDragOverId(null); }}
                  onDragEnd={() => { setDraggedId(null); setDragOverId(null); }}
                >
                  {manageMode && <span className="bv2-queue-select"><input type="checkbox" aria-label={`เลือก ${project?.title || "Project"}`} disabled={item.status === "processing"} checked={selectedQueueIds.includes(item.id)} onChange={() => toggleQueueSelection(item.id)} /></span>}
                  <span className="bv2-drag" title="ลากเพื่อเปลี่ยนลำดับ"><GripVertical />{index + 1}</span>
                  <div className="bv2-queue-story">
                    {portrait(project, "queue-photo")}
                    <span>
                      <strong>{project?.title || "Untitled Project"}</strong>
                      <small>{creator}</small>
                      <span className="bv2-queue-tags"><i>{video.label}</i><i>9:16</i></span>
                    </span>
                  </div>
                  <ProviderBadge provider={item.provider === "grok" ? "Grok" : "Google Flow"} />
                  <TablePipelineSteps step={info.step} status={item.status} />
                  <span className="bv2-time">{queueTimeLabel(item, activeQueue.slice(0, index + 1).filter((row) => row.status === "queued").length)}</span>
                  <StatusBadge item={item} progress={progress} />
                  <div className="bv2-row-menu" onPointerDown={(event) => event.stopPropagation()}>
                    <button type="button" aria-label="เมนู Queue" aria-expanded={menuOpen === item.id} disabled={Boolean(busy)} onClick={(event) => {
                      if (menuOpen === item.id) { setMenuOpen(null); return; }
                      const canvas = event.currentTarget.closest(".main-canvas") as HTMLElement | null;
                      const canvasRect = canvas?.getBoundingClientRect();
                      const scale = canvas && canvasRect ? canvasRect.width / canvas.offsetWidth : 1;
                      const btnRect = event.currentTarget.getBoundingClientRect();
                      setMenuAnchor({
                        top: canvasRect ? (btnRect.bottom - canvasRect.top) / scale + 3 : btnRect.bottom + 3,
                        right: canvasRect ? (canvasRect.right - btnRect.right) / scale : window.innerWidth - btnRect.right,
                      });
                      setMenuOpen(item.id);
                    }}><MoreVertical /></button>
                    {menuOpen === item.id && menuAnchor && <div className="bv2-popover" style={{ top: `${menuAnchor.top}px`, right: `${menuAnchor.right}px` }}>
                      <button type="button" disabled={!canReorder || index === 0} onClick={() => moveBy(item.id, -1)}><ArrowUp />เลื่อนขึ้น</button>
                      <button type="button" disabled={!canReorder || index === activeQueue.length - 1} onClick={() => moveBy(item.id, 1)}><ArrowDown />เลื่อนลง</button>
                      <i />
                      <button type="button" className="delete" disabled={item.status === "processing" || busy === `delete-${item.id}`} onClick={() => removeFromQueue(item)}><Trash2 />{busy === `delete-${item.id}` ? "กำลังลบ..." : "ลบออกจากคิว"}</button>
                      {item.status === "processing" && <small>หยุดงานก่อนจึงจะลบได้</small>}
                    </div>}
                  </div>
                </div>;
              })}
            </div>
            <div className="bv2-queue-foot"><span>{activeQueue.length} Projects · ลาก <GripVertical /> เพื่อจัดลำดับ</span>{manageMode && <b><Sparkles />โหมดจัดการคิวเปิดอยู่</b>}</div>
          </section>
        </div>

        <aside className="bv2-right-rail">
          <section className="panel bv2-status-overview">
            <div className="bv2-side-head"><h2><Activity />ภาพรวมสถานะ</h2></div>
            <div className="bv2-stats-grid">
              <article className="bv2-stat-card blue">
                <FileText /><strong>{draftCount}</strong><small>ร่างโปรเจกต์</small>
                <Link href="/create-project">ดูทั้งหมด <ArrowRight /></Link>
              </article>
              <article className="bv2-stat-card violet">
                <List /><strong>{activeQueue.length}</strong><small>ในคิวงาน</small>
                <a href="#queue">ดูทั้งหมด <ArrowRight /></a>
              </article>
              <article className="bv2-stat-card green">
                <TimerReset /><strong>{completedCount}</strong><small>ผลลัพธ์เสร็จสิ้น</small>
                <Link href="/results">ดูทั้งหมด <ArrowRight /></Link>
              </article>
            </div>
          </section>

          <section className="panel bv2-drafts">
            <div className="bv2-side-head"><h2>ร่างโปรเจกต์ (Drafts)</h2><button type="button" onClick={() => setDraftsModalOpen(true)}>ดูทั้งหมด</button></div>
            <div className="bv2-draft-list">
              {drafts.length === 0 && <div className="bv2-empty-row">ยังไม่มี Draft Project</div>}
              {drafts.map((project) => {
                const video = videoDisplay(undefined, project);
                return <article key={project.id}>
                  <span className="bv2-doc"><FilePenLine /></span>
                  <div>
                    <strong>{project.title}</strong>
                    <small>อัปเดต {relativeTime(project.updatedAt)} · 9:16</small>
                    <small className="bv2-draft-model">{video.label}{video.durationSec ? ` · ${video.sceneCount} ฉาก` : ""}</small>
                  </div>
                  <div className="bv2-draft-actions">
                    <Link href={`/create-project?id=${project.id}`}><FilePenLine />แก้ไข</Link>
                    <button disabled={Boolean(busy)} onClick={() => void perform(`queue-${project.id}`, () => addDraftToQueue(project), "เพิ่ม Draft เข้า Queue แล้ว")}><Plus />คิว</button>
                  </div>
                </article>;
              })}
            </div>
          </section>

          <section className="panel bv2-results">
            <div className="bv2-side-head"><h2>ผลลัพธ์ล่าสุด</h2><Link href="/results">ดูทั้งหมด <ArrowRight /></Link></div>
            <div className="bv2-result-grid">
              {visibleResults.length === 0 && <div className="bv2-empty-results"><Clapperboard /><span>วิดีโอที่สร้างเสร็จจะแสดงที่นี่</span></div>}
              {visibleResults.map((result) => {
                const project = projectMap.get(result.projectId);
                return <article key={result.id}>
                  <div className="bv2-result-media">
                    {result.outputUrl
                      ? <video src={result.outputUrl} poster={result.metadata?.sourceImageUrl} preload="metadata" muted />
                      : portrait(project)}
                    {result.outputUrl && <VideoPlayButton label={`เล่นวิดีโอ ${result.projectTitle || project?.title || "Project"}`} onClick={() => setSelectedVideo(result)} />}
                    <small>{formatDuration(result.durationSeconds)}</small>
                  </div>
                  <div className="bv2-result-meta">
                    <strong>{result.projectTitle || project?.title || "Untitled Project"}</strong>
                    <span className="bv2-completed-badge"><Check />Completed</span>
                  </div>
                </article>;
              })}
            </div>
          </section>
        </aside>
      </div>
      <ModalFrame open={autoPlayOpen} title="Auto Play — สุ่มสร้าง Project" onClose={() => setAutoPlayOpen(false)} className="bv2-autoplay-modal">
        <div className="bv2-autoplay-form">
          {/* Career source, side by side: type one, or take them from Device Manager. The switch
              wins when it is on - the text box is left readable but ignored, and the caption says
              so, rather than silently discarding what the operator typed. */}
          <div className="bv2-autoplay-row">
            <label>
              <span>อาชีพ</span>
              <input
                value={autoPlayCareer}
                onChange={(event) => setAutoPlayCareer(event.target.value)}
                placeholder="ไม่กรอก = สุ่มอาชีพ"
                disabled={autoPlayCareerFromDevice}
              />
            </label>
            <label>
              <span>อาชีพจาก Device</span>
              <button
                type="button"
                role="switch"
                aria-checked={autoPlayCareerFromDevice}
                className={`bv2-autoplay-switch${autoPlayCareerFromDevice ? " on" : ""}`}
                disabled={!autoPlayCareerFromDevice && usableCareerDeviceList.length === 0}
                onClick={() => setAutoPlayCareerFromDevice((value) => !value)}
              >
                <span>{autoPlayCareerFromDevice ? "เปิดใช้งาน" : "ปิดอยู่"}</span>
                <i aria-hidden="true" />
              </button>
            </label>
          </div>
          <p className="bv2-autoplay-hint">
            {usableCareerDeviceList.length === 0
              ? "ยังไม่มี Device ที่ตั้งอาชีพไว้ — ตั้งได้ที่หน้า Device Manager"
              : autoPlayCareerFromDevice
                ? `ใช้อาชีพและเพศจาก ${usableCareerDeviceList.length} Device · แจกให้ครบทุกเครื่องก่อน แล้วที่เหลือสุ่มแบบไม่ซ้ำเครื่อง`
                : `มี ${usableCareerDeviceList.length} Device ที่ตั้งอาชีพไว้`}
          </p>
          {/* The two "what kind of story" choices sit side by side because they are read
              together; the count below is a separate decision. */}
          <div className="bv2-autoplay-row">
            <label>
              <span>อารมณ์ภาพยนตร์</span>
              <select className="bv2-autoplay-select" value={autoPlayMood} onChange={(event) => setAutoPlayMood(event.target.value)}>
                <option value="random">สุ่มอารมณ์</option>
                {CINEMATIC_MOODS.filter((mood) => mood !== "อื่นๆ").map((mood) => <option key={mood} value={mood}>{mood}</option>)}
              </select>
            </label>
            <label>
              <span>เพศตัวละคร</span>
              <select className="bv2-autoplay-select" value={autoPlayGender} onChange={(event) => setAutoPlayGender(event.target.value)}>
                <option value="random">สุ่มเพศ</option>
                <option value="male">ชาย</option>
                <option value="female">หญิง</option>
              </select>
            </label>
          </div>
          {/* Same grid as the row above with the second cell left empty, so the box lines up
              exactly with the column over it instead of being centred or eyeballed to a width. */}
          <div className="bv2-autoplay-row">
            <label>
              <span>จำนวน Project</span>
              <input inputMode="numeric" value={autoPlayCount} onChange={(event) => setAutoPlayCount(event.target.value.replace(/[^0-9]/g, ""))} placeholder="ไม่กรอก = 1" />
            </label>
          </div>
          <div className="bv2-autoplay-mode">
            <span>จำนวนฉาก</span>
            <div className="cp-stepper">
              <button type="button" aria-label="ลดจำนวนฉาก" disabled={autoPlaySceneCount <= 1} onClick={() => setAutoPlaySceneCount((value) => Math.max(1, value - 1))}><Minus /></button>
              <strong>{autoPlaySceneCount}</strong>
              <button type="button" aria-label="เพิ่มจำนวนฉาก" disabled={autoPlaySceneCount >= 10} onClick={() => setAutoPlaySceneCount((value) => Math.min(10, value + 1))}><Plus /></button>
            </div>
          </div>
          <div className="bv2-autoplay-mode">
            <span>ระบบสร้างวิดีโอ</span>
            <div className="cp-provider-seg">
              <button type="button" className={autoProvider === "google-flow" ? "on" : ""} onClick={() => setAutoProvider("google-flow")}><GoogleGIcon />Google Flow</button>
              {GROK_ENABLED && <button type="button" className={autoProvider === "grok" ? "on" : ""} onClick={() => setAutoProvider("grok")}><GrokLogo />Grok</button>}
            </div>
          </div>
          {autoProvider === "google-flow" && <div className="bv2-autoplay-mode">
            <span>Video Model</span>
            <div className="cp-provider-seg cp-prompt-mode-seg">
              <button type="button" className={autoPlayVideoModel.startsWith("abra_r2v_") ? "on" : ""} onClick={() => setAutoPlayVideoModel("abra_r2v_10s")}>Omni Flash (แนะนำ)</button>
              {/* <button type="button" className={autoPlayVideoModel === "veo_3_1_r2v_lite" ? "on" : ""} onClick={() => setAutoPlayVideoModel("veo_3_1_r2v_lite")}>Veo 3.1 · Lite</button> */}
              <button type="button" className={autoPlayVideoModel === "veo_3_1_r2v_lite_low_priority" ? "on" : ""} onClick={() => setAutoPlayVideoModel("veo_3_1_r2v_lite_low_priority")}>Veo 3.1 · Lite ฟรี (เฉพาะบัญชีUltra)</button>
            </div>
            {autoPlayVideoModel.startsWith("abra_r2v_") && <div className="cp-chip-row">
              <span className="cp-chip-row-label">วินาทีต่อฉาก</span>
              {(["abra_r2v_4s", "abra_r2v_6s", "abra_r2v_8s", "abra_r2v_10s"] as const).map((key) => <button
                key={key}
                type="button"
                className={`cp-chip ${autoPlayVideoModel === key ? "on" : ""}`}
                onClick={() => setAutoPlayVideoModel(key)}
              >{key.replace("abra_r2v_", "")}</button>)}
            </div>}
          </div>}
          <div className="bv2-autoplay-mode">
            <span>วิธีคิดบท</span>
            <div className="bv2-autoplay-mode-toggle">
              <button type="button" className={autoPlayPromptMode === "local-template" ? "on" : ""} onClick={() => setAutoPlayPromptMode("local-template")}>ใช้ระบบคิดบท</button>
              <button type="button" className={autoPlayPromptMode === "api-assisted" ? "on" : ""} disabled={!promptApiReady} title={promptApiReady ? "" : "ยังไม่ได้ตั้งค่า API Key ในหน้า Setting API"} onClick={() => setAutoPlayPromptMode("api-assisted")}>AI คิดบท (API)</button>
            </div>
            {!promptApiReady && <small>ตั้งค่า OpenAI, OpenRouter หรือ Gemini API Key ที่หน้า Setting API ก่อน จึงจะเลือกโหมดนี้ได้</small>}
          </div>
        </div>
        <footer className="bv2-autoplay-actions">
          <button type="button" className="cancel" onClick={() => setAutoPlayOpen(false)}>ยกเลิก</button>
          <button type="button" className="primary" onClick={submitAutoPlay}><Shuffle />สุ่มสร้าง Project</button>
        </footer>
      </ModalFrame>
      <ConfirmDeleteModal
        open={Boolean(deleteCandidate)}
        title="ลบ Project ออกจาก Queue"
        itemName={deleteCandidate ? projectMap.get(deleteCandidate.projectId)?.title || deleteCandidate.snapshot?.project?.title || `Project ${displayProjectId(deleteCandidate.projectId)}` : ""}
        description="Project นี้จะถูกลบออกจากระบบอย่างถาวร และจะไม่ถูกเพิ่มกลับไปในฉบับร่าง"
        pending={Boolean(deleteCandidate && busy === `delete-${deleteCandidate.id}`)}
        error={deleteError}
        onCancel={() => { if (!busy) { setDeleteCandidate(null); setDeleteError(""); } }}
        onConfirm={() => void confirmRemoveFromQueue()}
      />
      <ConfirmDeleteModal
        open={bulkDeleteOpen}
        title="ลบ Project ที่เลือกออกจาก Queue"
        itemName={`${liveSelectedQueueIds.length} Project ที่เลือก`}
        description="Project ทั้งหมดที่เลือกจะถูกลบออกจากระบบอย่างถาวร และจะไม่ถูกเพิ่มกลับไปในฉบับร่าง"
        pending={busy === "bulk-delete"}
        error={bulkDeleteError}
        onCancel={() => { if (!busy) { setBulkDeleteOpen(false); setBulkDeleteError(""); } }}
        onConfirm={() => void confirmBulkDeleteFromQueue()}
      />
      <VideoModal
        open={Boolean(selectedVideo?.outputUrl)}
        source={selectedVideo?.outputUrl || ""}
        poster={selectedVideo?.metadata?.sourceImageUrl}
        projectTitle={selectedVideo?.projectTitle || projectMap.get(selectedVideo?.projectId || "")?.title || "Final Video"}
        projectId={selectedVideo?.projectId || ""}
        onClose={() => setSelectedVideo(null)}
      />
      <DraftsModal
        open={draftsModalOpen}
        onClose={() => setDraftsModalOpen(false)}
        drafts={draftRows}
        busy={busy}
        onQueue={queueDraftById}
        onDelete={requestDeleteDraft}
      />
      <ConfirmDeleteModal
        open={Boolean(draftDeleteCandidate)}
        title="ลบ Draft Project"
        itemName={draftDeleteCandidate?.title || ""}
        description="การลบนี้ถาวรและไม่สามารถกู้คืนได้ ข้อมูลร่างโปรเจกต์ทั้งหมดจะถูกลบออกจากระบบ"
        pending={Boolean(draftDeleteCandidate && busy === `delete-draft-${draftDeleteCandidate.id}`)}
        error={draftDeleteError}
        onCancel={() => { if (!busy) { setDraftDeleteCandidate(null); setDraftDeleteError(""); } }}
        onConfirm={() => void confirmDeleteDraft()}
      />
    </div>
  </AppShell>;
}
