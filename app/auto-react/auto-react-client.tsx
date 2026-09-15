"use client";

// Auto React Dashboard ("/"). One button hands the unposted library to every online phone and
// drives each through Post -> F1 -> F2 loops; this page shows where every phone is and lets the
// operator start, stop, tune F1/F2, and edit what each phone will post. The work itself runs in
// the ADB Bridge (bridge/adb-automation/auto-react-runner.mjs) - this page only polls it, so
// leaving the page never interrupts a run.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Check, LayoutDashboard, Play, Plus, RefreshCw, SlidersHorizontal, Smartphone, Square, Timer, Trash2, UserPlus, Users, Video,
} from "lucide-react";
import { AppShell } from "../ui";
import { ModalFrame } from "../shared-modals";
import {
  type AutoReactDevice, type AutoReactPlan, type AutoReactRun, type AutoReactSettings, type BridgeDeviceRow, type LibraryClip,
  fetchAutoReact, fetchUnpostedLibrary, previewAutoReact, replaceDeviceMedia, saveAutoReactSettings, startAutoReact, stopAutoReact,
} from "./auto-react-api";
import { DEFAULT_F1_HASHTAG_LINES, DEFAULT_F2_SEARCH_LINES, DEFAULT_POST_COMMENT_LINES, sampleLines } from "@/lib/data/adb-text-pools.mjs";
import styles from "./auto-react.module.css";

const POLL_MS = 2_000;
const FLOW_COLOR = { post: "var(--purple)", f1: "var(--blue)", f2: "var(--cyan)" } as const;
const PHASE: Record<AutoReactDevice["phase"], { label: string; color: string }> = {
  queue: { label: "รอคิว", color: "var(--muted)" },
  waiting: { label: "รอเวลาโพสต์", color: "var(--muted)" },
  post: { label: "กำลังโพสต์", color: "var(--purple)" },
  f1: { label: "กำลัง F1", color: "var(--blue)" },
  f2: { label: "กำลัง F2", color: "var(--cyan)" },
  done: { label: "ครบวันนี้", color: "var(--green)" },
  stopped: { label: "หยุดแล้ว", color: "var(--amber)" },
  offline: { label: "ออฟไลน์", color: "var(--red)" },
};
const RUN_STATUS: Record<AutoReactRun["status"], { label: string; cls: string }> = {
  running: { label: "กำลังทำงาน", cls: styles.running },
  completed: { label: "รอบล่าสุดครบแล้ว", cls: "" },
  stopped: { label: "รอบล่าสุดถูกหยุด", cls: styles.stopped },
  interrupted: { label: "รอบล่าสุดขาดตอน (Bridge รีสตาร์ท)", cls: styles.stopped },
};

type Card = BridgeDeviceRow & { run: AutoReactDevice | null };

function timeOf(iso: string | null | undefined) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
}

// "12:40" style countdown; past due shows 00:00 (the phone is about to post, or is busy in F1/F2
// and posts the moment it is free).
function countdown(iso: string | null | undefined, now: number) {
  if (!iso) return "";
  const left = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatNumber(value: number) {
  return value.toLocaleString("en-US");
}

// ---- card ----------------------------------------------------------------------------------

function FlowRow({ tone, label, value, max, rounds, total, extra }: {
  tone: keyof typeof FLOW_COLOR; label: string; value: number; max: number;
  rounds?: [number, number]; total?: [number, number]; extra?: number;
}) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return <div className={styles.flowRow}>
    <div className={styles.flowMain}>
      <span className={styles.flowLabel} style={{ color: FLOW_COLOR[tone] }}>{label}</span>
      <div className={styles.bar}><div className={styles.barFill} style={{ width: `${pct}%`, background: FLOW_COLOR[tone] }} /></div>
      <span className={styles.flowNum}>{value}/{max}</span>
    </div>
    {(rounds || total) && <div className={styles.flowMeta}>
      {rounds && <span>รอบ <span className={styles.mono}>{rounds[0]}/{rounds[1]}</span>{extra ? <span className={styles.extra}> (+{extra})</span> : null}</span>}
      {total && <span>รวม <span className={styles.mono}>{total[0]}/{total[1]}</span></span>}
    </div>}
  </div>;
}

