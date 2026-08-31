"use client";

import { ChangeEvent, FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2, ImagePlus, LoaderCircle, MoreVertical, Pencil, Search, Shuffle, Trash2, Upload, UserPlus, UsersRound, X,
} from "lucide-react";
import {
  CharacterGenerationError,
  characterGenerationStageLabel,
  generateCharacterImage,
} from "@/lib/client/character-generation";
import { loadPageSettings, overwritePageSettings } from "@/lib/client/page-settings";
import { localBridgeFetch } from "@/lib/client/local-bridge";
import { defaultCharacterAppearancePrompt, randomCharacterAppearancePrompt } from "@/lib/data/character-prompt-randomizer.mjs";
import { GROK_ENABLED } from "@/lib/client/feature-flags";
import { AppShell, CharacterPortrait, ProviderBadge } from "../ui";
import { ConfirmDeleteModal } from "../shared-modals";

type Provider = "google-flow" | "grok";
type Gender = "male" | "female";
type Character = {
  id: string;
  name: string;
  career: string;
  gender: Gender;
  voice: string;
  provider: Provider;
  prompt: string;
  description: string;
  generateWithAi: boolean;
  referenceAssetUrl?: string | null;
  mediaId?: string | null;
  updatedAt: string;
};
type CharacterForm = Omit<Character, "id" | "updatedAt">;

const emptyForm: CharacterForm = {
  name: "",
  career: "",
  gender: "male",
  voice: "เสียงชาย 01",
  provider: "google-flow",
  prompt: defaultCharacterAppearancePrompt({ name: "", gender: "male", career: "" }),
  description: "",
  referenceAssetUrl: null,
  mediaId: null,
  generateWithAi: true,
};

function durableCharacterForm(value: unknown): CharacterForm {
  const saved = value && typeof value === "object" && !Array.isArray(value)
    ? value as Partial<CharacterForm>
    : {};
  const gender = saved.gender === "female" ? "female" : "male";
  const name = typeof saved.name === "string" ? saved.name : emptyForm.name;
  const career = typeof saved.career === "string" ? saved.career : emptyForm.career;
  const savedPrompt = typeof saved.prompt === "string" ? saved.prompt : "";
  const prompt = !savedPrompt.trim() || /Default locale and nationality:|adult Thai person with an authentic contemporary/i.test(savedPrompt)
    ? defaultCharacterAppearancePrompt({ name, gender, career })
    : savedPrompt;
  return {
    ...emptyForm,
    name,
    career,
    gender,
    voice: typeof saved.voice === "string" ? saved.voice : emptyForm.voice,
    provider: saved.provider === "grok" ? "grok" : "google-flow",
    prompt,
    description: typeof saved.description === "string" ? saved.description : emptyForm.description,
    generateWithAi: typeof saved.generateWithAi === "boolean" ? saved.generateWithAi : emptyForm.generateWithAi,
    // Uploaded/generated media belongs to the Character record, not page preferences.
    referenceAssetUrl: null,
    mediaId: null,
  };
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  const payload = await response.json() as { ok: boolean; data?: T; error?: { message?: string } };
  if (!response.ok || !payload.ok || !payload.data) {
    throw new Error(payload.error?.message || "ดำเนินการกับ Character ไม่สำเร็จ");
  }
  return payload.data;
}

