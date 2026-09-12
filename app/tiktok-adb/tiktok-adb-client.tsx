"use client";

import { useEffect, useRef, useState } from "react";
import {
  Download, FileText, Flame, MessageCircle, Play, Plug, Plus, RefreshCw, Save,
  Search, Settings, Shuffle, Smartphone, Square, X,
} from "lucide-react";
import { AppShell } from "../ui";
import { ConfirmModal } from "../shared-modals";
import { hydrateDeviceRegistry, readDeviceRegistry } from "../device-manager/device-registry-store";
import { localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";
import { DeviceMultiPickerModal } from "./device-picker-modal";
import { SettingsModal } from "./settings-modal";
import { TimePickerModal } from "./time-picker-modal";
import { fetchDeviceLogs, fetchDeviceStatus, fetchSchedule, runAllDevices, runDevice, saveSchedule, stopAllDevices, stopDevice } from "./adb-post-api";
import { prependRollingLogLines, selectFreshDeviceLogs } from "./log-buffer.mjs";
import { readRunSession, saveLogLines, saveSeenCursors } from "./run-session-store";
import {
  DEFAULT_DEVICE_SETTINGS, appendPresetToAllDevices, readDeviceSettings, readDeviceText,
  writeDeviceSettings, writeDeviceText, type DeviceSettings,
} from "./device-settings-store";
import styles from "./tiktok-adb.module.css";

// NOTE ON SCOPE: device discovery is real — it talks to a local companion
// process (bridge/adb-bridge.mjs, `npm run dev:adb-bridge`) that shells out to
// `adb` on this machine, because the web app itself runs on Cloudflare Workers
// and has no filesystem/USB/process access to do that directly. Per-device
// settings/captions, distribute, schedule persistence, and Start/Stop run
// state are all real now (ported button-for-button from the reference app at
// C:\Users\Blue\Documents\Blue BKODE\BKode_tiktok_ADB) — see
// device-settings-store.ts and adb-post-api.ts. What's still NOT implemented
// is the actual on-device TikTok automation engine (Appium-driven tap-through
// posting/warmup/follow flows) — Start/Stop only flip a persisted run-state
// flag on the bridge; no real posting happens yet. That's the deliberately
// deferred next phase.

// Default text matches BKode_tiktok_ADB's own DEFAULT_CAPTIONS/DEFAULT_SEARCHES/DEFAULT_COMMENTS
// (ui/app.js) verbatim, per card label (แฮชแท็ก/คำค้นหา/คอมเมนต์) — not the reference's field
// names, since Blue Viral keeps its own F1/F2/Post column grouping for which field feeds what.
// Large rotation pool (200+ lines) per explicit user request — the Post caption now picks
// ONE random line from this pool per post (see bridge/adb-automation/flows/post-flow.mjs),
// so a big pool means captions vary post to post instead of repeating the same few hashtags.
const DEFAULT_F1_HASHTAG_LINES = [
  "#fyp", "#ข้อคิดชีวิต", "#แรงบันดาลใจ",
  "#foryou", "#foryoupage", "#fypage", "#fypシ", "#viral", "#viralvideo", "#trending", "#trend2026",
  "#explore", "#ExplorePage", "#reels", "#shorts", "#shortvideo", "#tiktok", "#tiktokthailand",
  "#tiktokviral", "#tiktoktrend", "#ยอดวิว", "#ดันขึ้นฟีด", "#ขึ้นฟีดหน่อย", "#คนดูใจดี", "#แชร์ต่อ",
  "#ข้อคิด", "#คิดบวก", "#กำลังใจ", "#ให้กำลังใจ", "#สู้ต่อไป", "#ไม่ยอมแพ้", "#พลังบวก", "#แรงใจ",
  "#มีความหวัง", "#เริ่มต้นใหม่", "#ชีวิตต้องสู้", "#สอนใจ", "#แง่คิดดีๆ", "#คำคมชีวิต", "#คำคมโดนใจ",
  "#ปลุกพลังใจ", "#ฮีลใจ", "#อบอุ่นหัวใจ", "#ประทับใจ", "#อิ่มใจ", "#ซึ้งใจ", "#น้ำตาไหล", "#สะเทือนใจ",
  "#เรื่องจริงสร้างแรงบันดาลใจ", "#แรงบันดาลใจในชีวิต", "#บทเรียนชีวิต", "#มุมมองชีวิต", "#ชีวิตดีขึ้น",
  "#เปลี่ยนความคิด", "#คิดได้ก็เปลี่ยนได้", "#อดทน", "#ความหวัง", "#กำลังใจดีๆ", "#สังคมดีๆ", "#โลกสวย",
  "#ทำดีได้ดี", "#ความดี", "#แบ่งปัน", "#ส่งต่อความดี", "#คนดี", "#น้ำใจ",
  "#เสียสละ", "#เสียสละเพื่อผู้อื่น", "#ความเสียสละ", "#วีรบุรุษ", "#ฮีโร่ตัวจริง", "#น้ำใจงาม",
  "#ช่วยเหลือ", "#จิตอาสา", "#เรื่องราวดีๆ", "#เรื่องเล่าดีๆ",
  "#เรื่องราวชีวิต", "#เรื่องจริง", "#สร้างแรงบันดาลใจ",
  "#เรื่องราวประทับใจ", "#คลิปประทับใจ", "#คลิปซึ้งๆ", "#คลิปให้กำลังใจ", "#คลิปสอนใจ", "#คลิปสั้น",
  "#สตอรี่ชีวิต", "#เรื่องเล่าจากใจ", "#บันทึกชีวิต", "#ชีวิตจริงยิ่งกว่านิยาย", "#เหตุการณ์จริง",
  "#เรื่องเล่าเช้านี้", "#เรื่องนี้ต้องดู", "#ดูจบต้องแชร์", "#อย่าเพิ่งเลื่อนผ่าน",
  "#ไทยแลนด์", "#คนไทย", "#เทรนด์ไทย", "#ทำคลิป", "#ครีเอเตอร์ไทย", "#คอนเทนต์ไทย", "#ดูให้จบ",
  "#กดไลค์", "#กดแชร์", "#ติดตามด้วยนะ", "#ฝากติดตาม", "#เพจดีๆ", "#เนื้อหาดีๆ", "#สาระดีๆ",
  "#ความรู้รอบตัว", "#เกร็ดความรู้", "#แง่คิดดีๆในชีวิต", "#ข้อคิดดีๆ", "#คำคม", "#คำคมสร้างแรงบันดาลใจ",
  "#ประโยคเด็ด", "#คำสอน", "#ธรรมะ", "#สติ", "#ปล่อยวาง", "#ใช้ชีวิต", "#ความสุข", "#มองโลกในแง่ดี",
  "#เข้าใจชีวิต", "#ทุกวันคือโอกาสใหม่",
  "#dailymotivation", "#motivation", "#inspiration", "#lifelesson", "#positivevibes", "#goodvibes",
  "#mentalhealth", "#selflove", "#neverstop", "#keepgoing", "#staystrong", "#bekind", "#kindness",
  "#humanity", "#realstory", "#truestory", "#emotional", "#heartwarming", "#mustwatch",
  "#watchtilend", "#spreadlove",
  "#ข้อคิดสั้นๆ", "#แรงบันดาลใจวันนี้", "#กำลังใจวันนี้", "#สู้ๆนะ", "#อย่าท้อ", "#ไม่มีอะไรได้มาง่ายๆ",
  "#ความพยายาม", "#ล้มแล้วลุก", "#เริ่มใหม่ได้เสมอ", "#ทุกอย่างมีเหตุผล", "#ชีวิตคือการเรียนรู้",
  "#โตขึ้นเข้าใจมากขึ้น", "#คนเราต้องสู้", "#ไม่ยอมแพ้ชีวิต", "#แค่ลองดู", "#เชื่อในตัวเอง",
  "#ทำวันนี้ให้ดีที่สุด", "#วันนี้ดีกว่าเมื่อวาน", "#พรุ่งนี้ต้องดีกว่านี้", "#ทุกก้าวมีความหมาย",
  "#ชีวิตมีค่า", "#คุณค่าในตัวเอง", "#รักตัวเอง", "#ดูแลใจตัวเอง", "#ใจดีกับตัวเอง", "#ทุกคนมีเรื่องราว",
  "#เบื้องหลังรอยยิ้ม", "#ไม่มีใครสมบูรณ์แบบ", "#เข้มแข็ง", "#อดทนไว้นะ", "#สู้เพื่อฝัน",
  // Per explicit user feedback: no hashtag may name a specific profession or narrow topic
  // (the old catalog had a whole vet/pet cluster, plus job-themed tags like "#อาชีพสุจริต") —
  // every line here has to stay usable for ANY video, not just one kind of story.
  "#อบอุ่นใจ", "#ทำให้ยิ้ม", "#พลังใจ", "#เรื่องเล่าวันนี้", "#ชีวิตต้องมีหวัง", "#สังคมน่าอยู่",
  "#โลกนี้ยังมีคนดี", "#แชร์ให้กำลังใจ", "#คลิปดีๆบอกต่อ", "#เห็นแล้วอบอุ่นใจ", "#สะกิดใจ", "#ปันยิ้ม",
  "#แรงบันดาลใจดีๆ", "#เพื่อสังคม", "#ทุกชีวิตมีค่า", "#มองบวก", "#ใจฟู", "#น่าประทับใจ",
  "#แรงใจให้กัน", "#คนไทยใจดี", "#ความรู้สึกดีๆ", "#ทุกวันมีความหมาย", "#viral2026", "#tiktokthai",
  "#reelsthailand",
];
const DEFAULT_F2_SEARCH_LINES = ["เพื่อนช่วยเพื่อน", "ติดตามมาติดตามกลับ"];
const DEFAULT_POST_COMMENT_LINES = [
  "ฝากเอ็นดูเค้าด้วยน๊า", "แวะมาหาเค้าบ้างน๊า", "ขอฝากตัวด้วยค่าา", "ฝากมุมเล็กๆของเค้าด้วยน๊า",
  "เค้ายังมือใหม่อยู่เลย", "แวะมาทักเค้าได้น๊า", "ขอพื้นที่นิดนึงน๊าา", "ฝากเค้าไว้ในอ้อมใจด้วยค่า",
  "มาส่งกำลังใจให้ทุกคนค่า", "ขอฝากผลงานเล็กๆด้วยน๊า",
];

type BridgeDevice = { serial: string; state: "device" | "unauthorized" | "offline"; model: string | null };
// career comes from the Device Manager registry and decides which clips this device is
// given when work is distributed.
type DeviceRow = BridgeDevice & { selected: boolean; career: string; gender: string };
// Port of BKode_tiktok_ADB's schedule row model: a schedule entry is only date+time. Which
// video and which device post at that time are NOT per-row choices — they come from the
// page's own device selection (currentDeviceSerial) and the Settings modal's media order
// (selectedMediaOrder, zipped positionally against these rows, same as the reference's
// finalTimes/selectedMediaOrder pairing in savePostSchedule()). The row only ever DISPLAYS
// that resolved video/device as a read-only summary.
// Replaces window.confirm() — see ConfirmModal in ../shared-modals.
type PendingConfirm = {
  title: string;
  message: string;
  confirmLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
};
type ScheduleItem = {
  id: string;
  date: string;
  time: string;
};

function todayIso() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function makeId() {
  return `id_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

// The "แฮชแท็ก" pool feeds Post's caption, which only ever posts up to 5 random lines from it
// (see bridge/adb-automation/flows/post-flow.mjs's pickLines) — per explicit user feedback,
// the textbox itself should reflect that cap too, not the full ~200-line catalog behind
// "ใช้ค่าเริ่มต้น"/"เพิ่มทั้งหมด". Sample 5 random lines from the catalog instead of dumping
// the whole thing in, so what's visible always matches what's actually usable per post.
function sampleLines(lines: string[], count: number) {
  const shuffled = [...lines].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, shuffled.length));
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return <span className={styles.switch}>
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    <span className={styles.switchTrack}><span className={styles.switchThumb} /></span>
  </span>;
}

type FlowColumnProps = {
  presetTitle: string;
  presetIcon: React.ReactNode;
  flowLabel: "F1" | "F2";
  flowDotClass: string;
  enabled: boolean;
  onToggleEnabled: (next: boolean) => void;
  text: string;
  onTextChange: (next: string) => void;
  textPlaceholder: string;
  onUseDefault: () => void;
  onAddAll: () => void;
  onApplyAll: () => void;
  addCountLabel: string;
  leadingField?: { label: string; value: number; onChange: (next: number) => void };
  addCount: number;
  onAddCountChange: (next: number) => void;
  repeat: number;
  onRepeatChange: (next: number) => void;
  cooldown: number;
  onCooldownChange: (next: number) => void;
  warmupFeed: number | "";
  onWarmupFeedChange: (next: number | "") => void;
  minWatch: number;
  onMinWatchChange: (next: number) => void;
  maxWatch: number;
  onMaxWatchChange: (next: number) => void;
};

function FlowColumn(props: FlowColumnProps) {
  const f = props.flowLabel;
  return (
    <section className={`${styles.card} ${props.enabled ? "" : styles.disabled}`}>
      <div className={styles.presetHead}>
        <span className={styles.presetTitle}>{props.presetIcon}{props.presetTitle}</span>
        <div className={styles.presetBtns}>
          <button type="button" className={`${styles.miniBtn} ${styles.pillBtn}`} onClick={props.onAddAll}>เพิ่มทั้งหมด</button>
          <button type="button" className={styles.iconBtn} title="ใช้ค่าเริ่มต้น" onClick={props.onUseDefault}><Download /></button>
        </div>
      </div>
      <textarea
        className={styles.textarea}
        placeholder={props.textPlaceholder}
        value={props.text}
        onChange={(e) => props.onTextChange(e.target.value)}
      />
      <div className={styles.flowHead}>
        <span className={`${styles.flowDot} ${props.flowDotClass}`} />
        <strong>{f}</strong>
        <label className={styles.flowSwitch}>
          <span>เปิด</span>
          <Toggle checked={props.enabled} onChange={props.onToggleEnabled} />
        </label>
        <button type="button" className={`${styles.miniBtn} ${styles.applyBtn}`} onClick={props.onApplyAll}>Apply All</button>
      </div>
      <div className={styles.cardBody}>
        {props.leadingField ? (
          <>
            <div className={styles.grid2}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{props.leadingField.label}</span>
                <input
                  type="number" min={0} value={props.leadingField.value}
                  onChange={(e) => props.leadingField!.onChange(Number(e.target.value))}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{props.addCountLabel}</span>
                <input type="number" min={0} value={props.addCount} onChange={(e) => props.onAddCountChange(Number(e.target.value))} />
              </label>
            </div>
            <div className={styles.grid2}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>ทำซ้ำ {f}</span>
                <input type="number" min={0} value={props.repeat} onChange={(e) => props.onRepeatChange(Number(e.target.value))} />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>พักรอบหลัง {f} (นาที)</span>
                <input type="number" min={0} value={props.cooldown} onChange={(e) => props.onCooldownChange(Number(e.target.value))} />
              </label>
            </div>
          </>
        ) : (
          <>
            <div className={styles.grid2}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{props.addCountLabel}</span>
                <input type="number" min={0} value={props.addCount} onChange={(e) => props.onAddCountChange(Number(e.target.value))} />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>ทำซ้ำ {f}</span>
                <input type="number" min={0} value={props.repeat} onChange={(e) => props.onRepeatChange(Number(e.target.value))} />
              </label>
            </div>
            <label className={`${styles.field} ${styles.fieldHalf}`}>
              <span className={styles.fieldLabel}>พักรอบหลัง {f} (นาที)</span>
              <input type="number" min={0} value={props.cooldown} onChange={(e) => props.onCooldownChange(Number(e.target.value))} />
            </label>
          </>
        )}
        <div className={styles.warmup}>
          <div className={styles.warmupHead}><Flame /><strong>Warmup {f}</strong></div>
          <label className={`${styles.field} ${styles.fieldHalf}`}>
            <span className={styles.fieldLabel}>Warmup feed {f} (นาที)</span>
            <input
              type="number"
              min={0}
              value={props.warmupFeed}
              onChange={(e) => props.onWarmupFeedChange(e.target.value === "" ? "" : Number(e.target.value))}
            />
          </label>
          <div className={styles.grid2} style={{ marginBottom: 0 }}>
            <label className={styles.field} style={{ marginBottom: 0 }}>
              <span className={styles.fieldLabel}>Min watch {f} (วินาที)</span>
              <input type="number" min={0} value={props.minWatch} onChange={(e) => props.onMinWatchChange(Number(e.target.value))} />
            </label>
            <label className={styles.field} style={{ marginBottom: 0 }}>
              <span className={styles.fieldLabel}>Max watch {f} (วินาที)</span>
              <input type="number" min={0} value={props.maxWatch} onChange={(e) => props.onMaxWatchChange(Number(e.target.value))} />
            </label>
          </div>
        </div>
      </div>
    </section>
  );
}

export default function TikTokAdbClient() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [timePickerOpenFor, setTimePickerOpenFor] = useState<string | null>(null);
  const [settingsDevicePickerOpen, setSettingsDevicePickerOpen] = useState(false);

  const [devices, setDevices] = useState<DeviceRow[]>([]);
  // Serial of the device being configured. null until the user picks one, which falls back to
  // the first device so the editors always have a concrete target.
  const [activeSerial, setActiveSerial] = useState<string | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<"checking" | "connected" | "offline">("checking");

  // One selected device keeps its own settings. Selecting every device switches the page to
  // shared-settings mode: the visible F1/F2/Warmup/text values are the single source used by
  // every device, so Start All cannot silently revive older per-device values.
  const [settings, setSettings] = useState<DeviceSettings>(DEFAULT_DEVICE_SETTINGS);
  const [f1Hashtags, setF1Hashtags] = useState("");
  const [f2Searches, setF2Searches] = useState("");
  const [postComments, setPostComments] = useState("");
  const [schedule, setSchedule] = useState<ScheduleItem[]>([]);
  // For the read-only "which video/device is this row about to post" summary — mirrors the
  // Settings modal's own selectedMediaOrder (an ordered list of Result ids) plus their titles,
  // fetched here too since the row summary needs to render outside that modal.
  const [scheduleMediaOrder, setScheduleMediaOrder] = useState<string[]>([]);
  const [resultTitleById, setResultTitleById] = useState<Record<string, string>>({});
  const [runStates, setRunStates] = useState<Record<string, boolean>>({});
  const [startAllBusy, setStartAllBusy] = useState(false);
  const [stopAllBusy, setStopAllBusy] = useState(false);
  const [scheduleSaving, setScheduleSaving] = useState(false);

  // Seeded from the cross-navigation store, not [] - see run-session-store.ts. Lazy initialiser
  // so the read happens once on mount rather than on every render.
  const [logLines, setLogLines] = useState<string[]>(() => readRunSession().logLines);
  const clearedLogRef = useRef<string[]>([]);

  // Mirror every change back out, so leaving the page mid-run keeps the log.
  useEffect(() => { saveLogLines(logLines); }, [logLines]);

  function pushLog(message: string) {
    const stamp = new Date().toLocaleTimeString("th-TH", { hour12: false });
    setLogLines((prev) => prependRollingLogLines(prev, [`[${stamp}] ${message}`]));
  }
  function clearLog() {
    clearedLogRef.current = logLines;
    setLogLines([]);
  }
  function restoreLog() {
    if (!clearedLogRef.current.length) return;
    setLogLines((prev) => [...prev, ...clearedLogRef.current].slice(0, 500));
    clearedLogRef.current = [];
  }

  const selectedDevices = devices.filter((d) => d.selected);
  // Which device the F1/F2/Post editors and Settings are editing. Kept SEPARATE from the
  // checkbox selection: ticking a box only adds a device to the set Start/Stop/กระจายงาน act
  // on, while clicking a chip's body switches which device you are configuring. They used to
  // be the same thing (currentDeviceSerial was selectedDevices[0]), so ticking a second box to
  // start two devices also silently changed which device the editors were writing to.
  const activeDeviceSerial = (activeSerial && devices.some((d) => d.serial === activeSerial))
    ? activeSerial
    : (devices[0]?.serial ?? null);
  const allDevicesSelected = devices.length > 0 && selectedDevices.length === devices.length;
  const hasSelectedDevice = selectedDevices.length > 0;
  const settingsDeviceLabel = hasSelectedDevice
    ? selectedDevices.map((d) => d.model || d.serial).join(", ")
    : "ยังไม่ได้เลือก Device";
  // Backs the F1/F2/Post fields and the Settings modal's Delay tab + media selection.
  const currentDeviceSerial = activeDeviceSerial;
  const knownDeviceSerials = devices.map((d) => d.serial);

  /* eslint-disable react-hooks/set-state-in-effect -- switching devices hydrates React fields from the per-device localStorage record */
  useEffect(() => {
    // Loading this device's saved settings/text on switch is exactly the "synchronize with
    // an external system" case the lint rule expects an escape hatch for — localStorage,
    // not React state, is the source of truth here.
    if (!currentDeviceSerial) {
      setSettings(DEFAULT_DEVICE_SETTINGS);
      setF1Hashtags("");
      setF2Searches("");
      setPostComments("");
      return;
    }
    const savedSettings = readDeviceSettings(currentDeviceSerial);
    const savedHashtags = readDeviceText("caption", currentDeviceSerial);
    const savedSearches = readDeviceText("search", currentDeviceSerial);
    const savedComments = readDeviceText("comment", currentDeviceSerial);
    const initialHashtags = savedHashtags || sampleLines(DEFAULT_F1_HASHTAG_LINES, 5).join("\n");
    const initialSearches = savedSearches || sampleLines(DEFAULT_F2_SEARCH_LINES, 2).join("\n");
    const initialComments = savedComments || sampleLines(DEFAULT_POST_COMMENT_LINES, 5).join("\n");
    if (!savedHashtags) writeDeviceText("caption", currentDeviceSerial, initialHashtags);
    if (!savedSearches) writeDeviceText("search", currentDeviceSerial, initialSearches);
    if (!savedComments) writeDeviceText("comment", currentDeviceSerial, initialComments);
    setSettings(savedSettings);
    setF1Hashtags(initialHashtags);
    setF2Searches(initialSearches);
    setPostComments(initialComments);
  }, [currentDeviceSerial]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Refreshes the schedule-row video/device summary source: selectedMediaOrder comes from
  // this device's saved schedule (the same value the Settings modal's media-selection grid
  // writes to), titles come from Results. Re-fetches on device switch and whenever Settings
  // closes, since that's the only place selectedMediaOrder can change.
  useEffect(() => {
    if (!currentDeviceSerial || settingsOpen) return;
    let cancelled = false;
    fetchSchedule(currentDeviceSerial).then((s) => { if (!cancelled) setScheduleMediaOrder(s?.selectedMediaOrder || []); });
    fetch("/api/results", { cache: "no-store" })
      .then((res) => res.json())
      .then((payload: { ok?: boolean; data?: { results?: { id: string; projectTitle: string }[] } }) => {
        if (cancelled || !payload.ok) return;
        const map: Record<string, string> = {};
        for (const row of payload.data?.results || []) map[row.id] = row.projectTitle;
        setResultTitleById(map);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [currentDeviceSerial, settingsOpen]);

  // Per explicit user request: schedule rows auto-match the number of files picked in
  // Settings' "ไฟล์ที่จะโพสต์" list, one row per file, in the SAME order (row i <-> file i,
  // via scheduleMediaOrder[i] — never random). Only reconciles the COUNT (appends default
  // rows or trims from the tail) so existing rows' hand-edited date/time survive; skipped
  // entirely when no files are manually picked (shuffle_per_cycle mode has no count to match,
  // and forcing schedule to empty there would wipe a manually-built schedule).
  useEffect(() => {
    if (!scheduleMediaOrder.length) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSchedule((prev) => {
      if (prev.length === scheduleMediaOrder.length) return prev;
      if (prev.length < scheduleMediaOrder.length) {
        const additions = Array.from(
          { length: scheduleMediaOrder.length - prev.length },
          () => ({ id: makeId(), date: todayIso(), time: "09:00" }),
        );
        return [...prev, ...additions];
      }
      return prev.slice(0, scheduleMediaOrder.length);
    });
  }, [scheduleMediaOrder]);

  // Polls both logs AND authoritative backend run state. A fire-and-forget run can finish or
  // fail between requests; keeping only the optimistic local `true` left the button stuck on
  // Stop until the user manually stopped an already-dead job.
  // Use a concrete log-entry cursor, not lines.length. The Bridge keeps a ring buffer, so its
  // length stops increasing at the cap even while new entries continue replacing old ones.
  const [initialRunSession] = useState(readRunSession);
  const seenLogCursors = useRef<Record<string, string>>(initialRunSession.seenCursors);
  const legacySeenLogCounts = useRef<Record<string, number>>(initialRunSession.seenCounts);
  useEffect(() => {
    const runningSerials = Object.entries(runStates).filter(([, running]) => running).map(([serial]) => serial);
    if (!runningSerials.length) return;
    let cancelled = false;
    const poll = () => {
      for (const serial of runningSerials) {
        Promise.all([fetchDeviceLogs(serial), fetchDeviceStatus(serial)]).then(([lines, status]) => {
          if (cancelled) return;
          const { fresh, nextCursor } = selectFreshDeviceLogs(
            lines,
            seenLogCursors.current[serial],
            legacySeenLogCounts.current[serial] || 0,
          );
          if (nextCursor && nextCursor !== seenLogCursors.current[serial]) {
            seenLogCursors.current[serial] = nextCursor;
            delete legacySeenLogCounts.current[serial];
            saveSeenCursors(seenLogCursors.current);
          }
          if (fresh.length) {
            const stamp = new Date().toLocaleTimeString("th-TH", { hour12: false });
            const formatted = fresh.map((line) => `[${stamp}] [${serial}] ${line.message}`);
            setLogLines((prev) => prependRollingLogLines(prev, formatted));
          }
          if (!status.running) {
            setRunStates((prev) => (prev[serial] ? { ...prev, [serial]: false } : prev));
          }
        }).catch(() => {});
      }
    };
    poll();
    const timer = window.setInterval(poll, 1_000);
    return () => { cancelled = true; window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(runStates)]);

  function updateSettings(patch: Partial<DeviceSettings>) {
    setSettings((prev) => ({ ...prev, ...patch }));
    const targets = allDevicesSelected ? knownDeviceSerials : (currentDeviceSerial ? [currentDeviceSerial] : []);
    for (const serial of targets) writeDeviceSettings(serial, patch);
  }
  function updateF1Hashtags(value: string) {
    setF1Hashtags(value);
    const targets = allDevicesSelected ? knownDeviceSerials : (currentDeviceSerial ? [currentDeviceSerial] : []);
    for (const serial of targets) writeDeviceText("caption", serial, value);
    updateSettings({ useDefaultHashtagPool: false });
  }
  function updateF2Searches(value: string) {
    setF2Searches(value);
    const targets = allDevicesSelected ? knownDeviceSerials : (currentDeviceSerial ? [currentDeviceSerial] : []);
    for (const serial of targets) writeDeviceText("search", serial, value);
  }
  function updatePostComments(value: string) {
    setPostComments(value);
    const targets = allDevicesSelected ? knownDeviceSerials : (currentDeviceSerial ? [currentDeviceSerial] : []);
    for (const serial of targets) writeDeviceText("comment", serial, value);
  }

  // Port of addPresetToAllDevices — appends dedup'd preset lines to every known device's
  // saved text, not just the current one.
  function addPresetToAll(kind: "caption" | "search" | "comment", lines: string[], label: string) {
    const touched = appendPresetToAllDevices(kind, knownDeviceSerials, lines);
    if (currentDeviceSerial) {
      if (kind === "caption") setF1Hashtags(readDeviceText("caption", currentDeviceSerial));
      if (kind === "search") setF2Searches(readDeviceText("search", currentDeviceSerial));
      if (kind === "comment") setPostComments(readDeviceText("comment", currentDeviceSerial));
    }
    if (kind === "caption") {
      for (const serial of knownDeviceSerials) writeDeviceSettings(serial, { useDefaultHashtagPool: true });
      setSettings((current) => ({ ...current, useDefaultHashtagPool: true }));
    }
    pushLog(`${label}: เพิ่มค่าเริ่มต้นแล้ว ${touched} เครื่อง`);
  }

  // Port of applyAllFlow1/applyAllFlow2 — copies the current device's field values into
  // every known device's local settings storage (client-only, no backend call).
  function applyAllFlow(fields: Partial<DeviceSettings>, label: string) {
    if (!currentDeviceSerial) { pushLog(`${label}: กรุณาเลือก Device ก่อน`); return; }
    for (const serial of knownDeviceSerials) writeDeviceSettings(serial, fields);
    pushLog(`${label} → คัดลอกค่าไปแล้ว ${knownDeviceSerials.length} เครื่อง`);
  }

  // Port of applyAllPost — copies the current device's schedule (times/media/caption/etc)
  // to every known device via the bridge's post-schedule endpoint.
  async function applyAllPost() {
    if (!currentDeviceSerial) { pushLog("Post Apply All: กรุณาเลือก Device ก่อน"); return; }
    try {
      const current = await fetchSchedule(currentDeviceSerial);
      const patch = {
        enabled: settings.postEnabled,
        captionText: postComments,
        times: current?.times || [],
        mediaType: current?.mediaType || "auto",
        selectionMode: current?.selectionMode || "shuffle_per_cycle",
        selectedMediaOrder: current?.selectedMediaOrder || [],
        manualOrderLimit: current?.manualOrderLimit ?? 0,
        stopWhenManualOrderDone: current?.stopWhenManualOrderDone ?? true,
        postReturnToNormalLoop: current?.postReturnToNormalLoop ?? true,
        postReturnWaitMs: current?.postReturnWaitMs ?? 0,
      };
      let success = 0;
      let failed = 0;
      for (const serial of knownDeviceSerials) {
        try { await saveSchedule(serial, patch); success += 1; } catch { failed += 1; }
      }
      pushLog(failed ? `Post Apply All: สำเร็จ ${success} | พลาด ${failed}` : `Post Apply All → คัดลอกค่าไปแล้ว ${success} เครื่อง`);
    } catch {
      pushLog("Post Apply All ไม่สำเร็จ");
    }
  }

  // Port of savePostSchedule — a schedule belongs to ONE device (currentDeviceSerial), like
  // the reference; use "Apply All" (applyAllPost above) to copy it to every other device.
  async function saveScheduleToBackend() {
    if (!currentDeviceSerial) { pushLog("บันทึกตารางเวลา: กรุณาเลือก Device ก่อน"); return; }
    setScheduleSaving(true);
    try {
      const times = schedule.map((row) => `${row.date}T${row.time}`);
      await saveSchedule(currentDeviceSerial, { enabled: true, times });
      const label = devices.find((d) => d.serial === currentDeviceSerial)?.model || currentDeviceSerial;
      pushLog(`บันทึกตารางเวลา (${schedule.length} รายการ) → ${label}`);
    } catch {
      pushLog("บันทึกตารางเวลา: ไม่สำเร็จ");
    } finally {
      setScheduleSaving(false);
    }
  }

  // Reads THAT device's own saved settings/text pools fresh from localStorage — start()/
  // startAll() may run for a device that isn't the "current" one (whose values live in
  // React state), so this can't just reuse `settings`/`f1Hashtags` etc.
  function buildRunPayload(serial: string, useVisibleValues = false) {
    // "เลือกทั้งหมด" deliberately ignores old per-device records and sends the exact values
    // currently visible on the page to every worker in the batch.
    const isCurrentDevice = useVisibleValues || allDevicesSelected || serial === currentDeviceSerial;
    const deviceSettings = isCurrentDevice ? settings : readDeviceSettings(serial);
    const visibleCaptionText = isCurrentDevice ? f1Hashtags : readDeviceText("caption", serial);
    return {
      settings: deviceSettings as unknown as Record<string, unknown>,
      // The textbox is a five-tag preview. When it still represents the system default,
      // send the full catalog so postFlow can draw a fresh five-tag set for every video.
      // A manually edited textbox remains authoritative and is sent exactly as entered.
      captionPoolText: deviceSettings.useDefaultHashtagPool ? DEFAULT_F1_HASHTAG_LINES.join("\n") : visibleCaptionText,
      searchPoolText: isCurrentDevice ? f2Searches : readDeviceText("search", serial),
      commentPoolText: isCurrentDevice ? postComments : readDeviceText("comment", serial),
    };
  }

  async function start(serial: string) {
    try {
      const isSelected = selectedDevices.some((device) => device.serial === serial);
      if (!isSelected) toggleDevice(serial, true);
      await runDevice(serial, buildRunPayload(serial, true));
      setRunStates((prev) => ({ ...prev, [serial]: true }));
      pushLog(`เริ่มงาน — ${serial}`);
    } catch (reason) {
      pushLog(`เริ่มงานไม่สำเร็จ — ${reason instanceof Error ? reason.message : "unknown"}`);
    }
  }
  async function stop(serial: string) {
    try {
      await stopDevice(serial);
      setRunStates((prev) => ({ ...prev, [serial]: false }));
      pushLog(`หยุดงาน — ${serial}`);
    } catch (reason) {
      pushLog(`หยุดงานไม่สำเร็จ — ${reason instanceof Error ? reason.message : "unknown"}`);
    }
  }
  async function startAll() {
    // Honours the checkbox selection, matching Stop ทั้งหมด: tick some devices and Start acts
    // on exactly those; tick none and it falls back to every online device, which is what the
    // button says when nothing is chosen. This is safe now that ticking a box no longer also
    // changes which device the editors are pointed at - the two were the same thing before,
    // so scoping Start to the selection would have started only the current device.
    const scope = selectedDevices.length ? selectedDevices : devices;
    const onlineDevices = scope.filter((device) => device.state === "device");
    if (!onlineDevices.length) {
      pushLog(selectedDevices.length
        ? "Start ทั้งหมด: เครื่องที่เลือกไม่มีเครื่องไหนออนไลน์"
        : "Start ทั้งหมด: ไม่พบ Device ที่ออนไลน์");
      return;
    }
    const alreadyRunning = onlineDevices.filter((device) => runStates[device.serial]);
    const targets = onlineDevices.filter((device) => !runStates[device.serial]);
    if (!targets.length) {
      pushLog(`Start ทั้งหมด: ทั้ง ${alreadyRunning.length} เครื่องกำลัง Running อยู่แล้ว`);
      return;
    }
    setStartAllBusy(true);
    let results: Awaited<ReturnType<typeof runAllDevices>> = [];
    try {
      // One batch request avoids the browser's per-host connection limit when 100+ devices
      // are enabled. The Bridge validates every live ADB serial and registers all workers.
      results = await runAllDevices(targets.map((device) => ({
        deviceId: device.serial,
        payload: buildRunPayload(device.serial),
      })));
      const runningSerials = results.flatMap((result) =>
        result.status === "started" || result.status === "already-running" ? [result.deviceId] : []);
      if (runningSerials.length) {
        setRunStates((prev) => Object.fromEntries([
          ...Object.entries(prev),
          ...runningSerials.map((serial) => [serial, true]),
        ]));
      }
      results.forEach((result) => {
        if (result.status === "failed") {
          pushLog(`Start ไม่สำเร็จ — ${result.deviceId}: ${result.error || "unknown"}`);
        }
      });
    } catch (reason) {
      pushLog(`Start ทั้งหมดไม่สำเร็จ — ${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setStartAllBusy(false);
    }
    const startedCount = results.filter((result) => result.status === "started").length;
    const bridgeAlreadyRunning = results.filter((result) => result.status === "already-running").length;
    const failedCount = results.filter((result) => result.status === "failed").length;
    const totalAlreadyRunning = alreadyRunning.length + bridgeAlreadyRunning;
    const scopeText = selectedDevices.length ? " (เฉพาะที่เลือก)" : "";
    pushLog(`Start ทั้งหมด${scopeText}: เริ่ม ${startedCount}/${onlineDevices.length} เครื่อง${totalAlreadyRunning ? ` · Running อยู่แล้ว ${totalAlreadyRunning}` : ""}${failedCount ? ` · ล้มเหลว ${failedCount}` : ""}`);
  }
  function stopAll() {
    if (!selectedDevices.length) { pushLog("Stop ทั้งหมด: ไม่มี Device ที่เลือก"); return; }
    setPendingConfirm({
      title: "หยุดทุกเครื่อง",
      message: "ระบบจะหยุดงานที่กำลังรันในทุกเครื่องที่เลือกไว้",
      confirmLabel: "หยุดทั้งหมด",
      tone: "danger",
      onConfirm: doStopAll,
    });
  }
  async function doStopAll() {
    setStopAllBusy(true);
    try {
      await stopAllDevices(selectedDevices.map((device) => device.serial));
      setRunStates((prev) => {
        const next = { ...prev };
        for (const device of selectedDevices) next[device.serial] = false;
        return next;
      });
      pushLog(`ส่งคำสั่งหยุด ${selectedDevices.length} เครื่องแล้ว`);
    } catch {
      pushLog("หยุดทั้งหมดไม่สำเร็จ");
    } finally {
      setStopAllBusy(false);
    }
  }

  async function refreshDevices() {
    setBridgeStatus("checking");
    try {
      const res = await localAdbBridgeFetch("/devices", { signal: AbortSignal.timeout(4000) });
      const data: { ok: boolean; devices?: BridgeDevice[]; error?: string } = await res.json();
      if (!data.ok || !data.devices) {
        setBridgeStatus("offline");
        pushLog(`ADB Bridge: ${data.error || "ไม่สามารถอ่านรายชื่ออุปกรณ์ได้"}`);
        return;
      }
      setBridgeStatus("connected");
      // shownOnPost / orderNumber / nickname all come from the Bridge-side registry, so it has to
      // be loaded before the filter below - an empty cache would hide every authorized device.
      await hydrateDeviceRegistry();
      // Device Manager's shownOnPost flag decides which live-scanned devices actually appear
      // here at all; its nickname (if set) overrides the raw ADB model string for display.
      const visible = data.devices
        .filter((d) => readDeviceRegistry(d.serial).shownOnPost)
        .sort((left, right) => (
          (readDeviceRegistry(left.serial).orderNumber ?? Number.MAX_SAFE_INTEGER)
          - (readDeviceRegistry(right.serial).orderNumber ?? Number.MAX_SAFE_INTEGER)
        ));
      setDevices((prev) =>
        visible.map((d) => {
          const registry = readDeviceRegistry(d.serial);
          return {
            ...d,
            model: registry.nickname || d.model,
            career: registry.career,
            gender: registry.gender,
            selected: prev.find((p) => p.serial === d.serial)?.selected ?? false,
          };
        })
      );
      pushLog(`สแกนอุปกรณ์ ADB สำเร็จ — พบ ${data.devices.length} เครื่อง (แสดง ${visible.length} เครื่อง)`);
    } catch {
      setBridgeStatus("offline");
      pushLog("เชื่อมต่อ ADB Bridge ไม่ได้ — รัน `npm run dev:adb-bridge` แล้วหรือยัง?");
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rehydrate which devices are ACTUALLY running, from the Bridge, whenever the device list
  // arrives. runStates was previously written only by the Start/Stop handlers, so after
  // navigating away and back it was {} even with a run still in progress: the log poller below
  // exits early when nothing is marked running, so it never restarted (log panel stayed frozen)
  // and the button read "Start" for a device that was mid-run - pressing it would have queued a
  // second run on the same device. The Bridge is the authority on this, so ask it.
  useEffect(() => {
    if (!knownDeviceSerials.length) return;
    let cancelled = false;
    Promise.all(knownDeviceSerials.map((serial) => fetchDeviceStatus(serial)
      .then((status) => [serial, status.running] as const)
      .catch(() => [serial, false] as const)))
      .then((entries) => {
        if (cancelled) return;
        setRunStates((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const [serial, running] of entries) {
            if (Boolean(next[serial]) === running) continue;
            next[serial] = running;
            changed = true;
          }
          return changed ? next : prev;
        });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knownDeviceSerials.join(",")]);

  function toggleDevice(serial: string, selected: boolean) {
    setDevices((prev) => prev.map((d) => (d.serial === serial ? { ...d, selected } : d)));
  }
  function selectAllDevices() {
    // Snapshot the page's complete visible configuration into every device immediately.
    // Subsequent edits stay synchronized through updateSettings/update*Text above.
    const sourceSerial = currentDeviceSerial || knownDeviceSerials[0] || null;
    const sharedSettings = currentDeviceSerial ? settings : readDeviceSettings(sourceSerial);
    const sharedHashtags = currentDeviceSerial
      ? f1Hashtags
      : (readDeviceText("caption", sourceSerial) || sampleLines(DEFAULT_F1_HASHTAG_LINES, 5).join("\n"));
    const sharedSearches = currentDeviceSerial
      ? f2Searches
      : (readDeviceText("search", sourceSerial) || sampleLines(DEFAULT_F2_SEARCH_LINES, 2).join("\n"));
    const sharedComments = currentDeviceSerial
      ? postComments
      : (readDeviceText("comment", sourceSerial) || sampleLines(DEFAULT_POST_COMMENT_LINES, 5).join("\n"));
    for (const serial of knownDeviceSerials) {
      writeDeviceSettings(serial, sharedSettings);
      writeDeviceText("caption", serial, sharedHashtags);
      writeDeviceText("search", serial, sharedSearches);
      writeDeviceText("comment", serial, sharedComments);
    }
    setSettings(sharedSettings);
    setF1Hashtags(sharedHashtags);
    setF2Searches(sharedSearches);
    setPostComments(sharedComments);
    setDevices((prev) => prev.map((d) => ({ ...d, selected: true })));
    pushLog(`เลือกทั้งหมด: ใช้ค่า F1/F2/Warmup ชุดเดียวกับหน้าปัจจุบัน ${knownDeviceSerials.length} เครื่อง`);
  }
  function clearDeviceSelection() {
    setDevices((prev) => prev.map((d) => ({ ...d, selected: false })));
  }

  function addScheduleRow() {
    setSchedule((prev) => [...prev, { id: makeId(), date: todayIso(), time: "09:00" }]);
  }
  function removeScheduleRow(id: string) {
    setSchedule((prev) => prev.filter((s) => s.id !== id));
  }
  function updateScheduleRow(id: string, patch: Partial<ScheduleItem>) {
    setSchedule((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }

  return (
    <>
    <AppShell active="tiktok-adb">
      <div className={styles.page}>
        <header className={styles.header}>
          <div>
            <h1><Smartphone />โพสต์ TikTok ADB</h1>
            <p>F1 เอนเกจเมนต์ · F2 ค้นหา/แอดเพื่อน · Post ตารางเวลา — ทั้งหมดอยู่ในหน้าเดียว</p>
          </div>
          <div className={styles.actions}>
            <button type="button" className={`${styles.btn} ${styles.btnDanger}`} disabled={stopAllBusy} onClick={stopAll}>
              <Square />{stopAllBusy ? "กำลังหยุด..." : "Stop ทั้งหมด"}
            </button>
            <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={startAllBusy} onClick={startAll}>
              <Play />{startAllBusy ? "กำลังเริ่ม..." : "Start ทั้งหมด"}
            </button>
            <span className={styles.divider} />
            <label className={styles.randomToggle}>
              <Shuffle size={14} />
              Random
              <Toggle checked={settings.randomOn} onChange={(v) => { updateSettings({ randomOn: v }); pushLog(`Random: ${v ? "เปิด" : "ปิด"}`); }} />
            </label>
            <button type="button" className={styles.btn} onClick={() => { setSettingsOpen(true); pushLog("เปิด Settings modal"); }}>
              <Settings />Settings
            </button>
            <button type="button" className={styles.btn} onClick={refreshDevices}>
              <RefreshCw />Refresh
            </button>
          </div>
        </header>

        {bridgeStatus === "offline" && (
          <div className={styles.bridgeWarning}>
            <Plug />
            ไม่ได้เชื่อมต่อ ADB Bridge — รัน <code>npm run dev:adb-bridge</code> แล้วกด Refresh
          </div>
        )}

        <section className={styles.deviceBar}>
          <span className={styles.deviceBarLabel}>อุปกรณ์:</span>
          <div className={styles.chips}>
            {devices.length === 0 && (
              <span className={styles.chipsEmpty}>
                {bridgeStatus === "checking" ? "กำลังสแกนอุปกรณ์..." : "ไม่พบอุปกรณ์ — เชื่อม USB แล้วเปิด USB debugging"}
              </span>
            )}
            {devices.map((device) => (
              <div key={device.serial} className={`${styles.chip} ${device.state === "device" ? styles.online : styles.offline} ${device.serial === currentDeviceSerial ? styles.chipActive : ""}`}>
                {/* Two separate controls on purpose. The checkbox is the ONLY thing that
                    selects: Start/Stop ทั้งหมด and กระจายงาน act on ticked devices. Clicking
                    the name switches which device the editors below are configuring and does
                    not tick anything - previously the whole chip was one <label>, so aiming
                    for the name toggled the selection instead. */}
                <label className={styles.chipCheck} title="เลือกเครื่องนี้ (Start / Stop / กระจายงาน)">
                  <input
                    type="checkbox"
                    checked={device.selected}
                    aria-label={`เลือก ${device.model || device.serial}`}
                    onChange={(e) => toggleDevice(device.serial, e.target.checked)}
                  />
                </label>
                <button
                  type="button"
                  className={styles.chipBody}
                  aria-pressed={device.serial === currentDeviceSerial}
                  title="ตั้งค่าเครื่องนี้"
                  onClick={() => { setActiveSerial(device.serial); pushLog(`ตั้งค่าเครื่อง: ${device.model || device.serial}`); }}
                >
                  <span className={styles.chipDot} />
                  <span className={styles.chipName}>{device.model || device.serial}</span>
                  {runStates[device.serial] && <span className={styles.chipRunning}>Running</span>}
                </button>
                <button
                  type="button"
                  className={`${styles.chipMini} ${runStates[device.serial] ? styles.stop : styles.start}`}
                  title={runStates[device.serial] ? "หยุดเครื่องนี้" : "เริ่มเครื่องนี้"}
                  onClick={() => (runStates[device.serial] ? stop(device.serial) : start(device.serial))}
                >
                  {runStates[device.serial] ? <Square /> : <Play />}
                </button>
              </div>
            ))}
          </div>
          <button type="button" className={styles.miniBtn} onClick={selectAllDevices}>เลือกทั้งหมด</button>
          <button type="button" className={styles.miniBtn} onClick={clearDeviceSelection}>ล้าง</button>
        </section>

        <div className={styles.columns}>
          <FlowColumn
            presetTitle="แฮชแท็ก"
            presetIcon={<Flame />}
            flowLabel="F1"
            flowDotClass={styles.f1}
            enabled={settings.f1Enabled}
            onToggleEnabled={(v) => { updateSettings({ f1Enabled: v }); pushLog(`F1: ${v ? "เปิดใช้งาน" : "ปิดใช้งาน"}`); }}
            text={f1Hashtags}
            onTextChange={updateF1Hashtags}
            textPlaceholder="แฮชแท็กที่จะแนบไปกับการแอด"
            onUseDefault={() => {
              const next = sampleLines(DEFAULT_F1_HASHTAG_LINES, 5).join("\n");
              updateF1Hashtags(next);
              updateSettings({ useDefaultHashtagPool: true });
              pushLog("F1: สุ่มตัวอย่าง 5 แฮชแท็กแล้ว · ทุกวิดีโอจะสุ่มชุดใหม่");
            }}
            onAddAll={() => addPresetToAll("caption", sampleLines(DEFAULT_F1_HASHTAG_LINES, 5), "F1")}
            onApplyAll={() => applyAllFlow({
              f1Enabled: settings.f1Enabled, f1AddCount: settings.f1AddCount, f1Repeat: settings.f1Repeat,
              f1Cooldown: settings.f1Cooldown, f1WarmupFeed: settings.f1WarmupFeed, f1MinWatch: settings.f1MinWatch, f1MaxWatch: settings.f1MaxWatch,
            }, "F1 Apply All")}
            addCountLabel="แอดเพื่อน F1 (คน/รอบ)"
            addCount={settings.f1AddCount} onAddCountChange={(v) => updateSettings({ f1AddCount: v })}
            repeat={settings.f1Repeat} onRepeatChange={(v) => updateSettings({ f1Repeat: v })}
            cooldown={settings.f1Cooldown} onCooldownChange={(v) => updateSettings({ f1Cooldown: v })}
            warmupFeed={settings.f1WarmupFeed} onWarmupFeedChange={(v) => updateSettings({ f1WarmupFeed: v })}
            minWatch={settings.f1MinWatch} onMinWatchChange={(v) => updateSettings({ f1MinWatch: v })}
            maxWatch={settings.f1MaxWatch} onMaxWatchChange={(v) => updateSettings({ f1MaxWatch: v })}
          />

          <FlowColumn
            presetTitle="คำค้นหา"
            presetIcon={<Search />}
            flowLabel="F2"
            flowDotClass={styles.f2}
            enabled={settings.f2Enabled}
            onToggleEnabled={(v) => { updateSettings({ f2Enabled: v }); pushLog(`F2: ${v ? "เปิดใช้งาน" : "ปิดใช้งาน"}`); }}
            text={f2Searches}
            onTextChange={updateF2Searches}
            textPlaceholder="คำค้นหาที่จะใช้แอดเพื่อน"
            onUseDefault={() => { updateF2Searches(sampleLines(DEFAULT_F2_SEARCH_LINES, 2).join("\n")); pushLog("F2: สุ่มคำค้นหาแล้ว"); }}
            onAddAll={() => addPresetToAll("search", DEFAULT_F2_SEARCH_LINES, "F2")}
            onApplyAll={() => applyAllFlow({
              f2Enabled: settings.f2Enabled, f2WaitAfterF1: settings.f2WaitAfterF1, f2AddCount: settings.f2AddCount,
              f2Repeat: settings.f2Repeat, f2Cooldown: settings.f2Cooldown, f2WarmupFeed: settings.f2WarmupFeed,
              f2MinWatch: settings.f2MinWatch, f2MaxWatch: settings.f2MaxWatch,
            }, "F2 Apply All")}
            addCountLabel="เพิ่มเพื่อน F2"
            leadingField={{ label: "รอหลัง F1 → F2 (นาที)", value: settings.f2WaitAfterF1, onChange: (v) => updateSettings({ f2WaitAfterF1: v }) }}
            addCount={settings.f2AddCount} onAddCountChange={(v) => updateSettings({ f2AddCount: v })}
            repeat={settings.f2Repeat} onRepeatChange={(v) => updateSettings({ f2Repeat: v })}
            cooldown={settings.f2Cooldown} onCooldownChange={(v) => updateSettings({ f2Cooldown: v })}
            warmupFeed={settings.f2WarmupFeed} onWarmupFeedChange={(v) => updateSettings({ f2WarmupFeed: v })}
            minWatch={settings.f2MinWatch} onMinWatchChange={(v) => updateSettings({ f2MinWatch: v })}
            maxWatch={settings.f2MaxWatch} onMaxWatchChange={(v) => updateSettings({ f2MaxWatch: v })}
          />

          <section className={`${styles.card} ${settings.postEnabled ? "" : styles.disabled}`}>
            <div className={styles.presetHead}>
              <span className={styles.presetTitle}><MessageCircle />คอมเมนต์</span>
              <div className={styles.presetBtns}>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.pillBtn}`}
                  onClick={() => addPresetToAll("comment", DEFAULT_POST_COMMENT_LINES, "Post")}
                >เพิ่มทั้งหมด</button>
                <button
                  type="button"
                  className={styles.iconBtn}
                  title="ใช้ค่าเริ่มต้น"
                  onClick={() => { updatePostComments(sampleLines(DEFAULT_POST_COMMENT_LINES, 5).join("\n")); pushLog("Post: สุ่มคอมเมนต์แล้ว"); }}
                ><Download /></button>
              </div>
            </div>
            <textarea
              className={styles.textarea}
              style={{ minHeight: 40 }}
              placeholder="คอมเมนต์ที่จะแนบไปกับโพสต์"
              value={postComments}
              onChange={(e) => updatePostComments(e.target.value)}
            />
            <div className={styles.flowHead}>
              <span className={`${styles.flowDot} ${styles.post}`} />
              <strong>Post</strong>
              <label className={styles.flowSwitch}>
                <span>เปิด</span>
                <Toggle checked={settings.postEnabled} onChange={(v) => { updateSettings({ postEnabled: v }); pushLog(`Post: ${v ? "เปิดใช้งาน" : "ปิดใช้งาน"}`); }} />
              </label>
              <button type="button" className={`${styles.miniBtn} ${styles.applyBtn}`} onClick={applyAllPost}>Apply All</button>
              <button
                type="button"
                className={`${styles.miniBtn} ${styles.saveBtn}`}
                disabled={scheduleSaving}
                onClick={saveScheduleToBackend}
              ><Save size={11} />{scheduleSaving ? "กำลังบันทึก..." : "บันทึก"}</button>
            </div>
            <div className={styles.cardBody}>
              <div className={styles.scheduleHead}>
                <strong>เวลาโพสต์</strong>
                <button type="button" className={`${styles.miniBtn} ${styles.pillBtn}`} onClick={addScheduleRow}>
                  <Plus size={12} />เพิ่มเวลา
                </button>
              </div>
              <div className={styles.scheduleList}>
                {schedule.length === 0 && <div className={styles.scheduleEmpty}>ยังไม่มีเวลาโพสต์ — กด &quot;เพิ่มเวลา&quot; ด้านบน</div>}
                {schedule.map((item, index) => {
                  const mediaId = scheduleMediaOrder[index];
                  const clipLabel = mediaId
                    ? (resultTitleById[mediaId] || mediaId)
                    : (scheduleMediaOrder.length ? "" : "สุ่มจากคลัง");
                  const deviceLabel = currentDeviceSerial
                    ? (devices.find((d) => d.serial === currentDeviceSerial)?.model || currentDeviceSerial)
                    : "";
                  return (
                    <ScheduleRow
                      key={item.id}
                      item={item}
                      clipLabel={clipLabel}
                      deviceLabel={deviceLabel}
                      onChange={(patch) => updateScheduleRow(item.id, patch)}
                      onRemove={() => removeScheduleRow(item.id)}
                      onOpenTimePicker={() => setTimePickerOpenFor(item.id)}
                    />
                  );
                })}
              </div>
            </div>
          </section>
        </div>

        <section className={styles.logPanel}>
          <div className={styles.logHead}>
            <span className={styles.logTitle}><FileText />Log<span className={styles.logDot} /></span>
            <div className={styles.logActions}>
              <button type="button" className={styles.logIconBtn} title="กู้คืน Log" onClick={restoreLog}><RefreshCw /></button>
              <button type="button" className={styles.logClearBtn} onClick={clearLog}>เคลียร์</button>
            </div>
          </div>
          <div className={styles.logBody}>
            {logLines.length === 0
              ? <div className={styles.logEmpty}>ยังไม่มีกิจกรรม</div>
              : logLines.map((line, i) => <div key={i} className={styles.logLine}>{line}</div>)}
          </div>
        </section>
      </div>
    </AppShell>
    <SettingsModal
      open={settingsOpen}
      onClose={() => setSettingsOpen(false)}
      deviceLabel={settingsDeviceLabel}
      hasSelectedDevice={hasSelectedDevice}
      currentDeviceSerial={currentDeviceSerial}
      selectedDevices={selectedDevices.map((device) => ({ serial: device.serial, label: device.model || device.serial, career: device.career, gender: device.gender }))}
      onLog={pushLog}
      onOpenDevicePicker={() => setSettingsDevicePickerOpen(true)}
    />
    <DeviceMultiPickerModal
      open={settingsDevicePickerOpen}
      devices={devices}
      onCancel={() => setSettingsDevicePickerOpen(false)}
      onConfirm={(serials) => {
        setDevices((prev) => prev.map((d) => ({ ...d, selected: serials.includes(d.serial) })));
        setSettingsDevicePickerOpen(false);
      }}
    />
    <TimePickerModal
      open={timePickerOpenFor !== null}
      initialValue={schedule.find((s) => s.id === timePickerOpenFor)?.time || "09:00"}
      onCancel={() => setTimePickerOpenFor(null)}
      onConfirm={(value) => {
        if (timePickerOpenFor) updateScheduleRow(timePickerOpenFor, { time: value });
        setTimePickerOpenFor(null);
      }}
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
    </>
  );
}

// Port of BKode_tiktok_ADB's schedule row: only date + time are editable. Video and device
// are resolved elsewhere (Settings modal's media order + the page's device selection) and
// shown here as a plain read-only summary — never a control, matches the reference exactly.
function ScheduleRow({
  item, clipLabel, deviceLabel, onChange, onRemove, onOpenTimePicker,
}: {
  item: ScheduleItem;
  clipLabel: string;
  deviceLabel: string;
  onChange: (patch: Partial<ScheduleItem>) => void;
  onRemove: () => void;
  onOpenTimePicker: () => void;
}) {
  return (
    <div className={styles.scheduleRow}>
      <input type="date" value={item.date} onChange={(e) => onChange({ date: e.target.value })} />
      <button type="button" className={styles.scheduleTimeBtn} onClick={onOpenTimePicker}>{item.time}</button>
      <span className={`${styles.scheduleClipBtn} ${styles.scheduleSummary}`}>{clipLabel || "ยังไม่มีวิดีโอ"}</span>
      <span className={`${styles.scheduleDeviceChip} ${styles.scheduleSummary}`}>
        {deviceLabel && <span className={styles.scheduleDeviceDot} />}
        {deviceLabel || "ยังไม่ได้เลือก Device"}
      </span>
      <button type="button" className={styles.scheduleRemove} title="ลบเวลานี้" onClick={onRemove}><X /></button>
    </div>
  );
}