function DeviceCard({ card, now, onOpen }: { card: Card; now: number; onOpen: () => void }) {
  const run = card.run;
  const phase = run ? PHASE[run.phase] : card.online ? { label: "พร้อม", color: "var(--green)" } : PHASE.offline;
  const retryKey = run && (run.phase === "post" || run.phase === "f1" || run.phase === "f2") ? run.phase : null;
  const retrying = retryKey ? run!.retries[retryKey] : 0;
  const cls = [
    styles.card,
    run?.phase === "done" ? styles.cardDone : "",
    retrying > 0 ? styles.cardRetry : "",
    !card.online ? styles.cardDim : "",
  ].join(" ");

  let foot: React.ReactNode;
  let footCls = styles.cardFoot;
  if (!run) {
    foot = <><Timer /><span>{card.eligible ? "รอกด Auto React" : "ยังไม่ได้ยืนยันใน Device Manager"}</span></>;
  } else if (retrying > 0) {
    footCls += ` ${styles.warn}`;
    foot = <><AlertTriangle /><span>{retryKey === "post" ? "Post" : retryKey?.toUpperCase()} ล้มเหลว <b className={styles.mono}>{retrying}</b> ครั้ง · {run.lastError || "กำลังลองใหม่"}</span></>;
  } else if (run.phase === "done") {
    foot = <><Check /><span>ครบตามที่กำหนดแล้ว {timeOf(run.finishedAt)}</span></>;
  } else if (run.phase === "waiting" || run.phase === "queue") {
    foot = <><Timer /><span>{run.phase === "queue" ? "เริ่มใน" : "โพสต์ถัดไปใน"} <b className={styles.mono}>{countdown(run.nextPostAt, now)}</b> · {run.lastMessage}</span></>;
  } else {
    foot = <><Timer /><span>{run.nextPostAt ? <>โพสต์ถัดไป <b className={styles.mono}>{timeOf(run.nextPostAt)}</b> · </> : null}{run.lastMessage || phase.label}</span></>;
  }

  return <button type="button" className={cls} onClick={onOpen} disabled={!run} title={run ? "ดู/แก้ไขวิดีโอที่จะโพสต์ของเครื่องนี้" : undefined}>
    <div className={styles.cardTop}>
      <div className={styles.thumb}><Smartphone />{card.online && <span className={styles.thumbLive}>LIVE</span>}</div>
      <div className={styles.cardInfo}>
        <div className={styles.nameRow}>
          <strong>{card.name || card.udid}</strong>
          <span className={styles.statusPill} style={{ color: phase.color }}><i />{phase.label}</span>
        </div>
        {card.name ? <span className={styles.udid}>{card.udid}</span> : <span className={styles.unnamed}>ยังไม่ตั้งชื่อ</span>}
        <div className={styles.chips}>
          {card.career && <span className={styles.careerChip}>{card.career}{card.gender ? `/${card.gender === "male" ? "ชาย" : "หญิง"}` : ""}</span>}
          {run && <span className={styles.loopTag}>ลูป <span className={styles.mono}>{run.loop}/{run.loops}</span></span>}
        </div>
      </div>
    </div>
    {run && <div className={styles.flows}>
      <FlowRow tone="post" label="โพสต์" value={run.post.done} max={run.post.target} />
      <FlowRow tone="f1" label="F1" value={run.f1.inRound} max={run.f1.perRound} rounds={[run.f1.rounds, run.loops]} total={[run.f1.total, run.f1.target]} extra={run.f1.extraRounds} />
      <FlowRow tone="f2" label="F2" value={run.f2.inRound} max={run.f2.perRound} rounds={[run.f2.rounds, run.loops]} total={[run.f2.total, run.f2.target]} extra={run.f2.extraRounds} />
    </div>}
    <div className={footCls}>{foot}</div>
  </button>;
}

// ---- page ----------------------------------------------------------------------------------

