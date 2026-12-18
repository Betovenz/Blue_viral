"use client";

import { useCallback, useEffect, useState } from "react";
import { AppShell } from "../ui";
import { MoreVertical, Play, Trash2 } from "lucide-react";
import { resultPresentation } from "@/lib/client/result-status.mjs";
import { resultVideoModelLabel } from "@/lib/data/result-video-settings.mjs";
import { ConfirmDeleteModal, StatusToast, VideoModal, VideoPlayButton } from "../shared-modals";

type ResultRow = {
  id: string;
  projectId: string;
  projectTitle: string;
  provider: "google-flow" | "grok";
  status: string;
  outputUrl?: string | null;
  durationSeconds?: number | null;
  videoModel?: "abra_r2v_4s" | "abra_r2v_6s" | "abra_r2v_8s" | "abra_r2v_10s" | "veo_3_1_r2v_lite" | "veo_3_1_r2v_lite_low_priority" | "veo_3_1_r2v_lite_low_priority" | "veo_3_1_r2v_lite" | null;
  sceneDurationSec?: number | null;
  errorMessage?: string | null;
  queueStatus?: string | null;
  createdAt: string;
  metadata?: { filename?: string | null; sourceImageUrl?: string | null; tiktokPosted?: boolean; tiktokPostedAt?: string | null };
};

function formatDuration(seconds?: number | null) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function isPosted(item: ResultRow) {
  return Boolean(item.metadata?.tiktokPosted);
}

async function api<T>(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const payload = await response.json() as { ok: boolean; data?: T; error?: { message?: string } };
  if (!response.ok || !payload.ok || !payload.data) throw new Error(payload.error?.message || "โหลดผลลัพธ์ไม่สำเร็จ");
  return payload.data;
}

