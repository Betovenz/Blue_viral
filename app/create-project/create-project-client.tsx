"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { GROK_ENABLED } from "@/lib/client/feature-flags";
import { AppShell, GoogleGIcon, GrokLogo } from "../ui";
import { ConfirmDeleteModal, ConfirmModal, ModalFrame } from "../shared-modals";
import { Check, ChevronDown, Copy, Eye, GripVertical, Info, Minus, Pencil, Plus, RefreshCw, Save, Send, Trash2, UserRound, Video, X } from "lucide-react";
import { NEW_PROJECT_VIDEO_MODEL, normalizeVideoModelKey, VIDEO_MODEL_DURATIONS } from "@/lib/pipeline/video-models.js";
import { buildMoodStoryRequirements, CINEMATIC_MOODS, normalizeCinematicMood, normalizeSceneCount, randomProjectTitle, resizeSceneInputs } from "@/lib/data/create-project-settings.mjs";
import { pickCareerDialogues } from "@/lib/data/career-dialogue-library.js";
import { pickCareerStoryFormat } from "@/lib/data/career-story-format-library.js";
import { loadPageSettings, overwritePageSettings } from "@/lib/client/page-settings";
import { localBridgeFetch } from "@/lib/client/local-bridge";
import { useFlowAccountStatus } from "@/lib/client/flow-account-status-store";
import { buildLockedCharacterDescription } from "@/lib/pipeline/project-character-prompt.mjs";
import { buildProjectScenePrompts } from "@/lib/pipeline/project-prompts";
import { resolveCareerSceneBriefs } from "@/lib/pipeline/scene-plan.mjs";

// Replaces window.confirm() — see ConfirmModal in ../shared-modals.
type PendingConfirm = { title: string; message: string; confirmLabel?: string; tone?: "danger" | "primary"; onConfirm: () => void };
type Provider = "google-flow" | "grok";
type GrokImageProvider = "google-flow" | "grok";
type VideoPromptMode = "local-template" | "api-assisted";
type VideoModel = "abra_r2v_4s" | "abra_r2v_6s" | "abra_r2v_8s" | "abra_r2v_10s" | "veo_3_1_r2v_lite_low_priority" | "veo_3_1_r2v_lite";
type PersistedVideoModel = VideoModel | "abra_t2v_10s";
type SelectedCharacter = { id: string; name: string; role: string; referenceAssetUrl?: string | null; description?: string; prompt?: string; appearancePrompt?: string };
type FormState = { title: string; career: string; gender: "male" | "female"; storyType: string; tone: string; provider: Provider; grokImageProvider: GrokImageProvider; videoPromptMode: VideoPromptMode; videoModel: VideoModel; sceneInputs: string[]; summary: string; cinematicMood: string; customMood: string; dialogueLibraryVersion: number; storyFormatLibraryVersion: number };
type LoadedProject = {
  title: string;
  career: string;
  summary?: string;
  videoModel?: PersistedVideoModel | null;
  sceneDurationSec?: number | null;
  sceneCount?: number | null;
  cinematicMood?: string | null;
  customMood?: string | null;
  draft?: { content?: Partial<Omit<FormState, "videoModel">> & { videoModel?: PersistedVideoModel | null } } | null;
  scenes?: Array<{ id: string; narrative?: string }>;
  characters?: SelectedCharacter[];
};
type LibraryCharacter = {
  id: string;
  name: string;
  career: string;
  gender: "male" | "female";
  provider: Provider;
  referenceAssetUrl?: string | null;
  description?: string;
  prompt?: string;
};
const initial: FormState = { title: "", career: "", gender: "male", storyType: pickCareerStoryFormat("ดราม่า", () => 0), tone: "สมจริง เข้มข้น และให้กำลังใจ", provider: "google-flow", grokImageProvider: "google-flow", videoPromptMode: "local-template", videoModel: NEW_PROJECT_VIDEO_MODEL, sceneInputs: [""], summary: "", cinematicMood: "ดราม่า", customMood: "", dialogueLibraryVersion: 1, storyFormatLibraryVersion: 1 };

const OMNI_FLASH_VARIANTS: Array<{ key: VideoModel; seconds: number; credits: number }> = [
  { key: "abra_r2v_4s", seconds: 4, credits: 7 },
  { key: "abra_r2v_6s", seconds: 6, credits: 10 },
  { key: "abra_r2v_8s", seconds: 8, credits: 12 },
  { key: "abra_r2v_10s", seconds: 10, credits: 15 },
];
const VALID_VIDEO_MODELS: VideoModel[] = [...OMNI_FLASH_VARIANTS.map((variant) => variant.key), "veo_3_1_r2v_lite", "veo_3_1_r2v_lite_low_priority"];
const COMING_SOON_VIDEO_MODELS = ["Veo 3.1 · Fast", "Veo 3.1 · Quality"];

function isValidVideoModel(value: string): value is VideoModel {
  return (VALID_VIDEO_MODELS as string[]).includes(value);
}

function isOmniFlash(model: VideoModel) {
  return model.startsWith("abra_r2v_");
}

function videoModelLabel(model: VideoModel) {
  const variant = OMNI_FLASH_VARIANTS.find((entry) => entry.key === model);
  if (variant) return `Omni Flash ${variant.seconds}s`;
  return model === "veo_3_1_r2v_lite_low_priority" ? "Veo 3.1 · Lite ฟรี 8s" : "Veo 3.1 · Lite 8s";
}