export default function AutoReactClient() {
  const [bridge, setBridge] = useState<"checking" | "connected" | "offline">("checking");
  const [settings, setSettings] = useState<AutoReactSettings | null>(null);
  const [run, setRun] = useState<AutoReactRun | null>(null);
  const [devices, setDevices] = useState<BridgeDeviceRow[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [promptOpen, setPromptOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [videosFor, setVideosFor] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchAutoReact();
      setSettings(data.settings);
      setRun(data.run);
      setDevices(data.devices);
      setBridge("connected");
    } catch {
      setBridge("offline");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const poll = window.setInterval(() => void refresh(), POLL_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => { window.clearInterval(poll); window.clearInterval(tick); };
  }, [refresh]);

  const cards = useMemo<Card[]>(() => {
    const known = devices.map((device) => ({ ...device, run: run?.devices[device.serial] ?? null }));
    // A phone that took part in the run but has since been unplugged still shows its progress.
    for (const device of Object.values(run?.devices || {})) {
      if (known.some((card) => card.serial === device.serial)) continue;
      known.push({ serial: device.serial, udid: device.serial, model: null, name: device.name, career: device.career, gender: device.gender, orderNumber: null, online: false, state: "offline", eligible: true, run: device });
    }
    return known.filter((card) => card.eligible || card.run);
  }, [devices, run]);

  const summary = run?.summary;
  const running = run?.status === "running";
  const onlineCount = cards.filter((card) => card.online).length;

  async function handleStop() {
    setBusy(true);
    try {
      const data = await stopAutoReact();
      setRun(data.run);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "หยุดไม่สำเร็จ");
    } finally {
      setBusy(false);
    }
  }

  const videosDevice = videosFor && run ? run.devices[videosFor] ?? null : null;

  return <AppShell active="dashboard">
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <div className={styles.kicker}>UNIT 1 · DASHBOARD</div>
          <h1><LayoutDashboard />Dashboard</h1>
          <p>ควบคุมการโพสต์และฟอลอัตโนมัติของมือถือทุกเครื่อง · โพสต์ → F1 → F2 → วนลูป</p>
        </div>
        <div className={styles.actions}>
          {run && <span className={`${styles.livePill} ${RUN_STATUS[run.status].cls}`}><i />{RUN_STATUS[run.status].label} · เริ่ม {timeOf(run.startedAt)}</span>}
          <button type="button" className={styles.btn} onClick={() => setSettingsOpen(true)} disabled={!settings}><SlidersHorizontal />ตั้งค่า F1/F2</button>
          {running && <button type="button" className={`${styles.btn} ${styles.btnDanger}`} onClick={() => void handleStop()} disabled={busy}><Square />หยุดรอบนี้</button>}
          <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={() => setPromptOpen(true)} disabled={running || bridge !== "connected"}><Play />Auto React</button>
        </div>
      </header>

      {bridge === "offline" && <div className={styles.bridgeWarning}><AlertTriangle />ระบบ ADB ภายในยังไม่พร้อม — เปิดโปรแกรมใหม่แล้วลองอีกครั้ง</div>}
      {error && <p className={styles.error}>{error}</p>}

      <div className={styles.stats}>
        <div className={styles.stat}>
          <Timer className={styles.toneCyan} />
          <strong className={`${styles.mono} ${styles.toneCyan}`}>{summary?.nextPost && running ? countdown(summary.nextPost.at, now) : "—"}</strong>
          <small>โพสต์ถัดไป</small>
          <small>{summary?.nextPost && running ? `${summary.nextPost.name} · ${timeOf(summary.nextPost.at)}` : "ยังไม่มีรอบที่กำลังทำงาน"}</small>
        </div>
        <div className={styles.stat}>
          <Video className={styles.tonePost} />
          <strong><span className={styles.mono}>{summary ? formatNumber(summary.posted) : 0}</span> <span>/ {summary ? formatNumber(summary.postTarget) : 0}</span></strong>
          <small>โพสต์วันนี้</small>
          <small>{run ? `${run.clipsPerDevice} คลิป × ${run.order.length} เครื่อง · ห่าง ${run.intervalMinutes} นาที` : `${onlineCount} เครื่องออนไลน์`}</small>
        </div>
        <div className={styles.stat}>
          <UserPlus className={styles.toneF1} />
          <strong><span className={styles.mono}>{summary ? formatNumber(summary.f1Total) : 0}</span> <span>/ {summary ? formatNumber(summary.f1Target) : 0}</span></strong>
          <small>F1 ฟอลรวม</small>
          <small>{settings ? `${settings.f1PerRound} ต่อรอบ` : ""}{run ? ` · ${run.clipsPerDevice} รอบ` : ""}</small>
        </div>
        <div className={styles.stat}>
          <Users className={styles.toneF2} />
          <strong><span className={styles.mono}>{summary ? formatNumber(summary.f2Total) : 0}</span> <span>/ {summary ? formatNumber(summary.f2Target) : 0}</span></strong>
          <small>F2 ฟอลรวม</small>
          <small>{settings ? `${settings.f2PerRound} ต่อรอบ` : ""}{run ? ` · ${run.clipsPerDevice} รอบ` : ""}</small>
        </div>
      </div>

      <section className={styles.panel}>
        <div className={styles.panelHead}>
          <div>
            <h2>มือถือ<span className={styles.countPill}>{onlineCount} / {cards.length} ออนไลน์</span></h2>
            <p>คลิกการ์ดเพื่อดู/แก้ไขวิดีโอที่จะโพสต์ของเครื่องนั้น · เริ่มทีละเครื่อง ห่างกัน {settings ? `${settings.staggerMinMinutes}–${settings.staggerMaxMinutes}` : "1–2"} นาที (สุ่ม)</p>
          </div>
          <button type="button" className={styles.btn} onClick={() => void refresh()}><RefreshCw />รีเฟรช</button>
        </div>
        <div className={styles.scroll}>
          {cards.length
            ? <div className={styles.grid}>{cards.map((card) => <DeviceCard key={card.serial} card={card} now={now} onOpen={() => card.run && setVideosFor(card.serial)} />)}</div>
            : <div className={styles.empty}>{bridge === "connected" ? "ยังไม่มีมือถือที่ยืนยันใน Device Manager" : "กำลังเชื่อมต่อ ADB Bridge…"}</div>}
        </div>
      </section>

      <AutoReactPrompt open={promptOpen} onClose={() => setPromptOpen(false)} settings={settings} onStarted={(next) => { setRun(next); setPromptOpen(false); }} />
      {settings && settingsOpen && <FlowSettingsModal onClose={() => setSettingsOpen(false)} settings={settings} onSaved={setSettings} />}
      {videosDevice && <DeviceVideosModal key={videosDevice.serial} device={videosDevice} card={cards.find((card) => card.serial === videosFor) ?? null} onClose={() => setVideosFor(null)} onSaved={() => void refresh()} />}
    </div>
  </AppShell>;
}