export default function ResultsClient() {
  const [results, setResults] = useState<ResultRow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState("");
  const [deleteCandidate, setDeleteCandidate] = useState<ResultRow | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [selectedVideo, setSelectedVideo] = useState<ResultRow | null>(null);
  const [toast, setToast] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState("");
  const [postedDeleteOpen, setPostedDeleteOpen] = useState(false);
  const [postedDeleting, setPostedDeleting] = useState(false);
  const [postedDeleteError, setPostedDeleteError] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ results: ResultRow[] }>("/api/results");
      setResults(data.results);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "โหลดผลลัพธ์ไม่สำเร็จ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const remove = (item: ResultRow) => {
    setDeleteError("");
    setDeleteCandidate(item);
  };

  const confirmRemove = async () => {
    if (!deleteCandidate || deletingId) return;
    const candidate = deleteCandidate;
    setDeletingId(candidate.id); setDeleteError("");
    try {
      await api(`/api/results?id=${encodeURIComponent(candidate.id)}`, { method: "DELETE" });
      setDeleteCandidate(null);
      setToast(`ลบวิดีโอ “${candidate.projectTitle}” แล้ว`);
      await load();
    } catch (reason) {
      setDeleteError(reason instanceof Error ? reason.message : "ลบผลลัพธ์ไม่สำเร็จ");
    } finally {
      setDeletingId("");
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectableResults = results.filter((item) => !isPosted(item));
  const postedResults = results.filter(isPosted);
  const allSelected = selectableResults.length > 0 && selectedIds.size === selectableResults.length;
  const someSelected = selectedIds.size > 0 && !allSelected;
  const toggleSelectAll = () => {
    setSelectedIds(allSelected ? new Set() : new Set(selectableResults.map((item) => item.id)));
  };

  const confirmDeletePosted = async () => {
    if (postedDeleting || postedResults.length === 0) return;
    setPostedDeleting(true); setPostedDeleteError("");
    try {
      await api("/api/results?posted=1", { method: "DELETE" });
      setToast(`ลบวิดีโอที่โพสต์แล้ว ${postedResults.length} รายการ`);
      setPostedDeleteOpen(false);
      await load();
    } catch (reason) {
      setPostedDeleteError(reason instanceof Error ? reason.message : "ลบผลลัพธ์ไม่สำเร็จ");
    } finally {
      setPostedDeleting(false);
    }
  };

  const confirmBulkDelete = async () => {
    if (bulkDeleting || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    setBulkDeleting(true); setBulkDeleteError("");
    try {
      for (const id of ids) {
        await api(`/api/results?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      }
      setToast(`ลบวิดีโอ ${ids.length} รายการแล้ว`);
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
      await load();
    } catch (reason) {
      setBulkDeleteError(reason instanceof Error ? reason.message : "ลบผลลัพธ์ไม่สำเร็จ");
    } finally {
      setBulkDeleting(false);
    }
  };

  return <AppShell active="results"><div className="page results-page">
    <header className="page-head">
      <div><h1>Results</h1><p>วิดีโอที่ได้รับกลับจาก Google Flow</p></div>
      <div className="rp-header-right">
        {selectableResults.length > 0 && <label className="rp-select-all">
          <input
            type="checkbox"
            checked={allSelected}
            ref={(node) => { if (node) node.indeterminate = someSelected; }}
            onChange={toggleSelectAll}
            aria-label="เลือกทั้งหมด"
          />
          <span>เลือกทั้งหมด</span>
        </label>}
        {selectedIds.size > 0 && <div className="rp-selection-bar">
          <span>{selectedIds.size} รายการที่เลือก</span>
          <button type="button" className="outline-btn compact" onClick={() => setSelectedIds(new Set())}>ยกเลิก</button>
          <button type="button" className="danger filled compact" onClick={() => setBulkDeleteOpen(true)}><Trash2 />ลบที่เลือก</button>
        </div>}
        {postedResults.length > 0 && <button type="button" className="danger filled compact" onClick={() => setPostedDeleteOpen(true)}><Trash2 />ลบวิดีโอที่โพสต์แล้ว ({postedResults.length})</button>}
        <div className="total-videos"><Play size={18} /> วิดีโอพร้อมใช้&nbsp; {results.filter((item) => resultPresentation(item).playable).length}</div>
      </div>
    </header>
    {error && <div className="api-notice error"><strong>โหลดผลลัพธ์ไม่สำเร็จ</strong><span>{error}</span><button onClick={() => void load()}>ลองใหม่</button></div>}
    <StatusToast message={toast} onClose={() => setToast("")} />
    {loading && results.length === 0 ? <section className="panel results-empty" aria-live="polite"><Play /><h2>กำลังโหลดผลลัพธ์...</h2></section>
      : results.length === 0 ? <section className="panel results-empty"><Play /><h2>ยังไม่มีวิดีโอผลลัพธ์สุดท้าย</h2><p>วิดีโอจะปรากฏเมื่อ Queue Runner รวม Final ของโปรเจกต์สำเร็จ</p></section>
        : <div className="results-scroll"><section className="results-grid rp-poster-grid">{results.map((item) => {
          const presentation = resultPresentation(item);
          const isSelected = selectedIds.has(item.id);
          const posted = isPosted(item);
          return <article className={`result-card panel result-state-${presentation.tone} rp-poster ${isSelected ? "rp-selected" : ""}`} key={item.id}>
            <div className="real-result-thumb">{presentation.playable
              ? <><video src={item.outputUrl || undefined} poster={item.metadata?.sourceImageUrl || undefined} muted preload="metadata" onLoadedMetadata={(event) => { if (!item.metadata?.sourceImageUrl) event.currentTarget.currentTime = 0.1; }} /><VideoPlayButton label={`เล่นวิดีโอ ${item.projectTitle}`} onClick={() => setSelectedVideo(item)} /></>
              : <div><Play /><span>{presentation.label}</span><small>{presentation.detail}</small></div>}
              <span className="duration">{formatDuration(item.durationSeconds)}</span>
            </div>
            {posted
              ? <span className="rp-posted-badge">โพสต์แล้ว</span>
              : <label className="rp-select" onClick={(event) => event.stopPropagation()}>
                  <input type="checkbox" checked={isSelected} onChange={() => toggleSelect(item.id)} aria-label={`เลือก ${item.projectTitle}`} />
                </label>}
            <button type="button" className="rp-menu-btn" aria-label={`ตัวเลือกเพิ่มเติมสำหรับ ${item.projectTitle}`} onClick={() => setMenuOpenId(menuOpenId === item.id ? null : item.id)}><MoreVertical /></button>
            {menuOpenId === item.id && <>
              <div className="rp-menu-scrim" onClick={() => setMenuOpenId(null)} />
              <div className="rp-menu">
                <button type="button" disabled={deletingId === item.id} onClick={() => { setMenuOpenId(null); remove(item); }}><Trash2 />ลบ</button>
              </div>
            </>}
            <div className="rp-overlay">
              <h3>{item.projectTitle}</h3>
              <span className="rp-id">Project ID: {item.projectId}</span>
              <div className="rp-tags">
                <span className="rp-chip">{item.provider === "grok" ? "Grok" : "Google Flow"}</span>
                <span className="rp-chip">{resultVideoModelLabel(item.videoModel, item.provider)}</span>
              </div>
              {presentation.tone !== "completed" && <p className="result-error" role="status">{presentation.detail}</p>}
              <small className="rp-date">{new Date(item.createdAt).toLocaleString("th-TH")}</small>
            </div>
          </article>;
        })}</section></div>}
    <ConfirmDeleteModal
      open={Boolean(deleteCandidate)}
      title="ลบวิดีโอ Final"
      itemName={deleteCandidate?.projectTitle || "วิดีโอผลลัพธ์"}
      description={`Project ID ${deleteCandidate?.projectId || "—"} · Project ต้นฉบับจะไม่ถูกลบ`}
      pending={Boolean(deleteCandidate && deletingId === deleteCandidate.id)}
      error={deleteError}
      onCancel={() => { if (!deletingId) { setDeleteCandidate(null); setDeleteError(""); } }}
      onConfirm={() => void confirmRemove()}
    />
    <ConfirmDeleteModal
      open={bulkDeleteOpen}
      title="ลบวิดีโอที่เลือก"
      itemName={`${selectedIds.size} รายการที่เลือก`}
      description="การลบนี้ถาวรและไม่สามารถกู้คืนได้ Project ต้นฉบับจะไม่ถูกลบ"
      pending={bulkDeleting}
      error={bulkDeleteError}
      onCancel={() => { if (!bulkDeleting) { setBulkDeleteOpen(false); setBulkDeleteError(""); } }}
      onConfirm={() => void confirmBulkDelete()}
    />
    <ConfirmDeleteModal
      open={postedDeleteOpen}
      title="ลบวิดีโอที่โพสต์แล้ว"
      itemName={`${postedResults.length} วิดีโอที่โพสต์แล้ว`}
      description="การลบนี้ถาวรและไม่สามารถกู้คืนได้ Project ต้นฉบับจะไม่ถูกลบ"
      pending={postedDeleting}
      error={postedDeleteError}
      onCancel={() => { if (!postedDeleting) { setPostedDeleteOpen(false); setPostedDeleteError(""); } }}
      onConfirm={() => void confirmDeletePosted()}
    />
    <VideoModal
      open={Boolean(selectedVideo?.outputUrl)}
      source={selectedVideo?.outputUrl || ""}
      poster={selectedVideo?.metadata?.sourceImageUrl || undefined}
      projectTitle={selectedVideo?.projectTitle || "Final Video"}
      projectId={selectedVideo?.projectId || ""}
      onClose={() => setSelectedVideo(null)}
    />
  </div></AppShell>;
}