function sceneLabel(index: number, total: number) {
  if (index === 0) return "เปิดเรื่อง";
  if (total > 1 && index === total - 1) return "บทสรุป";
  return `ฉาก ${index + 1}`;
}

function savedAgoLabel(date: Date) {
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 5) return "บันทึกล่าสุดเมื่อสักครู่";
  if (seconds < 60) return `บันทึกล่าสุดเมื่อ ${seconds} วินาทีที่แล้ว`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `บันทึกล่าสุดเมื่อ ${minutes} นาทีที่แล้ว`;
  return `บันทึกล่าสุดเมื่อ ${Math.floor(minutes / 60)} ชม. ที่แล้ว`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: init?.body ? { "Content-Type": "application/json" } : undefined });
  const payload = await response.json() as { ok: boolean; data?: T; error?: { message: string } };
  if (!response.ok || !payload.ok || !payload.data) throw new Error(payload.error?.message || "ทำรายการไม่สำเร็จ");
  return payload.data;
}

export default function CreateProjectClient() {
  const [form, setForm] = useState<FormState>(initial);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [character, setCharacter] = useState<SelectedCharacter | null>(null);
  const [libraryCharacterId, setLibraryCharacterId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [savingDefault, setSavingDefault] = useState(false);
  const [preferenceMessage, setPreferenceMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [, setTick] = useState(0);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [draggedScene, setDraggedScene] = useState<number | null>(null);
  const [dragOverScene, setDragOverScene] = useState<number | null>(null);
  const [persistNewDefaults, setPersistNewDefaults] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [promptPreviewIndex, setPromptPreviewIndex] = useState<number | null>(null);
  const [promptApiReady, setPromptApiReady] = useState(false);
  const apiDefaultAppliedRef = useRef(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const flowStatus = useFlowAccountStatus();
  const sceneDurationSec = form.provider === "grok" ? 10 : VIDEO_MODEL_DURATIONS[form.videoModel];
  const effectiveSceneCount = form.sceneInputs.length;
  const totalSeconds = effectiveSceneCount * sceneDurationSec;
  const lockedCharacterDescription = useMemo(() => buildLockedCharacterDescription({
    gender: form.gender,
    career: form.career,
    summary: form.summary,
    storyType: form.storyType,
    tone: form.tone,
    sceneInputs: form.sceneInputs,
    cinematicMood: form.cinematicMood,
    customMood: form.customMood,
    savedDescription: character?.description,
    savedAppearance: character?.prompt || character?.appearancePrompt,
  }), [form, character]);
  const characterPromptPreview = `${lockedCharacterDescription} Generate exactly one Character Image for reuse as the identity reference across every Storyboard scene.`;
  const scenePromptPreviews = useMemo(() => {
    const sceneTexts = resolveCareerSceneBriefs({
      sceneCount: form.sceneInputs.length,
      career: form.career,
      storyType: form.storyType,
      summary: form.summary,
      cinematicMood: form.cinematicMood === "อื่นๆ" ? form.customMood : form.cinematicMood,
    });
    return sceneTexts.map((sceneText, index) => buildProjectScenePrompts({
      sceneNumber: index + 1,
      sceneText,
      career: form.career,
      tone: form.tone,
      storyType: form.storyType,
      summary: form.summary,
      cinematicMood: form.cinematicMood,
      customMood: form.customMood,
      sceneCount: effectiveSceneCount,
      dialogue: form.sceneInputs[index],
      characterDescription: lockedCharacterDescription,
      voiceGender: form.gender,
      durationSeconds: sceneDurationSec as 4 | 6 | 8 | 10,
    }));
  }, [form, sceneDurationSec, effectiveSceneCount, lockedCharacterDescription]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("id")) return;
    // A character selected via the URL owns career/gender for this mount; the
    // stored draft below must not race it and clobber that binding back out.
    const selectedCharacterId = params.get("characterId");
    let cancelled = false;
    void Promise.all([
      loadPageSettings("create-project"),
      request<{ preferences: { defaultSceneCount?: number } }>("/api/preferences/create-project").catch(() => ({ preferences: {} })),
    ]).then(([stored, { preferences }]) => {
      if (cancelled) return;
      const saved = stored.form && typeof stored.form === "object" ? stored.form as Partial<FormState> : {};
      const savedScenes = saved.dialogueLibraryVersion === 1 && Array.isArray(saved.sceneInputs) ? saved.sceneInputs.filter((value): value is string => typeof value === "string").slice(0, 10) : [];
      const count = savedScenes.length || normalizeSceneCount(preferences.defaultSceneCount, 1);
      const savedMood = normalizeCinematicMood(saved.cinematicMood);
      const dialogueInputs = resizeSceneInputs(savedScenes, count).sceneInputs;
      const missingDialogues = dialogueInputs.filter((value) => !value.trim()).length;
      const generatedDialogues = pickCareerDialogues(savedMood, missingDialogues, Math.random, dialogueInputs);
      let generatedIndex = 0;
      const normalizedModel = normalizeVideoModelKey(saved.videoModel);
      setForm((current) => ({
        ...current,
        title: typeof saved.title === "string" ? saved.title : current.title || randomProjectTitle(),
        career: selectedCharacterId ? current.career : typeof saved.career === "string" ? saved.career : current.career,
        summary: typeof saved.summary === "string" ? saved.summary : current.summary,
        gender: selectedCharacterId ? current.gender : saved.gender === "female" ? "female" : "male",
        storyType: saved.storyFormatLibraryVersion === 1 && typeof saved.storyType === "string" && saved.storyType.trim() ? saved.storyType : pickCareerStoryFormat(savedMood),
        tone: typeof saved.tone === "string" ? saved.tone : current.tone,
        provider: saved.provider === "grok" ? "grok" : "google-flow",
        grokImageProvider: saved.grokImageProvider === "grok" ? "grok" : "google-flow",
        videoPromptMode: saved.videoPromptMode === "api-assisted" ? "api-assisted" : "local-template",
        videoModel: isValidVideoModel(normalizedModel) ? normalizedModel : "abra_r2v_10s",
        sceneInputs: dialogueInputs.map((value) => value.trim() ? value : generatedDialogues[generatedIndex++]),
        cinematicMood: savedMood,
        customMood: typeof saved.customMood === "string" ? saved.customMood : current.customMood,
        dialogueLibraryVersion: 1,
        storyFormatLibraryVersion: 1,
      }));
      setPersistNewDefaults(true);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!promptApiReady || !persistNewDefaults || apiDefaultAppliedRef.current) return;
    if (new URLSearchParams(window.location.search).get("id")) return;
    // A configured Prompt API should be useful without another hidden setup step. New
    // projects therefore start in API-assisted mode; the user can still switch back.
    const timer = window.setTimeout(() => {
      apiDefaultAppliedRef.current = true;
      setForm((current) => ({ ...current, videoPromptMode: "api-assisted" }));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [persistNewDefaults, promptApiReady]);

  useEffect(() => {
    if (!persistNewDefaults) return;
    overwritePageSettings("create-project", { form });
  }, [form, persistNewDefaults]);

  useEffect(() => {
    let cancelled = false;
    localBridgeFetch("/api/settings/api-keys", { cache: "no-store", signal: AbortSignal.timeout(5_000) })
      .then((response) => response.json())
      .then((payload: { ok?: boolean; data?: { providers?: Record<string, { configured?: boolean }> } }) => {
        if (cancelled || payload.ok !== true) return;
        const providers = payload.data?.providers || {};
        setPromptApiReady(["openai", "openrouter", "gemini"].some((key) => providers[key]?.configured));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("id");
    const selectedCharacterId = params.get("characterId");
    if (!id && selectedCharacterId) {
      // The selected library character is external URL state synchronized once on mount.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setBusy(true);
      request<{ character: LibraryCharacter }>(`/api/characters/${selectedCharacterId}`).then(({ character: selected }) => {
        setLibraryCharacterId(selected.id);
        setCharacter({ id: selected.id, name: selected.name, role: selected.career, referenceAssetUrl: selected.referenceAssetUrl, description: selected.description, prompt: selected.prompt });
        setForm((current) => ({
          ...current,
          career: selected.career,
          gender: selected.gender,
          provider: "google-flow",
        }));
      }).catch((reason) => setError(reason.message)).finally(() => setBusy(false));
      return;
    }
    if (!id) return;
    setProjectId(id); setBusy(true);
    request<{ project: LoadedProject }>(`/api/projects/${id}`).then(({ project }) => {
      const setup = project.draft?.content || {};
      const savedSceneInputs = setup.dialogueLibraryVersion === 1 && Array.isArray(setup.sceneInputs)
        ? setup.sceneInputs
        : (project.scenes || []).map((scene) => scene.narrative || "");
      const savedSceneCount = normalizeSceneCount(setup.sceneCount ?? project.sceneCount, savedSceneInputs.length || 1);
      const normalizedSavedVideoModel = normalizeVideoModelKey(setup.videoModel ?? project.videoModel ?? NEW_PROJECT_VIDEO_MODEL);
      const savedVideoModel: VideoModel = isValidVideoModel(normalizedSavedVideoModel)
        ? normalizedSavedVideoModel
        : NEW_PROJECT_VIDEO_MODEL;
      const savedMood = normalizeCinematicMood(setup.cinematicMood ?? project.cinematicMood);
      const dialogueInputs = resizeSceneInputs(savedSceneInputs, savedSceneCount).sceneInputs;
      const generated = pickCareerDialogues(savedMood, dialogueInputs.filter((value) => !value.trim()).length, Math.random, dialogueInputs);
      let generatedIndex = 0;
      setForm({ title: project.title, career: project.career, summary: project.summary || "", gender: setup.gender === "female" ? "female" : "male", storyType: setup.storyType || initial.storyType, tone: setup.tone || initial.tone, provider: setup.provider === "grok" ? "grok" : "google-flow", grokImageProvider: setup.grokImageProvider === "grok" ? "grok" : "google-flow", videoPromptMode: setup.videoPromptMode === "api-assisted" ? "api-assisted" : "local-template", videoModel: savedVideoModel, sceneInputs: dialogueInputs.map((value) => value.trim() ? value : generated[generatedIndex++]), cinematicMood: savedMood, customMood: typeof setup.customMood === "string" ? setup.customMood : typeof project.customMood === "string" ? project.customMood : "", dialogueLibraryVersion: 1, storyFormatLibraryVersion: 1 });
      setCharacter(project.characters?.[0] || null);
    }).catch((reason) => setError(reason.message)).finally(() => setBusy(false));
  }, []);

  useEffect(() => {
    if (!lastSavedAt) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [lastSavedAt]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    function close(event: PointerEvent) {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target as Node)) setModelMenuOpen(false);
    }
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [modelMenuOpen]);

  const valid = useMemo(() => form.title.trim() && form.career.trim(), [form.title, form.career]);
  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((current) => ({ ...current, [key]: value }));

  function changeSceneCount(nextCount: number) {
    const resized = resizeSceneInputs(form.sceneInputs, nextCount);
    const apply = () => {
      const missing = resized.sceneInputs.filter((value) => !value.trim()).length;
      const generated = pickCareerDialogues(form.cinematicMood, missing, Math.random, resized.sceneInputs);
      let generatedIndex = 0;
      update("sceneInputs", resized.sceneInputs.map((value) => value.trim() ? value : generated[generatedIndex++]));
    };
    if (resized.requiresConfirmation) {
      setPendingConfirm({
        title: "ลดจำนวนฉาก",
        message: "การลดจำนวนฉากจะลบบทพูดในฉากท้ายๆ ต้องการดำเนินการต่อหรือไม่?",
        confirmLabel: "ลดจำนวนฉาก",
        tone: "danger",
        onConfirm: apply,
      });
      return;
    }
    apply();
  }

  function removeScene(index: number) {
    if (form.sceneInputs.length <= 1) return;
    const apply = () => update("sceneInputs", form.sceneInputs.filter((_, sceneIndex) => sceneIndex !== index));
    if (form.sceneInputs[index]?.trim()) {
      setPendingConfirm({
        title: "ลบฉาก",
        message: `ฉาก ${index + 1} มีบทพูดอยู่ ต้องการลบหรือไม่?`,
        confirmLabel: "ลบ",
        tone: "danger",
        onConfirm: apply,
      });
      return;
    }
    apply();
  }

  function duplicateScene(index: number) {
    if (form.sceneInputs.length >= 10) return;
    const next = [...form.sceneInputs];
    next.splice(index + 1, 0, pickCareerDialogues(form.cinematicMood, 1, Math.random, form.sceneInputs)[0]);
    update("sceneInputs", next.slice(0, 10));
  }

  function reorderScene(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || from >= form.sceneInputs.length || to >= form.sceneInputs.length) return;
    const next = [...form.sceneInputs];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    update("sceneInputs", next);
  }

  function randomizeSceneDialogue(index: number) {
    const [dialogue] = pickCareerDialogues(form.cinematicMood, 1, Math.random, form.sceneInputs);
    update("sceneInputs", form.sceneInputs.map((value, sceneIndex) => sceneIndex === index ? dialogue : value));
  }

  async function setDefaultSceneCount() {
    setSavingDefault(true); setPreferenceMessage(""); setError("");
    try {
      await request("/api/preferences/create-project", { method: "PATCH", body: JSON.stringify({ defaultSceneCount: effectiveSceneCount }) });
      setPreferenceMessage(`ตั้งค่าเริ่มต้นเป็น ${effectiveSceneCount} ฉากแล้ว`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "บันทึกค่าเริ่มต้นไม่สำเร็จ");
    } finally {
      setSavingDefault(false);
    }
  }

  async function save() {
    if (!valid) throw new Error("กรุณากรอกชื่อ Project และอาชีพ");
    const payload = {
      ...form,
      videoModel: form.provider === "google-flow" ? form.videoModel : null,
      sceneDurationSec,
      sceneCount: form.sceneInputs.length,
      characterId: projectId ? undefined : libraryCharacterId || undefined,
    };
    if (projectId) {
      await request(`/api/projects/${projectId}`, { method: "PATCH", body: JSON.stringify(payload) });
      return projectId;
    }
    const { project } = await request<{ project: { id: string } }>("/api/projects", { method: "POST", body: JSON.stringify(payload) });
    setPersistNewDefaults(false);
    setProjectId(project.id);
    window.history.replaceState({}, "", `/create-project?id=${project.id}`);
    return project.id;
  }

  async function perform(queueAfterSave: boolean) {
    setBusy(true); setError(""); setMessage("");
    try {
      const id = await save();
      setLastSavedAt(new Date());
      if (queueAfterSave) {
        await request("/api/queue", { method: "POST", body: JSON.stringify({ projectId: id, provider: form.provider }) });
        window.location.href = "/";
      } else setMessage("บันทึกร่างแล้ว");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "ทำรายการไม่สำเร็จ"); }
    finally { setBusy(false); }
  }

  async function copyProjectId() {
    if (!projectId) return;
    try {
      await navigator.clipboard.writeText(projectId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch { /* Clipboard permission unavailable; nothing to recover. */ }
  }

  async function confirmDeleteProject() {
    if (!projectId || deleteBusy) return;
    setDeleteBusy(true); setDeleteError("");
    try {
      await request(`/api/projects/${projectId}`, { method: "DELETE" });
      window.location.href = "/";
    } catch (reason) {
      setDeleteError(reason instanceof Error ? reason.message : "ลบ Project ไม่สำเร็จ");
      setDeleteBusy(false);
    }
  }

  const focusTitleField = () => {
    titleInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    titleInputRef.current?.focus();
  };

  const unselectCharacter = () => {
    setCharacter(null);
    setLibraryCharacterId(null);
  };

  return <AppShell active="create"><div className="cp-page">
    <header className="cp-head">
      <div className="cp-head-left">
        <h1>Create Project</h1>
        <div className="cp-title-row">
          <strong>{form.title || "โปรเจกต์ใหม่"}</strong>
          <button type="button" className="cp-edit-title" aria-label="แก้ไขชื่อ Project" onClick={focusTitleField}><Pencil /></button>
          <div className="cp-meta-row">
            <span className="cp-id">Project ID: <code>{projectId || "สร้างเมื่อบันทึก"}</code>
              {projectId && <button type="button" aria-label="คัดลอก Project ID" onClick={() => void copyProjectId()}>{copied ? <Check /> : <Copy />}</button>}
            </span>
            <span className="cp-draft-pill">Draft</span>
            {busy ? <span className="cp-saving">กำลังบันทึก…</span>
              : message ? <span className="cp-saved"><Check />{message}</span>
                : lastSavedAt ? <span className="cp-saved"><Check />{savedAgoLabel(lastSavedAt)}</span> : null}
          </div>
        </div>
      </div>
    </header>

    {error && <div className="api-notice error"><strong>ทำรายการไม่สำเร็จ</strong><span>{error}</span><button onClick={() => setError("")}>ปิด</button></div>}

    <div className="cp-layout cp-layout-3">
      <div className="cp-col">
        <section className="panel cp-card">
          <h2>1. ตัวละครหลัก</h2>
          {character ? (
            <div className="cp-character-ready">
              <span className="cp-character-avatar">
                {character.referenceAssetUrl
                  // User-selected character portrait; intentionally bypasses image optimization.
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={character.referenceAssetUrl} alt={character.name} />
                  : <UserRound />}
                <button type="button" className="cp-character-unselect" aria-label="ยกเลิกตัวละครที่เลือก" onClick={unselectCharacter}><X /></button>
              </span>
              <div className="cp-character-body">
                <strong>{character.name}</strong>
                <span>{character.role || form.career}</span>
                <small>Character ID: {character.id} · ใช้ตัวเดิมกับทุกฉาก</small>
              </div>
            </div>
          ) : (
            <div className="cp-character-empty">
              <a className="cp-character-avatar cp-character-avatar-link" href="/characters" aria-label="เลือกจาก Characters"><UserRound /><i className="cp-character-plus"><Plus /></i></a>
              <div className="cp-character-body">
                <strong>ยังไม่ได้เลือกตัวละคร</strong>
                <span>ระบบจะสร้างตัวละคร{form.gender === "female" ? "หญิง" : "ชาย"}สำหรับอาชีพ {form.career || "ที่ระบุ"} อัตโนมัติ</span>
              </div>
            </div>
          )}
          <div className="cp-character-prompt-preview" aria-live="polite">
            <div><strong>Prompt / อธิบายตัวละคร</strong><span>Real-time</span></div>
            <p>{characterPromptPreview}</p>
          </div>
        </section>

        <section className="panel cp-card cp-story-card">
          <h2>2. ข้อมูลเรื่อง</h2>
          <div className="cp-field">
            <label htmlFor="cp-title">ชื่อ Project</label>
            <input id="cp-title" ref={titleInputRef} value={form.title} onChange={(e) => update("title", e.target.value)} placeholder="เช่น ภารกิจนักดับเพลิง EP.01" />
          </div>
          <div className="cp-field">
            <label htmlFor="cp-career">อาชีพ (แนวเรื่องหลัก)</label>
            <input id="cp-career" value={form.career} onChange={(e) => update("career", e.target.value)} placeholder="เช่น นักดับเพลิง" />
          </div>
          <div className="cp-field">
            <label>เพศตัวละครหลัก</label>
            <div className="segmented">
              <button type="button" className={form.gender === "male" ? "selected" : ""} onClick={() => update("gender", "male")}>ชาย</button>
              <button type="button" className={form.gender === "female" ? "selected" : ""} onClick={() => update("gender", "female")}>หญิง</button>
            </div>
          </div>
        </section>
      </div>

      <div className="cp-col">
        <section className="panel cp-card">
          <h2>อารมณ์ &amp; บทพูด</h2>
          <div className="cp-field">
            <label htmlFor="cinematic-mood">อารมณ์ภาพยนตร์</label>
            <select id="cinematic-mood" value={form.cinematicMood} onChange={(event) => {
              const cinematicMood = event.target.value;
              setForm((current) => ({
                ...current,
                cinematicMood,
                tone: buildMoodStoryRequirements(cinematicMood, current.customMood),
                storyType: pickCareerStoryFormat(cinematicMood, Math.random, [current.storyType]),
                sceneInputs: pickCareerDialogues(cinematicMood, current.sceneInputs.length),
              }));
            }}>
              {CINEMATIC_MOODS.map((mood) => <option key={mood} value={mood}>{mood}</option>)}
            </select>
          </div>
          {form.cinematicMood === "อื่นๆ" && <div className="cp-field">
            <label htmlFor="custom-mood">อารมณ์ภาพยนตร์ (กำหนดเอง)</label>
            <input id="custom-mood" value={form.customMood} maxLength={120} onChange={(event) => {
              const customMood = event.target.value;
              setForm((current) => ({
                ...current,
                customMood,
                tone: buildMoodStoryRequirements("อื่นๆ", customMood),
              }));
            }} placeholder="ระบุอารมณ์ภาพยนตร์ที่ต้องการ" />
          </div>}
          <div className="cp-field">
            <label htmlFor="cp-story-type">รูปแบบเนื้อเรื่อง</label>
            <div className="cp-field-action">
              <textarea id="cp-story-type" value={form.storyType} onChange={(e) => update("storyType", e.target.value)} rows={3} />
              <button type="button" aria-label="สุ่มรูปแบบเนื้อเรื่องใหม่" title="สุ่มรูปแบบเนื้อเรื่องใหม่" onClick={() => update("storyType", pickCareerStoryFormat(form.cinematicMood, Math.random, [form.storyType]))}><RefreshCw /></button>
            </div>
            <small className="cp-hint">สุ่มจากคลังรูปแบบเนื้อเรื่องตามอารมณ์ที่เลือก และแก้ไขเองได้</small>
          </div>

          <div className="cp-field">
            <label>วิธีสร้าง Prompt วิดีโอ</label>
            <div className="cp-provider-seg cp-prompt-mode-seg">
              <button type="button" className={form.videoPromptMode === "local-template" ? "on" : ""} onClick={() => update("videoPromptMode", "local-template")}>ระบบ — ไม่ใช้ API</button>
              <button type="button" className={form.videoPromptMode === "api-assisted" ? "on" : ""} disabled={!promptApiReady} title={promptApiReady ? "" : "ยังไม่ได้ตั้งค่า API Key ในหน้า Setting API"} onClick={() => update("videoPromptMode", "api-assisted")}>API ช่วยคิด</button>
            </div>
            <small className="cp-hint">ค่าเริ่มต้น: ระบบสร้าง Prompt โดยไม่ใช้ API{form.videoPromptMode === "api-assisted" ? " — API จะช่วยวางบท รูปแบบเนื้อเรื่อง Storyboard และ Prompt วิดีโอให้ตรงกับอารมณ์ภาพยนตร์" : ""}</small>
            {!promptApiReady && <small className="cp-hint">ตั้งค่า OpenAI, OpenRouter หรือ Gemini API Key ที่หน้า Setting API ก่อน จึงจะเลือกโหมด API ช่วยคิดได้</small>}
          </div>

          <div className="cp-field">
            <label className="cp-label-info" htmlFor="video-model-trigger">Video Model <Info aria-hidden="true" size={13} /></label>
            {form.provider === "grok" ? (
              <div className="cp-model-picker">
                <div className="cp-model-trigger locked" id="video-model-trigger"><span className="cp-model-trigger-name"><Video size={14} /> Grok Imagine · 10s</span></div>
              </div>
            ) : (
              <div className="cp-model-picker" ref={modelMenuRef}>
                <button type="button" id="video-model-trigger" className="cp-model-trigger" aria-expanded={modelMenuOpen} onClick={() => setModelMenuOpen((open) => !open)}>
                  <span className="cp-model-trigger-name"><Video size={14} /> {videoModelLabel(form.videoModel)}</span>
                  <ChevronDown size={15} className={modelMenuOpen ? "open" : ""} />
                </button>
                {modelMenuOpen && <div className="cp-model-menu">
                  <button
                    type="button"
                    className={`cp-model-menu-item ${isOmniFlash(form.videoModel) ? "on" : ""}`}
                    onClick={() => { update("videoModel", isOmniFlash(form.videoModel) ? form.videoModel : "abra_r2v_10s"); setModelMenuOpen(false); }}
                  ><Video size={14} />Omni Flash</button>
                  <button
                    type="button"
                    className={`cp-model-menu-item ${form.videoModel === "veo_3_1_r2v_lite" ? "on" : ""}`}
                    onClick={() => { update("videoModel", "veo_3_1_r2v_lite"); setModelMenuOpen(false); }}
                  ><Video size={14} />Veo 3.1 · Lite</button>
                  <button
                    type="button"
                    className={`cp-model-menu-item ${form.videoModel === "veo_3_1_r2v_lite_low_priority" ? "on" : ""}`}
                    onClick={() => { update("videoModel", "veo_3_1_r2v_lite_low_priority"); setModelMenuOpen(false); }}
                    title="ฟรีสำหรับบัญชี SERVICE_TIER_ADVANCED แต่คิวประมวลผลช้ากว่า"
                  ><Video size={14} />Veo 3.1 · Lite <small>ฟรี</small></button>
                  {COMING_SOON_VIDEO_MODELS.map((label) => <button key={label} type="button" className="cp-model-menu-item disabled" disabled title="เร็วๆ นี้">
                    <Video size={14} />{label}<small>เร็วๆ นี้</small>
                  </button>)}
                </div>}

                <div className="cp-chip-row">
                  <span className="cp-chip-row-label">วินาทีต่อฉาก</span>
                  {isOmniFlash(form.videoModel)
                    ? OMNI_FLASH_VARIANTS.map((variant) => <button
                        key={variant.key}
                        type="button"
                        className={`cp-chip ${form.videoModel === variant.key ? "on" : ""}`}
                        onClick={() => update("videoModel", variant.key)}
                      >{variant.seconds}s</button>)
                    : <span className="cp-chip on locked">8s</span>}
                </div>

                <small className="cp-credit-note">
                  {(() => {
                    const variant = OMNI_FLASH_VARIANTS.find((entry) => entry.key === form.videoModel);
                    if (variant) {
                      return flowStatus.remainingCredits !== null
                        ? `ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · วิดีโอแต่ละฉากใช้ ${variant.credits} เครดิต (คงเหลือ ${flowStatus.remainingCredits})`
                        : `ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · วิดีโอแต่ละฉากใช้ ${variant.credits} เครดิต`;
                    }
                    if (form.videoModel === "veo_3_1_r2v_lite_low_priority") {
                      return "ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · วิดีโอฟรีสำหรับบัญชี SERVICE_TIER_ADVANCED แต่คิวประมวลผลช้ากว่าปกติ";
                    }
                    if (form.videoModel === "veo_3_1_r2v_lite") {
                      return "ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · วิดีโอคิดค่าใช้จ่ายตามบัญชี Flow (คิวประมวลผลปกติ ไม่ลดความสำคัญ)";
                    }
                    return flowStatus.remainingCredits !== null
                      ? `ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · เครดิตวิดีโอคงเหลือ ${flowStatus.remainingCredits} เครดิต`
                      : "ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL · กำลังตรวจสอบเครดิตวิดีโอ...";
                  })()}
                </small>
              </div>
            )}
          </div>

          <div className="cp-field">
            <label>ระบบหลักสำหรับสร้างวิดีโอ</label>
            <div className="cp-provider-seg">
              <button type="button" className={form.provider === "google-flow" ? "on" : ""} onClick={() => update("provider", "google-flow")}><GoogleGIcon />Google Flow</button>
              {GROK_ENABLED && <button type="button" className={form.provider === "grok" ? "on" : ""} onClick={() => update("provider", "grok")}><GrokLogo />Grok</button>}
            </div>
          </div>
          {GROK_ENABLED && form.provider === "grok" && <div className="cp-field cp-grok-image-provider">
            <label htmlFor="grok-image-provider">แหล่งสร้างภาพเริ่มต้น</label>
            <select id="grok-image-provider" value={form.grokImageProvider} onChange={(event) => update("grokImageProvider", event.target.value as GrokImageProvider)}>
              <option value="google-flow">Google Flow — ฟรี</option>
              <option value="grok">Grok</option>
            </select>
            <small className="cp-hint">Google Flow สร้างภาพฟรีด้วยโมเดล NARWHAL</small>
          </div>}
        </section>
      </div>

      <div className="cp-col">
        <section className="panel cp-card cp-scenes">
          <h2>โครงเรื่อง / ฉาก (Storyboard &amp; Prompt รายฉาก)</h2>

          <div className="cp-field">
            <label htmlFor="scene-count">จำนวนฉาก</label>
            <div className="cp-stepper">
              <button type="button" aria-label="ลดจำนวนฉาก" disabled={effectiveSceneCount <= 1} onClick={() => changeSceneCount(effectiveSceneCount - 1)}><Minus /></button>
              <strong id="scene-count">{effectiveSceneCount}</strong>
              <button type="button" aria-label="เพิ่มจำนวนฉาก" disabled={effectiveSceneCount >= 10} onClick={() => changeSceneCount(effectiveSceneCount + 1)}><Plus /></button>
              <button type="button" className="outline-btn compact" disabled={savingDefault} onClick={() => void setDefaultSceneCount()}>{savingDefault ? "กำลังบันทึก…" : "ตั้งเป็นค่าเริ่มต้น"}</button>
            </div>
            <small className="cp-hint">{preferenceMessage || `รวม ${totalSeconds} วินาทีด้วย ${form.provider === "grok" ? "Grok Imagine 10s" : videoModelLabel(form.videoModel)}`}</small>
          </div>

          <div className="cp-field-row">
            <div className="cp-field">
              <label>ความยาวต่อฉาก (ประมาณ)</label>
              <div className="cp-readout">{sceneDurationSec} วินาที</div>
            </div>
            <div className="cp-field">
              <label>ความยาวรวมโดยประมาณ</label>
              <div className="cp-readout">~{Math.floor(totalSeconds / 60)}:{String(totalSeconds % 60).padStart(2, "0")} นาที</div>
            </div>
          </div>

          <div className="cp-field">
            <label htmlFor="cp-summary">สรุปเรื่อง (สำหรับอ้างอิง)</label>
            <textarea id="cp-summary" value={form.summary} maxLength={300} onChange={(e) => update("summary", e.target.value)} placeholder="สรุปเรื่องสั้นๆ สำหรับอ้างอิงภายใน" />
            <small className="cp-hint">{form.summary.length} / 300</small>
          </div>

          <div className="cp-scene-list">
            {form.sceneInputs.map((scene, index) => <div
              key={index}
              className={`cp-scene-card ${draggedScene === index ? "dragging" : ""} ${dragOverScene === index ? "drag-over" : ""}`}
              draggable
              onDragStart={(event) => { setDraggedScene(index); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(index)); }}
              onDragOver={(event) => { event.preventDefault(); setDragOverScene(index); event.dataTransfer.dropEffect = "move"; }}
              onDrop={(event) => {
                event.preventDefault();
                const source = event.dataTransfer.getData("text/plain");
                const from = source !== "" ? Number(source) : draggedScene;
                if (from !== null && !Number.isNaN(from)) reorderScene(from, index);
                setDraggedScene(null); setDragOverScene(null);
              }}
              onDragEnd={() => { setDraggedScene(null); setDragOverScene(null); }}
            >
              <button type="button" className="cp-scene-drag" aria-label={`ลากเพื่อย้ายฉาก ${index + 1}`}><GripVertical /></button>
              <div className="cp-scene-body">
                <div className="cp-scene-head">
                  <div className="cp-scene-head-label"><strong>ฉาก {index + 1}</strong><small>{sceneLabel(index, form.sceneInputs.length)}</small></div>
                  <div className="cp-scene-actions">
                    <button
                      type="button"
                      aria-label={`ดู Prompt จริงของฉาก ${index + 1}`}
                      title={form.provider === "grok" ? "Grok ใช้ Prompt คนละชุด ยังไม่รองรับตัวอย่างนี้" : "ดู Prompt จริงที่จะส่งไป Generate"}
                      disabled={form.provider === "grok"}
                      onClick={() => setPromptPreviewIndex(index)}
                    ><Eye /></button>
                    <button type="button" aria-label={`สุ่มบทพูดฉาก ${index + 1}`} title="สุ่มบทพูดใหม่" onClick={() => randomizeSceneDialogue(index)}><RefreshCw /></button>
                    <button type="button" aria-label={`ทำสำเนาฉาก ${index + 1}`} disabled={form.sceneInputs.length >= 10} onClick={() => duplicateScene(index)}><Copy /></button>
                    <button type="button" className="delete" aria-label={`ลบฉาก ${index + 1}`} disabled={form.sceneInputs.length <= 1} onClick={() => removeScene(index)}><Trash2 /></button>
                  </div>
                </div>
                <textarea value={scene} maxLength={500} onChange={(event) => update("sceneInputs", form.sceneInputs.map((value, sceneIndex) => sceneIndex === index ? event.target.value : value))} placeholder="บทพูดภาษาไทยสำหรับฉากนี้" />
                <div className="cp-scene-foot"><strong>บทพูด · แก้ไขได้</strong><span>{scene.length} / 500</span></div>
              </div>
            </div>)}
            <button type="button" className="cp-add-scene" disabled={form.sceneInputs.length >= 10} onClick={() => changeSceneCount(form.sceneInputs.length + 1)}><Plus /><span>เพิ่มฉาก</span></button>
          </div>
        </section>
      </div>
    </div>

    <footer className="cp-footer">
      <button type="button" className="danger" disabled={!projectId || busy} onClick={() => setDeleteOpen(true)}><Trash2 /> Delete Project</button>
      <div className="cp-footer-actions">
        <button type="button" className="outline-btn footer-btn" disabled={busy} onClick={() => void perform(false)}><Save /> Save Draft</button>
        <button type="button" className="primary footer-btn" disabled={busy || !valid} onClick={() => void perform(true)}><Send /> Queue Project / Start</button>
      </div>
    </footer>

    <ConfirmDeleteModal
      open={deleteOpen}
      title="ลบ Project"
      itemName={form.title || "โปรเจกต์นี้"}
      description="การลบนี้ถาวรและไม่สามารถกู้คืนได้ ข้อมูลโปรเจกต์ทั้งหมดจะถูกลบออกจากระบบ"
      pending={deleteBusy}
      error={deleteError}
      onCancel={() => { if (!deleteBusy) { setDeleteOpen(false); setDeleteError(""); } }}
      onConfirm={() => void confirmDeleteProject()}
    />
    <ConfirmModal
      open={pendingConfirm !== null}
      title={pendingConfirm?.title || ""}
      message={pendingConfirm?.message || ""}
      confirmLabel={pendingConfirm?.confirmLabel}
      tone={pendingConfirm?.tone}
      onCancel={() => setPendingConfirm(null)}
      onConfirm={() => {
        const confirmed = pendingConfirm;
        setPendingConfirm(null);
        confirmed?.onConfirm();
      }}
    />
    <ModalFrame
      open={promptPreviewIndex !== null}
      title={`Prompt จริง — ฉาก ${(promptPreviewIndex ?? 0) + 1}`}
      onClose={() => setPromptPreviewIndex(null)}
      className="cp-scene-prompt-modal"
    >
      {promptPreviewIndex !== null && scenePromptPreviews[promptPreviewIndex] && <div className="cp-scene-prompt-body">
        <div className="cp-scene-prompt-block">
          <strong>Prompt สร้าง Storyboard</strong>
          <p>{scenePromptPreviews[promptPreviewIndex].imagePrompt}</p>
        </div>
        <div className="cp-scene-prompt-block">
          <strong>Prompt สร้างวิดีโอ</strong>
          <p>{scenePromptPreviews[promptPreviewIndex].videoPrompt}</p>
        </div>
        {form.videoPromptMode === "api-assisted" && <small className="cp-hint">โหมด API ช่วยคิด: ก่อนเจนจริง ระบบจะวางรูปแบบเรื่อง บทแต่ละฉาก Storyboard และ Prompt วิดีโอใหม่ให้ตรงกับอารมณ์ภาพยนตร์ ข้อความนี้คือฐานเริ่มต้นจากระบบ</small>}
      </div>}
    </ModalFrame>
  </div></AppShell>;
}