// ---- Auto React prompt ---------------------------------------------------------------------

function AutoReactPrompt({ open, onClose, settings, onStarted }: {
  open: boolean; onClose: () => void; settings: AutoReactSettings | null; onStarted: (run: AutoReactRun) => void;
}) {
  const [clips, setClips] = useState(5);
  const [interval, setInterval_] = useState(30);
  const [plan, setPlan] = useState<AutoReactPlan | null>(null);
  const [offline, setOffline] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      setLoading(true);
      try {
        const data = await previewAutoReact(clips, interval);
        setPlan(data.plan);
        setOffline(data.offline);
        setMessage("");
      } catch (reason) {
        setPlan(null);
        setMessage(reason instanceof Error ? reason.message : "โหลดแผนไม่สำเร็จ");
      } finally {
        setLoading(false);
      }
    }, 350);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [open, clips, interval]);

  async function start() {
    setStarting(true);
    try {
      const data = await startAutoReact(clips, interval);
      onStarted(data.run);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "เริ่มไม่สำเร็จ");
    } finally {
      setStarting(false);
    }
  }

  const number = (value: string, fallback: number) => { const n = Math.trunc(Number(value)); return Number.isFinite(n) && n > 0 ? n : fallback; };
  const canStart = Boolean(plan && plan.assignedCount > 0 && !loading && !starting);

  return <ModalFrame open={open} title="Auto React — เริ่มรอบวันนี้" onClose={onClose} className={styles.promptCard} closeDisabled={starting}>
    <div className={styles.form}>
      <div className={styles.formRow}>
        <label className={styles.field}>วันนี้โพสต์กี่คลิปต่อเครื่อง<div className={styles.fieldInput}><input type="number" min={1} max={50} value={clips} onChange={(event) => setClips(number(event.target.value, 1))} /><span>คลิป</span></div></label>
        <label className={styles.field}>ห่างกันกี่นาที<div className={styles.fieldInput}><input type="number" min={1} max={1440} value={interval} onChange={(event) => setInterval_(number(event.target.value, 1))} /><span>นาที</span></div></label>
      </div>
      <div className={styles.infoBox}>
        <div className={styles.infoRow}><span>เครื่องออนไลน์ที่ร่วมรอบ</span><b>{plan ? `${plan.devices.length}${offline.length ? ` (ออฟไลน์ ${offline.length})` : ""}` : "…"}</b></div>
        <div className={styles.infoRow}><span>วิดีโอในคลังที่ยังไม่โพสต์</span><b>{plan ? plan.libraryCount : "…"}</b></div>
        <div className={styles.infoRow}><span>จะกระจายรอบนี้</span><b className={styles.toneCyan}>{plan ? `${plan.assignedCount} คลิป · เครื่องละไม่เกิน ${clips}` : "…"}</b></div>
        <div className={styles.infoRow}><span>ลำดับ</span><b style={{ fontFamily: "inherit" }}>โพสต์ → F1 ({settings?.f1PerRound ?? 30}/รอบ) → F2 ({settings?.f2PerRound ?? 100}/รอบ) → วนลูป {clips} รอบ</b></div>
        <div className={styles.infoRow}><span>เริ่มทีละเครื่อง</span><b style={{ fontFamily: "inherit" }}>ห่างกัน {settings?.staggerMinMinutes ?? 1}–{settings?.staggerMaxMinutes ?? 2} นาที (สุ่ม)</b></div>
      </div>
      {plan && plan.shortDevices.length > 0 && <p className={styles.hint}><AlertTriangle /><span>คลังไม่พอสำหรับทุกเครื่อง — {plan.shortDevices.length} เครื่องจะได้คลิปน้อยกว่า {clips} (ระบบแบ่งให้เท่า ๆ กันแล้ว)</span></p>}
      {plan && plan.assignedCount === 0 && !loading && <p className={styles.hint}><AlertTriangle /><span>ไม่มีวิดีโอที่ยังไม่โพสต์ในคลัง หรือไม่มีเครื่องออนไลน์ที่ยืนยันแล้ว</span></p>}
      {message && <p className={styles.hint}><AlertTriangle /><span>{message}</span></p>}
    </div>
    <div className={styles.modalActions}>
      <button type="button" className={styles.cancel} onClick={onClose} disabled={starting}>ยกเลิก</button>
      <button type="button" className={styles.confirm} onClick={() => void start()} disabled={!canStart}><Play />{starting ? "กำลังเริ่ม…" : "เริ่ม Auto React"}</button>
    </div>
  </ModalFrame>;
}