async function overwriteCharacterLog(character: Character) {
  const response = await localBridgeFetch(`/api/character-log?id=${encodeURIComponent(character.id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ character }),
  });
  const payload = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || payload.ok !== true) throw new Error(payload.error || "Character log save failed");
}

async function removeCharacterLog(characterId: string) {
  const response = await localBridgeFetch(`/api/character-log?id=${encodeURIComponent(characterId)}`, { method: "DELETE" });
  const payload = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || payload.ok !== true) throw new Error(payload.error || "Character log delete failed");
}

function voicesFor(gender: Gender) {
  return gender === "female"
    ? ["เสียงหญิง 01", "เสียงหญิง 02", "เสียงหญิง 03"]
    : ["เสียงชาย 01", "เสียงชาย 02", "เสียงชาย 03"];
}

function resizeImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    if (!file.type.startsWith("image/")) return reject(new Error("รองรับเฉพาะไฟล์รูปภาพ"));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("อ่านไฟล์รูปภาพไม่สำเร็จ"));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error("เปิดไฟล์รูปภาพไม่สำเร็จ"));
      image.onload = () => {
        const max = 640;
        const scale = Math.min(1, max / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext("2d");
        if (!context) return reject(new Error("เตรียมรูปภาพไม่สำเร็จ"));
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export default function CharactersClient() {
  const [characters, setCharacters] = useState<Character[]>([]);
  const [form, setForm] = useState<CharacterForm>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [genderFilter, setGenderFilter] = useState<"all" | Gender>("all");
  const [providerFilter, setProviderFilter] = useState<"all" | Provider>("all");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [deleteCandidate, setDeleteCandidate] = useState<Character | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState("");
  const [generationReference, setGenerationReference] = useState<string | null>(null);
  const [generationState, setGenerationState] = useState<"idle" | "generating" | "success" | "error">("idle");
  const [generationError, setGenerationError] = useState("");
  const [generationRetryable, setGenerationRetryable] = useState(true);
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const generationControllerRef = useRef<AbortController | null>(null);
  const generationRequestIdRef = useRef(0);
  const newCharacterDraftRef = useRef<CharacterForm>(emptyForm);
  const formRef = useRef<HTMLElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  async function load() {
    try {
      const data = await api<{ characters: Character[] }>("/api/characters");
      setCharacters(data.characters);
      void Promise.allSettled(data.characters.map(overwriteCharacterLog));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "โหลด Characters ไม่สำเร็จ");
    }
  }

  useEffect(() => {
    // Initial API synchronization runs once when the client page mounts.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    let cancelled = false;
    void loadPageSettings("characters").then((stored) => {
      if (cancelled) return;
      const restoredForm = durableCharacterForm(stored.form);
      newCharacterDraftRef.current = restoredForm;
      setForm(restoredForm);
      if (typeof stored.search === "string") setSearch(stored.search);
      if (stored.genderFilter === "male" || stored.genderFilter === "female" || stored.genderFilter === "all") {
        setGenderFilter(stored.genderFilter);
      }
      if (stored.providerFilter === "google-flow" || stored.providerFilter === "grok" || stored.providerFilter === "all") {
        setProviderFilter(stored.providerFilter);
      }
      setSettingsHydrated(true);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!settingsHydrated) return;
    if (!editingId) newCharacterDraftRef.current = durableCharacterForm(form);
    overwritePageSettings("characters", {
      search,
      genderFilter,
      providerFilter,
      form: durableCharacterForm(newCharacterDraftRef.current),
    });
  }, [editingId, form, genderFilter, providerFilter, search, settingsHydrated]);

  useEffect(() => () => {
    generationRequestIdRef.current += 1;
    generationControllerRef.current?.abort();
  }, []);

  const visible = useMemo(() => characters.filter((character) => {
    const term = search.trim().toLowerCase();
    return (!term || `${character.name} ${character.career}`.toLowerCase().includes(term))
      && (genderFilter === "all" || character.gender === genderFilter)
      && (providerFilter === "all" || character.provider === providerFilter);
  }), [characters, genderFilter, providerFilter, search]);

  const maleCount = characters.filter((character) => character.gender === "male").length;
  const femaleCount = characters.length - maleCount;
  const update = <K extends keyof CharacterForm>(key: K, value: CharacterForm[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const generateInvalid = !form.prompt.trim() || form.provider !== "google-flow";

  function updateNewCharacterIdentity(changes: Partial<Pick<CharacterForm, "name" | "gender" | "career" | "voice">>) {
    setForm((current) => {
      const next = { ...current, ...changes };
      if (editingId) return next;
      const currentDefault = defaultCharacterAppearancePrompt({ name: current.name, gender: current.gender, career: current.career });
      const promptIsUnmodifiedDefault = !current.prompt.trim() || current.prompt === currentDefault;
      return {
        ...next,
        prompt: promptIsUnmodifiedDefault
          ? defaultCharacterAppearancePrompt({ name: next.name, gender: next.gender, career: next.career })
          : current.prompt,
      };
    });
  }

  function openNewCharacter() {
    generationRequestIdRef.current += 1;
    generationControllerRef.current?.abort();
    setEditingId(null);
    setForm(emptyForm);
    setGenerationReference(null);
    setGenerationState("idle");
    setGenerationError("");
    setGenerationRetryable(true);
    setError("");
    setFormOpen(true);
    window.setTimeout(() => {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      nameInputRef.current?.focus();
    }, 50);
  }

  function closeForm() {
    generationRequestIdRef.current += 1;
    generationControllerRef.current?.abort();
    setEditingId(null);
    setForm(emptyForm);
    setGenerationReference(null);
    setGenerationState("idle");
    setGenerationError("");
    setGenerationRetryable(true);
    setFormOpen(false);
    setError("");
  }

  function edit(character: Character) {
    generationRequestIdRef.current += 1;
    generationControllerRef.current?.abort();
    setEditingId(character.id);
    setForm({
      name: character.name,
      career: character.career,
      gender: character.gender,
      voice: character.voice,
      provider: character.provider,
      prompt: character.prompt,
      description: character.description,
      referenceAssetUrl: character.referenceAssetUrl,
      mediaId: character.mediaId,
      generateWithAi: character.generateWithAi,
    });
    setGenerationReference(null);
    setGenerationState("idle");
    setGenerationError("");
    setGenerationRetryable(true);
    setFormOpen(true);
    window.setTimeout(() => {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      nameInputRef.current?.focus();
    }, 50);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form.name.trim() || !form.career.trim()) {
      setError("กรุณากรอกชื่อตัวละครและอาชีพ");
      return;
    }
    setBusy("save"); setError(""); setMessage("");
    try {
      const data = await api<{ character: Character }>(editingId ? `/api/characters/${editingId}` : "/api/characters", {
        method: editingId ? "PATCH" : "POST",
        body: JSON.stringify(form),
      });
      let logSaved = true;
      try { await overwriteCharacterLog(data.character); } catch { logSaved = false; }
      setMessage(logSaved
        ? editingId ? "บันทึกการแก้ไขและ Character log แล้ว" : "เพิ่มตัวละครและ Character log แล้ว"
        : "บันทึก Character แล้ว และจะซิงก์ไฟล์ .js เมื่อ Bridge เชื่อมต่อ");
      closeForm();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "บันทึก Character ไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  }

  function remove(character: Character) {
    setDeleteError("");
    setDeleteCandidate(character);
  }

  async function confirmRemove() {
    if (!deleteCandidate || busy) return;
    const character = deleteCandidate;
    setBusy(`delete-${character.id}`); setDeleteError("");
    try {
      await api(`/api/characters/${character.id}`, { method: "DELETE" });
      try { await removeCharacterLog(character.id); } catch {}
      if (editingId === character.id) closeForm();
      setMessage(`Delete ${character.name} แล้ว`);
      setDeleteCandidate(null);
      await load();
    } catch (reason) {
      setDeleteError(reason instanceof Error ? reason.message : "Delete Character ไม่สำเร็จ");
    } finally {
      setBusy("");
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const allSelected = visible.length > 0 && selectedIds.size === visible.length;
  const someSelected = selectedIds.size > 0 && !allSelected;
  function toggleSelectAll() {
    setSelectedIds(allSelected ? new Set() : new Set(visible.map((character) => character.id)));
  }

  async function confirmBulkDelete() {
    if (bulkDeleting || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    setBulkDeleting(true); setBulkDeleteError("");
    try {
      for (const id of ids) {
        await api(`/api/characters/${id}`, { method: "DELETE" });
        try { await removeCharacterLog(id); } catch {}
        if (editingId === id) closeForm();
      }
      setMessage(`Delete ${ids.length} รายการแล้ว`);
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
      await load();
    } catch (reason) {
      setBulkDeleteError(reason instanceof Error ? reason.message : "Delete Character ไม่สำเร็จ");
    } finally {
      setBulkDeleting(false);
    }
  }

  async function pickImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    generationRequestIdRef.current += 1;
    generationControllerRef.current?.abort();
    setGenerationState("idle");
    setGenerationError("");
    setGenerationRetryable(true);
    setBusy("image"); setError("");
    try {
      const referenceAssetUrl = await resizeImage(file);
      setForm((current) => ({ ...current, referenceAssetUrl, mediaId: null }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "เตรียมรูปภาพไม่สำเร็จ");
    } finally {
      setBusy("");
      event.target.value = "";
    }
  }

  async function pickGenerationReference(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy("ai-ref"); setError("");
    try {
      setGenerationReference(await resizeImage(file));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "เตรียมรูป Ref ไม่สำเร็จ");
    } finally {
      setBusy("");
      event.target.value = "";
    }
  }

  async function generateCharacter() {
    const prompt = form.prompt.trim();
    if (!prompt || generationState === "generating") return;

    const requestId = generationRequestIdRef.current + 1;
    generationRequestIdRef.current = requestId;
    generationControllerRef.current?.abort();
    const controller = new AbortController();
    generationControllerRef.current = controller;
    setGenerationState("generating");
    setGenerationError("");
    setGenerationRetryable(true);
    setError("");
    setMessage("");

    try {
      const result = await generateCharacterImage({
        prompt,
        provider: "google-flow",
        aspectRatio: "3:4",
        ...(generationReference
          ? { referenceImageDataUrl: generationReference }
          : {}),
      }, { signal: controller.signal });
      if (requestId !== generationRequestIdRef.current) return;
      setForm((current) => ({
        ...current,
        referenceAssetUrl: result.outputUrl,
        mediaId: result.mediaId ?? null,
      }));
      setGenerationState("success");
    } catch (reason) {
      if (controller.signal.aborted || requestId !== generationRequestIdRef.current) return;
      setGenerationState("error");
      setGenerationRetryable(reason instanceof CharacterGenerationError
        ? reason.code === "FLOW_LOGIN_REQUIRED" || reason.retryable
        : true);
      const safeStage = reason instanceof CharacterGenerationError
        ? characterGenerationStageLabel(reason.stage)
        : undefined;
      setGenerationError(reason instanceof CharacterGenerationError && reason.code === "FLOW_ACCOUNT_UNAVAILABLE"
        ? "Flow ยังไม่ได้เชื่อมต่อ"
        : reason instanceof CharacterGenerationError && reason.code === "FLOW_LOGIN_REQUIRED"
          ? "กรุณาเข้าสู่ระบบ Google Flow"
        : reason instanceof CharacterGenerationError && safeStage
          ? `${reason.message} (ขั้นตอน: ${safeStage})`
        : reason instanceof Error
          ? reason.message
          : "สร้างภาพตัวละครไม่สำเร็จ กรุณาลองใหม่");
    } finally {
      if (requestId === generationRequestIdRef.current) {
        generationControllerRef.current = null;
      }
    }
  }

  return <AppShell active="characters"><div className="page characters-real-page">
    <header className="page-head characters-head cc-header-stats">
      <div><h1>Characters</h1><p>ตัวละครที่บันทึกไว้จะเรียกใช้ซ้ำใน Create Project ได้</p></div>
      <div className="cc-header-right">
        {visible.length > 0 && <label className="cc-select-all">
          <input
            type="checkbox"
            checked={allSelected}
            ref={(node) => { if (node) node.indeterminate = someSelected; }}
            onChange={toggleSelectAll}
            aria-label="เลือกทั้งหมด"
          />
          <span>เลือกทั้งหมด</span>
        </label>}
        {selectedIds.size > 0 && <div className="cc-selection-bar">
          <span>{selectedIds.size} รายการที่เลือก</span>
          <button type="button" className="outline-btn compact" onClick={() => setSelectedIds(new Set())}>ยกเลิก</button>
          <button type="button" className="danger filled compact" onClick={() => setBulkDeleteOpen(true)}><Trash2 />ลบที่เลือก</button>
        </div>}
        <div className="cc-stat"><strong>{characters.length}</strong><small>ทั้งหมด</small></div>
        <div className="cc-stat cc-stat-male"><strong>{maleCount}</strong><small>ชาย</small></div>
        <div className="cc-stat cc-stat-female"><strong>{femaleCount}</strong><small>หญิง</small></div>
        <button type="button" className="primary big" onClick={openNewCharacter}><UserPlus />เพิ่มตัวละคร</button>
      </div>
    </header>

    {error && <div className="api-notice error"><strong>ดำเนินการไม่สำเร็จ</strong><span>{error}</span><button onClick={() => setError("")}>ปิด</button></div>}
    {message && <div className="api-notice"><strong>สำเร็จ</strong><span>{message}</span><button onClick={() => setMessage("")}>ปิด</button></div>}

    <div className="characters-real-layout cfd-layout">
      <div className="characters-real-content">
        <section className="characters-toolbar panel">
          <label className="characters-search"><Search /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="ค้นหาชื่อตัวละครหรืออาชีพ..." /></label>
          <select value={genderFilter} onChange={(event) => setGenderFilter(event.target.value as "all" | Gender)}>
            <option value="all">ทุกเพศ</option><option value="male">ชาย</option><option value="female">หญิง</option>
          </select>
          <select value={providerFilter} onChange={(event) => setProviderFilter(event.target.value as "all" | Provider)}>
            <option value="all">ทุกระบบ</option><option value="google-flow">Google Flow</option>{GROK_ENABLED && <option value="grok">Grok</option>}
          </select>
          <button className="outline-btn" onClick={() => { setSearch(""); setGenderFilter("all"); setProviderFilter("all"); }}><X />ล้างตัวกรอง</button>
        </section>

        {visible.length === 0 ? <section className="characters-empty panel">
          <UsersRound /><h2>{characters.length ? "ไม่พบตัวละครที่ค้นหา" : "ยังไม่มีตัวละครที่บันทึกไว้"}</h2>
          <p>{characters.length ? "ลองเปลี่ยนคำค้นหาหรือตัวกรอง" : "เพิ่มตัวละครแรกเพื่อเรียกใช้ซ้ำในโปรเจกต์ถัดไป"}</p>
          {!characters.length && <button type="button" className="primary" onClick={openNewCharacter}><UserPlus />เพิ่มตัวละคร</button>}
        </section> : <section className="character-grid real-character-grid cc-poster-grid">{visible.map((character, index) =>
          <article className={`character-card panel real-character-card cc-poster ${selectedIds.has(character.id) ? "cc-selected" : ""}`} key={character.id}>
            <div className="cc-poster-media">
              {character.referenceAssetUrl
                // User-selected local reference images intentionally bypass image optimization.
                // eslint-disable-next-line @next/next/no-img-element
                ? <img className="real-character-image" src={character.referenceAssetUrl} alt={character.name} />
                : <CharacterPortrait id={(index % 6) + 1} />}
            </div>
            <label className="cc-select" onClick={(event) => event.stopPropagation()}>
              <input type="checkbox" checked={selectedIds.has(character.id)} onChange={() => toggleSelect(character.id)} aria-label={`เลือก ${character.name}`} />
            </label>
            <button type="button" className="cc-menu-btn" aria-label={`ตัวเลือกเพิ่มเติมสำหรับ ${character.name}`} onClick={() => setMenuOpenId(menuOpenId === character.id ? null : character.id)}><MoreVertical /></button>
            {menuOpenId === character.id && <>
              <div className="cc-menu-scrim" onClick={() => setMenuOpenId(null)} />
              <div className="cc-menu">
                <button type="button" onClick={() => { setMenuOpenId(null); edit(character); }}><Pencil />แก้ไข</button>
                <button type="button" className="danger" disabled={busy === `delete-${character.id}`} onClick={() => { setMenuOpenId(null); remove(character); }}><Trash2 />Delete</button>
              </div>
            </>}
            <div className="cc-poster-overlay">
              <h3>{character.name}</h3><p>{character.career}</p>
              <div className="cc-poster-tags">
                <span className={`cc-chip ${character.gender === "female" ? "pink" : "blue"}`}>{character.gender === "female" ? "หญิง" : "ชาย"}</span>
                {character.generateWithAi
                  ? <span className="cc-chip">{character.provider === "grok" ? "Grok" : "Google Flow"}</span>
                  : <span className="cc-chip">รูปจากภายนอก</span>}
              </div>
              <button type="button" className="cc-primary-btn" onClick={() => { window.location.href = `/create-project?characterId=${character.id}`; }}>ใช้ในโปรเจกต์</button>
            </div>
          </article>)}</section>}
        <div className="characters-count">แสดง {visible.length} จาก {characters.length} รายการ</div>
      </div>

      {formOpen && <div className="cfd-scrim" onClick={closeForm} />}
      <aside className={`character-form panel real-character-form cfd-drawer ${formOpen ? "form-open cfd-open" : "form-closed"}`} ref={formRef}>
        {formOpen && <>
        <div className="real-form-title cfd-head"><div><h2>{editingId ? "แก้ไขตัวละคร" : "เพิ่มตัวละคร"}</h2><p>{editingId ? "แก้ข้อมูลแล้วกดบันทึก" : "ข้อมูลจะถูกบันทึกไว้ใช้ครั้งถัดไป"}</p></div><button aria-label="ปิดฟอร์ม" onClick={closeForm}><X /></button></div>
        <form onSubmit={(event) => void save(event)} className="cfd-form">
        <div className="cfd-body">
          <div className="cfd-2col">
            <div className="cfd-col">
              <div className="cfd-row2">
                <div className="cfd-field"><label>ชื่อตัวละคร</label><input ref={nameInputRef} value={form.name} onChange={(event) => updateNewCharacterIdentity({ name: event.target.value })} placeholder="เช่น พี่ภพ" /></div>
                <div className="cfd-field"><label>อาชีพ</label><input value={form.career} onChange={(event) => updateNewCharacterIdentity({ career: event.target.value })} placeholder="เช่น นักดับเพลิง" /></div>
              </div>
              <div className="cfd-row2">
                <div className="cfd-field"><label>เพศ</label><div className="segmented">
                  <button type="button" className={form.gender === "male" ? "selected" : ""} onClick={() => updateNewCharacterIdentity({ gender: "male", voice: "เสียงชาย 01" })}>ชาย</button>
                  <button type="button" className={form.gender === "female" ? "selected" : ""} onClick={() => updateNewCharacterIdentity({ gender: "female", voice: "เสียงหญิง 01" })}>หญิง</button>
                </div></div>
                <div className="cfd-field"><label>เสียง <small>(กรองตามเพศ)</small></label><select value={form.voice} onChange={(event) => update("voice", event.target.value)}>
                  {voicesFor(form.gender).map((voice) => <option key={voice}>{voice}</option>)}
                </select></div>
              </div>
              <div className="ai-character-toggle">
                <div><strong>สร้างตัวละครด้วย AI</strong><small>{form.generateWithAi ? "เลือก Provider ที่จะใช้สร้างรูปตัวละคร" : "บันทึกข้อมูลตัวละครโดยไม่สร้างรูปด้วย AI"}</small></div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.generateWithAi}
                  aria-label="สร้างตัวละครด้วย AI"
                  className={form.generateWithAi ? "on" : ""}
                  onClick={() => {
                    if (form.generateWithAi) {
                      generationRequestIdRef.current += 1;
                      generationControllerRef.current?.abort();
                      setGenerationState("idle");
                      setGenerationError("");
                      setGenerationRetryable(true);
                    }
                    update("generateWithAi", !form.generateWithAi);
                  }}
                ><i /></button>
              </div>
              {form.generateWithAi ? <div className="provider-choice provider-buttons ai-provider-choice" role="radiogroup" aria-label="เลือก Provider สำหรับสร้างตัวละคร">
                <button type="button" role="radio" aria-checked={form.provider === "google-flow"} className={form.provider === "google-flow" ? "active-provider" : ""} onClick={() => update("provider", "google-flow")}><ProviderBadge provider="Google Flow" large /></button>
                {GROK_ENABLED && <button type="button" role="radio" aria-checked={form.provider === "grok"} className={form.provider === "grok" ? "active-provider" : ""} onClick={() => update("provider", "grok")}><ProviderBadge provider="Grok" large /></button>}
              </div> : <div className="external-image-note"><ImagePlus /><span><strong>ปิดการสร้างรูปด้วย AI</strong><small>แนบรูปอ้างอิงด้านล่างได้ถ้าต้องการ ระบบจะไม่สร้าง Character image ด้วย Flow หรือ Grok</small></span></div>}
              {form.generateWithAi && <><label>แนบรูป Ref ให้ AI <small>(ไม่บังคับ · ภาพผลลัพธ์ 3:4)</small></label>
                <label className={`ai-reference-upload ${generationReference ? "has-image" : ""}`}>
                  {generationReference
                    // Temporary AI reference preview intentionally bypasses image optimization.
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={generationReference} alt="รูป Ref สำหรับ AI" />
                    : <><Upload /><span><strong>แนบรูป Ref</strong><small>ช่วยกำหนดใบหน้า เสื้อผ้า หรือสไตล์</small></span></>}
                  <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => void pickGenerationReference(event)} />
                  {generationReference && <b>เปลี่ยน Ref</b>}
                </label>
                {generationReference && <button type="button" className="remove-image" onClick={() => setGenerationReference(null)}><X />นำ Ref ออก</button>}
              </>}
              <div className="character-prompt-heading">
                <label htmlFor="character-appearance-prompt">Prompt / คำอธิบายตัวละคร</label>
                <button
                  type="button"
                  className="randomize-character-prompt"
                  onClick={() => update("prompt", randomCharacterAppearancePrompt({
                    name: form.name,
                    gender: form.gender,
                    career: form.career,
                  }))}
                >
                  <Shuffle />สุ่มลักษณะตัวละคร
                </button>
              </div>
              <p id="character-prompt-helper" className="character-prompt-helper">Prompt จะเปลี่ยนตามชื่อ อาชีพ และเพศแบบ Real-time จนกว่าจะแก้ข้อความเอง · ปุ่มสุ่มจะแทนที่ Prompt ปัจจุบัน · ไม่สร้างภาพหรือ Job</p>
              <textarea id="character-appearance-prompt" aria-describedby="character-prompt-helper" value={form.prompt} onChange={(event) => update("prompt", event.target.value)} placeholder="ผู้ใหญ่ชาวไทยร่วมสมัย รูปลักษณ์ บุคลิก และเสื้อผ้าที่เหมาะกับอาชีพ..." />
            </div>
            <div className="cfd-col">
              {form.generateWithAi && <>
                <button
                  type="button"
                  className="generate-character-button"
                  disabled={generationState === "generating" || generateInvalid}
                  aria-describedby="generate-character-status"
                  onClick={() => void generateCharacter()}
                >
                  {generationState === "generating"
                    ? <><LoaderCircle className="spin" />กำลังสร้างตัวละคร...</>
                    : <><ImagePlus />{generationState === "error" && generationRetryable ? "ลอง Generate ใหม่" : "Generate Character"}</>}
                </button>
                <div
                  id="generate-character-status"
                  className={`generate-character-status ${generationState}`}
                  role={generationState === "error" ? "alert" : "status"}
                  aria-live="polite"
                >
                  {generationState === "idle" && <span>{form.provider === "grok"
                    ? "Grok ยังไม่รองรับ Generate Character ในขั้นตอนนี้ กรุณาเลือก Google Flow"
                    : "กด Generate แล้วรอรับภาพ 3:4 ในหน้านี้ ไม่ส่งเข้า Dashboard"}</span>}
                  {generationState === "generating" && <><LoaderCircle className="spin" /><span>กำลังส่ง Prompt{generationReference ? " พร้อมรูป Ref" : ""} และรอผลลัพธ์จาก {form.provider === "google-flow" ? "Google Flow" : "Grok"}</span></>}
                  {generationState === "success" && <><CheckCircle2 /><span>สร้างภาพสำเร็จ ตรวจสอบ Result ด้านล่าง แล้วกดบันทึกด้วยตนเองเมื่อต้องการ</span></>}
                  {generationState === "error" && <><X /><span>{generationError}</span></>}
                </div>
              </>}
              <label>รูปตัวละคร / ผลลัพธ์ <small>{form.generateWithAi ? "(พื้นที่ Preview 3:4)" : "(แนบได้ตามต้องการ)"}</small></label>
              <label className={`real-upload ${form.referenceAssetUrl ? "has-image" : ""}`}>
                {form.referenceAssetUrl
                  // Local reference preview intentionally bypasses image optimization.
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={form.referenceAssetUrl} alt="ตัวอย่างรูปอ้างอิง" />
                  : <><ImagePlus /><strong>เลือกไฟล์รูปภาพ</strong><small>ระบบจะย่อรูปก่อนบันทึก</small></>}
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => void pickImage(event)} />
                {form.referenceAssetUrl && <span><Upload />เปลี่ยนรูป</span>}
              </label>
              {form.referenceAssetUrl && <button type="button" className="remove-image" onClick={() => setForm((current) => ({ ...current, referenceAssetUrl: null, mediaId: null }))}><X />นำรูปออก</button>}
            </div>
          </div>
        </div>
        <div className="cfd-foot form-buttons">
          <button type="button" className="outline-btn" onClick={closeForm}>ยกเลิก</button>
          <button className="primary" disabled={Boolean(busy) || !form.name.trim() || !form.career.trim()}>{busy === "save" ? "กำลังบันทึก..." : editingId ? "บันทึกการแก้ไข" : "บันทึกตัวละคร"}</button>
        </div>
        </form>
        </>}
      </aside>
    </div>
    <ConfirmDeleteModal
      open={Boolean(deleteCandidate)}
      title="ลบตัวละคร"
      itemName={deleteCandidate?.name || "Character"}
      description={`อาชีพ ${deleteCandidate?.career || "—"} · การลบจะไม่เปลี่ยน Project หรือผลลัพธ์ที่สร้างเสร็จแล้ว`}
      pending={Boolean(deleteCandidate && busy === `delete-${deleteCandidate.id}`)}
      error={deleteError}
      onCancel={() => { if (!busy) { setDeleteCandidate(null); setDeleteError(""); } }}
      onConfirm={() => void confirmRemove()}
    />
    <ConfirmDeleteModal
      open={bulkDeleteOpen}
      title="ลบตัวละครที่เลือก"
      itemName={`${selectedIds.size} รายการที่เลือก`}
      description="การลบนี้ถาวรและไม่สามารถกู้คืนได้ ข้อมูลตัวละครทั้งหมดจะถูกลบออกจากระบบ"
      pending={bulkDeleting}
      error={bulkDeleteError}
      onCancel={() => { if (!bulkDeleting) { setBulkDeleteOpen(false); setBulkDeleteError(""); } }}
      onConfirm={() => void confirmBulkDelete()}
    />
  </div></AppShell>;
}