// ---- F1/F2 settings ------------------------------------------------------------------------

type NumericKey = Exclude<keyof AutoReactSettings, "captionPool" | "searchPool" | "commentPool">;
type PoolKey = "captionPool" | "searchPool" | "commentPool";

// Same defaults, same rule as the โพสต์ TikTok ADB page: the box shows a random SAMPLE of the
// built-in pool; while it is untouched the run draws from the full pool (five fresh hashtags per
// post), and only an edited box is used verbatim.
const POOL_DEFAULTS: Record<PoolKey, { lines: string[]; sample: number; label: string; placeholder: string }> = {
  captionPool: { lines: DEFAULT_F1_HASHTAG_LINES, sample: 5, label: "แฮชแท็กตอนโพสต์ (สุ่ม 5 ต่อคลิป)", placeholder: "#fyp" },
  searchPool: { lines: DEFAULT_F2_SEARCH_LINES, sample: 2, label: "คำค้นหา F1", placeholder: "เพื่อนช่วยเพื่อน" },
  commentPool: { lines: DEFAULT_POST_COMMENT_LINES, sample: 5, label: "คอมเมนต์ F1", placeholder: "ฝากเอ็นดูเค้าด้วยน๊า" },
};
const samplePool = (key: PoolKey) => sampleLines(POOL_DEFAULTS[key].lines, POOL_DEFAULTS[key].sample).join("\n");

// Mounted only while open, so the draft is seeded from the live settings once per opening.
function FlowSettingsModal({ onClose, settings, onSaved }: {
  onClose: () => void; settings: AutoReactSettings; onSaved: (next: AutoReactSettings) => void;
}) {
  const [draft, setDraft] = useState<AutoReactSettings>(settings);
  // "" in settings means "system default": show a sample and remember that it is still the default.
  const [pools, setPools] = useState<Record<PoolKey, { text: string; isDefault: boolean }>>(() => ({
    captionPool: { text: settings.captionPool || samplePool("captionPool"), isDefault: !settings.captionPool },
    searchPool: { text: settings.searchPool || samplePool("searchPool"), isDefault: !settings.searchPool },
    commentPool: { text: settings.commentPool || samplePool("commentPool"), isDefault: !settings.commentPool },
  }));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const num = (key: NumericKey, label: string) => <label className={styles.settingsField}>
    <span>{label}</span>
    <input type="number" value={draft[key]} onChange={(event) => setDraft((current) => ({ ...current, [key]: Number(event.target.value) }))} />
  </label>;

  async function save() {
    setSaving(true);
    try {
      const data = await saveAutoReactSettings({
        ...draft,
        captionPool: pools.captionPool.isDefault ? "" : pools.captionPool.text,
        searchPool: pools.searchPool.isDefault ? "" : pools.searchPool.text,
        commentPool: pools.commentPool.isDefault ? "" : pools.commentPool.text,
      });
      onSaved(data.settings);
      onClose();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "บันทึกไม่สำเร็จ");
    } finally {
      setSaving(false);
    }
  }

  return <ModalFrame open title="ตั้งค่า F1 / F2" onClose={onClose} className={styles.settingsCard} closeDisabled={saving}>
    <div className={styles.settingsBody}>
      <div className={styles.settingsIntro}>
        <span className={styles.settingsIntroIcon}><SlidersHorizontal /></span>
        <p>ใช้กับทุกเครื่องในรอบ Auto React · ไม่มีการตั้งรอบ — จำนวนรอบนับตามคลิปที่โพสต์ · มีผลกับรอบถัดไป</p>
      </div>
      <div className={styles.settingsStack}>
        <div className={styles.settingsSection}>
          <div><strong><i style={{ background: FLOW_COLOR.f1 }} />F1 · ฟอลจากแฮชแท็ก</strong><p>ทำต่อทันทีหลังเครื่องนั้นโพสต์เสร็จ</p></div>
          <div className={styles.settingsGrid}>
            {num("f1PerRound", "ฟอลต่อรอบ (คน)")}{num("f1WarmupFeed", "Warmup feed (นาที)")}{num("f1MinWatch", "ดูคลิปต่ำสุด (วิ)")}{num("f1MaxWatch", "ดูคลิปสูงสุด (วิ)")}
          </div>
        </div>
        <div className={styles.settingsSection}>
          <div><strong><i style={{ background: FLOW_COLOR.f2 }} />F2 · แอดเพื่อนจากรายชื่อที่ติดตาม</strong><p>ทำต่อหลัง F1 ของเครื่องนั้นครบ</p></div>
          <div className={styles.settingsGrid}>
            {num("f2PerRound", "ฟอลต่อรอบ (คน)")}{num("f2WaitAfterF1", "รอหลัง F1 (นาที)")}{num("f2WarmupFeed", "Warmup feed (นาที)")}{num("f2MinWatch", "ดูคลิปต่ำสุด (วิ)")}{num("f2MaxWatch", "ดูคลิปสูงสุด (วิ)")}
          </div>
        </div>
        <div className={styles.settingsSection}>
          <div><strong><i style={{ background: FLOW_COLOR.post }} />ลำดับเครื่อง</strong><p>ทำทีละเครื่องเพราะ port อาจส่งคำสั่งไม่ครบถ้าพร้อมกัน · Flow ที่ล้มเหลวเกินจำนวนนี้จะถือว่าเสร็จและข้ามไปลูปถัดไป</p></div>
          <div className={styles.settingsGrid}>
            {num("staggerMinMinutes", "ห่างเครื่องต่ำสุด (นาที)")}{num("staggerMaxMinutes", "ห่างเครื่องสูงสุด (นาที)")}{num("maxRetries", "ล้มเหลวเกิน = ข้ามลูป (ครั้ง)")}
          </div>
        </div>
        <div className={styles.settingsSection}>
          <div><strong>ข้อความ</strong><p>ค่าเริ่มต้นชุดเดียวกับหน้า โพสต์ TikTok ADB · ตราบใดที่ยังเป็นค่าเริ่มต้น ระบบจะสุ่มแฮชแท็ก 5 ตัวใหม่ทุกคลิปจากชุดเต็ม ({DEFAULT_F1_HASHTAG_LINES.length} บรรทัด) · แก้แล้วจะใช้ตามที่พิมพ์ หนึ่งบรรทัดต่อหนึ่งรายการ</p></div>
          <div className={styles.settingsGrid}>
            {(Object.keys(POOL_DEFAULTS) as PoolKey[]).map((key) => <label key={key} className={styles.settingsField}>
              <span className={styles.poolLabel}>
                {POOL_DEFAULTS[key].label}
                <button type="button" className={`${styles.poolPill} ${pools[key].isDefault ? styles.poolPillDefault : ""}`} title="สุ่มตัวอย่างใหม่จากชุดเริ่มต้น" onClick={(event) => { event.preventDefault(); setPools((current) => ({ ...current, [key]: { text: samplePool(key), isDefault: true } })); }}>
                  {pools[key].isDefault ? "ค่าเริ่มต้น · สุ่มใหม่" : "กลับเป็นค่าเริ่มต้น"}
                </button>
              </span>
              <textarea className={styles.textarea} value={pools[key].text} placeholder={POOL_DEFAULTS[key].placeholder} onChange={(event) => setPools((current) => ({ ...current, [key]: { text: event.target.value, isDefault: false } }))} />
            </label>)}
          </div>
        </div>
      </div>
      {message && <p className={styles.hint} style={{ marginTop: 12 }}><AlertTriangle /><span>{message}</span></p>}
    </div>
    <div className={styles.modalActions}>
      <button type="button" className={styles.cancel} onClick={onClose} disabled={saving}>ยกเลิก</button>
      <button type="button" className={styles.confirm} onClick={() => void save()} disabled={saving}><Check />บันทึก</button>
    </div>
  </ModalFrame>;
}

// ---- device videos -------------------------------------------------------------------------

// Keyed by device serial where it is rendered, so opening another phone remounts it with that
// phone's queue; the pending list is seeded once and then belongs to the operator until saved.
function DeviceVideosModal({ device, card, onClose, onSaved }: {
  device: AutoReactDevice; card: Card | null; onClose: () => void; onSaved: () => void;
}) {
  const [pending, setPending] = useState<{ id: string; title: string }[]>(
    () => device.media.filter((clip) => clip.status === "pending").map((clip) => ({ id: clip.id, title: clip.title })),
  );
  const [library, setLibrary] = useState<LibraryClip[] | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  async function openPicker() {
    setPickerOpen(true);
    if (library) return;
    try {
      const data = await fetchUnpostedLibrary();
      setLibrary(data.clips);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "โหลดคลังไม่สำเร็จ");
    }
  }

  async function save() {
    setSaving(true);
    try {
      await replaceDeviceMedia(device.serial, pending);
      onSaved();
      onClose();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "บันทึกไม่สำเร็จ");
    } finally {
      setSaving(false);
    }
  }

  const settled = device.media.filter((clip) => clip.status !== "pending");
  const usedIds = new Set([...settled.map((clip) => clip.id), ...pending.map((clip) => clip.id)]);
  const editable = device.phase !== "done" && device.phase !== "stopped";
  const title = `${device.name || device.serial} — วิดีโอที่จะโพสต์วันนี้ (${settled.length + pending.length})`;

  return <ModalFrame open title={title} onClose={onClose} className={styles.videosCard} closeDisabled={saving}>
    <div className={styles.videosBody}>
      <div className={styles.videosMeta}>
        {card?.career && <span className={styles.careerChip}>{card.career}{card.gender ? `/${card.gender === "male" ? "ชาย" : "หญิง"}` : ""}</span>}
        <span className={styles.udid}>{device.serial}</span>
        <span style={{ marginLeft: "auto" }}>{editable ? "แก้ไขหรือลบได้เฉพาะคลิปที่ยังไม่ถึงคิว" : "เครื่องนี้จบรอบแล้ว"}</span>
      </div>
      <div className={styles.videoList}>
        {settled.map((clip, index) => <div key={clip.id} className={`${styles.videoRow} ${styles.settled}`}>
          <span className={styles.orderBadge}>{index + 1}</span>
          <div className={styles.videoThumb} />
          <div className={styles.videoInfo}><strong>{clip.title}</strong><small style={{ color: clip.status === "posted" ? "var(--green)" : "var(--amber)" }}>{clip.status === "posted" ? `โพสต์แล้ว ${timeOf(clip.postedAt)}` : "ข้าม (ล้มเหลวเกินกำหนด)"}</small></div>
        </div>)}
        {pending.map((clip, index) => <div key={clip.id} className={styles.videoRow}>
          <span className={styles.orderBadge}>{settled.length + index + 1}</span>
          <div className={styles.videoThumb} />
          <div className={styles.videoInfo}><strong>{clip.title}</strong><small style={{ color: index === 0 && device.phase === "post" ? "var(--purple)" : "var(--muted)" }}>{index === 0 && device.phase === "post" ? "กำลังโพสต์" : "รอถึงคิว"}</small></div>
          <div className={styles.videoActions}>
            <button type="button" className={`${styles.iconBtn} ${styles.danger}`} title="ลบออกจากคิว" disabled={!editable} onClick={() => setPending((current) => current.filter((entry) => entry.id !== clip.id))}><Trash2 /></button>
          </div>
        </div>)}
        {!settled.length && !pending.length && <div className={styles.empty}>ยังไม่มีวิดีโอในคิวของเครื่องนี้</div>}
      </div>
      {editable && (pickerOpen
        ? <div className={styles.libraryList}>
            {library === null && <div className={styles.empty} style={{ minHeight: 60 }}>กำลังโหลดคลัง…</div>}
            {library?.filter((clip) => !usedIds.has(clip.id)).map((clip) => <button key={clip.id} type="button" className={styles.libraryRow} onClick={() => setPending((current) => [...current, { id: clip.id, title: clip.title }])}>
              <Plus size={14} /><strong>{clip.title}</strong><small>{clip.career}{clip.gender ? ` · ${clip.gender === "male" ? "ชาย" : "หญิง"}` : ""}</small>
            </button>)}
            {library && !library.filter((clip) => !usedIds.has(clip.id)).length && <div className={styles.empty} style={{ minHeight: 60 }}>ไม่มีคลิปที่ยังไม่โพสต์เหลือในคลัง</div>}
          </div>
        : <button type="button" className={styles.addBtn} onClick={() => void openPicker()}><Plus />เพิ่มวิดีโอจากคลัง</button>)}
      {message && <p className={styles.hint}><AlertTriangle /><span>{message}</span></p>}
    </div>
    <div className={styles.modalActions}>
      <button type="button" className={styles.cancel} onClick={onClose} disabled={saving}>ปิด</button>
      <button type="button" className={styles.confirm} onClick={() => void save()} disabled={saving || !editable}><Check />บันทึกลำดับ</button>
    </div>
  </ModalFrame>;
}
