"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Clock3, FolderOpen, Images, Pin, Play, RefreshCw, Settings as SettingsIcon } from "lucide-react";
import { localAdbBridgeBaseUrl, localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";
import { ConfirmModal, ModalFrame, VideoModal } from "../shared-modals";
import { fetchAllSchedules, fetchSchedule, fetchUsedMediaMap, saveSchedule } from "./adb-post-api";
import { readDeviceSettings, writeDeviceSettings } from "./device-settings-store";
import styles from "./tiktok-adb.module.css";

type ResultRow = {
  id: string;
  projectTitle: string;
  outputUrl?: string | null;
  durationSeconds?: number | null;
  gender?: string | null;
  metadata?: { tiktokPosted?: boolean } | null;
  status: string;
};

type LibraryItem = { id: string; title: string; meta: string; previewSource: string; gender: string; posted: boolean };
// Replaces window.confirm() — see ConfirmModal in ../shared-modals.
type PendingConfirm = { title: string; message: string; confirmLabel?: string; tone?: "danger" | "primary"; onConfirm: () => void };

// --- career <-> clip matching -------------------------------------------------------------
// A device is tagged with a career in the Device Manager; distribution should hand it the clips
// about that career. Plain substring matching is not enough: Thai runs words together with no
// spaces, and the career is usually written short in a clip title - a device tagged
// "นักวิทยาศาสตร์" needs to match "ฉันเป็นนักวิทย์ที่สดใส", where the word is cut down to
// "นักวิทย์" and carries a thanthakhat the long spelling does not have.
//
// So: strip the marks that differ between the two spellings, then score by the longest LEADING
// run of the career that appears in the title. "นักวิทยาศาสตร" vs "...นักวิทย..." scores 7 on
// the prefix "นักวิทย".
//
// The floor applies only when the career is being SHORTENED, never to the whole word. Without
// the floor, the 3-char prefix "นัก" would match "นักสื่อสาร", "นักบัญชี" and every other นัก-
// career; with the floor applied to whole words too, the real 3-letter careers in the catalog
// ("ครู", "เชฟ") could never match anything at all.
const CAREER_MATCH_MIN_CHARS = 4;

function normalizeThai(value: string) {
  // U+0E47-U+0E4E is mai taikhu, the four tone marks and thanthakhat. Dropping them turns
  // "นักวิทย์" into "นักวิทย", which IS a prefix of "นักวิทยาศาสตร".
  return String(value || "").toLowerCase().replace(/[\s็-๎]/g, "");
}

// A device and a clip are gender-compatible when either side is unset ("" = accepts anything)
// or the two agree. Unset is deliberately permissive rather than a third value to match: clips
// finished before the Final video log recorded a gender, and devices the operator has not
// classified, must still be usable instead of silently dropping out of every split.
function genderCompatible(deviceGender: string, clipGender: string) {
  if (!deviceGender || !clipGender) return true;
  return deviceGender === clipGender;
}

function careerMatchScore(career: string, title: string) {
  const wanted = normalizeThai(career);
  const haystack = normalizeThai(title);
  if (!wanted || !haystack) return 0;
  for (let length = wanted.length; length >= 1; length -= 1) {
    if (length < wanted.length && length < CAREER_MATCH_MIN_CHARS) break;
    if (haystack.includes(wanted.slice(0, length))) return length;
  }
  return 0;
}

type SettingsModalProps = {
  open: boolean;
  onClose: () => void;
  deviceLabel: string;
  hasSelectedDevice: boolean;
  currentDeviceSerial: string | null;
  selectedDevices: { serial: string; label: string; career: string; gender: string }[];
  onLog: (message: string) => void;
  onOpenDevicePicker: () => void;
};

function formatDuration(seconds?: number | null) {
  if (!seconds && seconds !== 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function uniqueFileNames(names: string[]) {
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))];
}

export function SettingsModal({
  open, onClose, deviceLabel, hasSelectedDevice, currentDeviceSerial, selectedDevices, onLog, onOpenDevicePicker,
}: SettingsModalProps) {
  const [tab, setTab] = useState<"image" | "delay">("image");
  const [distributeCount, setDistributeCount] = useState(5);
  const [delayShort, setDelayShort] = useState(800);
  const [delayMed, setDelayMed] = useState(1200);
  const [delayLong, setDelayLong] = useState(1500);
  const [librarySource, setLibrarySource] = useState<"results" | "folder">("results");
  const [folderInputValue, setFolderInputValue] = useState("");
  const [pickingFolder, setPickingFolder] = useState(false);
  const [library, setLibrary] = useState<LibraryItem[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [libraryError, setLibraryError] = useState("");
  const [previewItem, setPreviewItem] = useState<LibraryItem | null>(null);
  const [selectedMediaOrder, setSelectedMediaOrder] = useState<string[]>([]);
  const [distributing, setDistributing] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const distributeSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipNextAutoSave = useRef(false);

  async function loadLibraryFromResults() {
    setLoadingLibrary(true);
    setLibraryError("");
    try {
      const res = await fetch("/api/results", { cache: "no-store" });
      const payload = (await res.json()) as { ok?: boolean; data?: { results?: ResultRow[] } };
      if (!res.ok || !payload.ok) throw new Error("โหลดคลังไฟล์ไม่สำเร็จ");
      const rows = (payload.data?.results || []).filter((row) => row.status === "completed" && row.outputUrl);
      setLibrary(rows.map((row) => ({
        id: row.id,
        title: row.projectTitle,
        meta: formatDuration(row.durationSeconds),
        previewSource: row.outputUrl || "",
        // "" for clips finished before the Final video log recorded a gender - those pair with
        // any device rather than being excluded.
        gender: row.gender === "male" || row.gender === "female" ? row.gender : "",
        posted: Boolean(row.metadata?.tiktokPosted),
      })));
    } catch (reason) {
      setLibraryError(reason instanceof Error ? reason.message : "โหลดคลังไฟล์ไม่สำเร็จ");
    } finally {
      setLoadingLibrary(false);
    }
  }

  async function loadLibraryFromFolder(folderPath: string) {
    setLoadingLibrary(true);
    setLibraryError("");
    try {
      const [res, adbBaseUrl] = await Promise.all([
        localAdbBridgeFetch(`/browse-folder?path=${encodeURIComponent(folderPath)}`, { signal: AbortSignal.timeout(6000) }),
        localAdbBridgeBaseUrl(),
      ]);
      const payload = (await res.json()) as { ok?: boolean; files?: { name: string; path: string; sizeBytes: number }[]; error?: string };
      if (!payload.ok) throw new Error(payload.error || "สแกนโฟลเดอร์ไม่สำเร็จ");
      setLibrary((payload.files || []).map((file) => ({
        id: file.path,
        title: file.name,
        meta: formatBytes(file.sizeBytes),
        gender: "",
        posted: false,
        previewSource: `${adbBaseUrl}/media?path=${encodeURIComponent(file.path)}`,
      })));
      onLog(`Settings: สแกนโฟลเดอร์ ${folderPath} — พบ ${payload.files?.length || 0} วิดีโอ`);
    } catch (reason) {
      setLibraryError(reason instanceof Error ? reason.message : "สแกนโฟลเดอร์ไม่สำเร็จ (ADB Bridge ทำงานอยู่หรือไม่?)");
    } finally {
      setLoadingLibrary(false);
    }
  }

  function useResultsSource() {
    setLibrarySource("results");
    onLog("Settings: กลับไปใช้งานจาก Result");
    loadLibraryFromResults();
  }

  // Opens a real native Windows folder-picker via the ADB Bridge (the page itself is plain
  // Chrome in app mode, not a real Electron app, so it has no filesystem dialog access of its
  // own) — no more typing a path by hand.
  async function pickFolder() {
    setPickingFolder(true);
    try {
      const res = await localAdbBridgeFetch("/pick-folder", { signal: AbortSignal.timeout(5 * 60 * 1000) });
      const payload = (await res.json()) as { ok?: boolean; path?: string; error?: string };
      if (!payload.ok || !payload.path) return;
      setFolderInputValue(payload.path);
      setLibrarySource("folder");
      await loadLibraryFromFolder(payload.path);
    } catch (reason) {
      setLibraryError(reason instanceof Error ? reason.message : "เปิดตัวเลือกโฟลเดอร์ไม่สำเร็จ (ADB Bridge ทำงานอยู่หรือไม่?)");
    } finally {
      setPickingFolder(false);
    }
  }

  function refreshLibrary() {
    if (librarySource === "folder" && folderInputValue.trim()) loadLibraryFromFolder(folderInputValue.trim());
    else loadLibraryFromResults();
  }

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadLibraryFromResults();
  }, [open]);

  // Delay tab is scoped per device (readDeviceSettings/writeDeviceSettings), matching the
  // reference's settings_{deviceId} blob — switching device must not bleed values across.
  useEffect(() => {
    if (!open) return;
    const settings = readDeviceSettings(currentDeviceSerial);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDelayShort(settings.delayShort);
    setDelayMed(settings.delayMed);
    setDelayLong(settings.delayLong);
  }, [open, currentDeviceSerial]);

  function updateDelay(patch: { delayShort?: number; delayMed?: number; delayLong?: number }) {
    if (patch.delayShort !== undefined) setDelayShort(patch.delayShort);
    if (patch.delayMed !== undefined) setDelayMed(patch.delayMed);
    if (patch.delayLong !== undefined) setDelayLong(patch.delayLong);
    writeDeviceSettings(currentDeviceSerial, patch);
  }

  // Selected media order lives server-side (the same field "กระจายงาน"/"ล้างที่เลือก"
  // write) — load it whenever the modal opens or the current device changes.
  useEffect(() => {
    if (!open || !currentDeviceSerial) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSelectedMediaOrder([]);
      return;
    }
    let cancelled = false;
    skipNextAutoSave.current = true;
    fetchSchedule(currentDeviceSerial)
      .then((schedule) => { if (!cancelled) setSelectedMediaOrder(schedule?.selectedMediaOrder || []); })
      .catch(() => { if (!cancelled) setSelectedMediaOrder([]); });
    return () => { cancelled = true; };
  }, [open, currentDeviceSerial]);

  // Debounced auto-save on every selection change — port of togglePostMediaSelect's 350ms
  // debounce in the reference. Skipped once right after a fresh load so re-saving the exact
  // values we just fetched doesn't fire on every device switch.
  useEffect(() => {
    if (!open || !currentDeviceSerial) return;
    if (skipNextAutoSave.current) { skipNextAutoSave.current = false; return; }
    if (distributeSaveTimer.current) clearTimeout(distributeSaveTimer.current);
    distributeSaveTimer.current = setTimeout(() => {
      saveSchedule(currentDeviceSerial, {
        selectionMode: selectedMediaOrder.length ? "manual_order" : "shuffle_per_cycle",
        selectedMediaOrder,
        manualOrderLimit: selectedMediaOrder.length,
      }).catch(() => { onLog("Settings: บันทึกไฟล์ที่เลือกไม่สำเร็จ"); });
    }, 350);
    return () => { if (distributeSaveTimer.current) clearTimeout(distributeSaveTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMediaOrder]);

  function toggleMediaSelect(fileName: string) {
    setSelectedMediaOrder((prev) => (prev.includes(fileName) ? prev.filter((name) => name !== fileName) : [...prev, fileName]));
  }

  async function clearSelectedPostMedia() {
    if (!currentDeviceSerial) return;
    skipNextAutoSave.current = true;
    setSelectedMediaOrder([]);
    try {
      await saveSchedule(currentDeviceSerial, { selectionMode: "shuffle_per_cycle", selectedMediaOrder: [], manualOrderLimit: 0 });
      onLog("Settings: ล้างที่เลือกแล้ว");
    } catch {
      onLog("Settings: ล้างที่เลือกไม่สำเร็จ");
    }
  }

  // Port of distributePostMediaToDevices: split unique library files across every
  // checkbox-selected device, N per device, skipping devices without enough files left
  // and excluding files that device has already posted (used-media history). Split into two
  // steps (compute + save) since the "continue anyway?" confirm is no longer a blocking
  // window.confirm() — it's a modal, so the save step runs from its onConfirm instead of
  // inline.
  async function distributePostMediaToDevices() {
    if (!selectedDevices.length) {
      onLog("Settings: กรุณาเลือก Device ก่อน");
      return;
    }
    // Keyed by item.id, not title — project titles collide often (multiple Auto Play runs
    // reuse the same career/story-type combo), which silently resolved to the wrong (or a
    // since-deleted) result. id is the real unique key results.id already provides.
    // Only clips that have not been posted yet. A posted clip is finished work - re-handing it
    // out would repost the same video, which is exactly what "โพสต์แล้ว" is there to prevent.
    const sourceFiles = uniqueFileNames(library.filter((item) => !item.posted).map((item) => item.id));
    if (!sourceFiles.length) {
      onLog("Settings: ยังไม่มีไฟล์สำหรับกระจายงาน");
      return;
    }
    const perDevice = Math.max(1, Math.floor(distributeCount) || 1);
    setDistributing(true);
    const usedMediaMap = await fetchUsedMediaMap();
    // Clips already sitting in SOME device's queue - including devices not selected here, and
    // devices not even shown on this page. Per-device used-media only records what a device has
    // already POSTED, so without this a clip queued on device A but not yet posted was still
    // free to be handed to device B, and the same video would go out twice.
    const alreadyQueued = new Set<string>();
    try {
      for (const [serial, schedule] of Object.entries(await fetchAllSchedules())) {
        // A device being re-targeted right now is about to have its queue replaced, so what it
        // currently holds must not block it from being given work.
        if (selectedDevices.some((device) => device.serial === serial)) continue;
        for (const id of schedule?.selectedMediaOrder || []) alreadyQueued.add(id);
      }
    } catch {
      // Bridge unreachable: fall back to same-run + posted de-duplication rather than refusing
      // to distribute at all.
    }
    const titleById = new Map(library.map((item) => [item.id, item.title]));
    const genderById = new Map(library.map((item) => [item.id, item.gender]));
    const assignedThisRun = new Set<string>();
    const assignments: { serial: string; mediaOrder: string[] }[] = [];
    let skippedDeviceCount = 0;
    let careerMatchCount = 0;
    let genderMismatchCount = 0;
    for (const device of selectedDevices) {
      const usedByDevice = new Set(usedMediaMap[device.serial]?.used || []);
      const available = sourceFiles.filter((fileName) => (
        !assignedThisRun.has(fileName) && !usedByDevice.has(fileName) && !alreadyQueued.has(fileName)
      ));
      // Clips whose title names this device's career go first. This RANKS rather than filters:
      // a device still gets its full quota when nothing matches, instead of being skipped and
      // left with no work at all. Ties keep library order, so the result stays predictable.
      // Gender outranks career: a clip written for a woman on a phone presenting as a man is
      // wrong in a way a mismatched career is not. Within each gender group, career ranking
      // applies as before, and library order breaks remaining ties.
      const ranked = (device.career || device.gender)
        ? available
          .map((fileName, index) => ({
            fileName,
            index,
            genderOk: genderCompatible(device.gender, genderById.get(fileName) || "") ? 1 : 0,
            score: device.career ? careerMatchScore(device.career, titleById.get(fileName) || "") : 0,
          }))
          .sort((left, right) => right.genderOk - left.genderOk || right.score - left.score || left.index - right.index)
          .map((entry) => entry.fileName)
        : available;
      const mediaOrder = ranked.slice(0, perDevice);
      if (mediaOrder.length < perDevice) {
        skippedDeviceCount += 1;
        continue;
      }
      for (const fileName of mediaOrder) assignedThisRun.add(fileName);
      careerMatchCount += mediaOrder.filter((fileName) => careerMatchScore(device.career, titleById.get(fileName) || "") > 0).length;
      genderMismatchCount += mediaOrder.filter((fileName) => !genderCompatible(device.gender, genderById.get(fileName) || "")).length;
      assignments.push({ serial: device.serial, mediaOrder });
    }
    const unusedFileCount = sourceFiles.length - assignedThisRun.size;
    if (!assignments.length) {
      onLog("Settings: จำนวนไฟล์ไม่พอสำหรับกระจายงาน");
      setDistributing(false);
      return;
    }
    if (assignments.length < selectedDevices.length || unusedFileCount > 0) {
      setPendingConfirm({
        title: "กระจายงานต่อไหม?",
        message: "ระบบจะแจกเฉพาะไฟล์ที่พร้อมใช้\n"
          + `กระจายได้ ${assignments.length}/${selectedDevices.length} เครื่อง · งานต่อเครื่อง ${perDevice} งาน\n`
          + `ข้าม ${skippedDeviceCount} เครื่อง · ไฟล์เหลือ ${unusedFileCount} ไฟล์`,
        confirmLabel: "กระจายงาน",
        onConfirm: () => saveDistribution(assignments, skippedDeviceCount, unusedFileCount, careerMatchCount, genderMismatchCount),
      });
      // distributing stays true until the modal resolves (confirm -> saveDistribution's
      // own finally, cancel -> handled where the modal is rendered) so the button stays
      // disabled instead of silently re-enabling under an open modal.
      return;
    }
    await saveDistribution(assignments, skippedDeviceCount, unusedFileCount, careerMatchCount, genderMismatchCount);
  }

  async function saveDistribution(
    assignments: { serial: string; mediaOrder: string[] }[],
    skippedDeviceCount: number,
    unusedFileCount: number,
    careerMatchCount: number,
    genderMismatchCount: number,
  ) {
    try {
      let success = 0;
      let failed = 0;
      for (const assignment of assignments) {
        try {
          await saveSchedule(assignment.serial, {
            selectionMode: "manual_order",
            selectedMediaOrder: assignment.mediaOrder,
            manualOrderLimit: assignment.mediaOrder.length,
            stopWhenManualOrderDone: true,
          });
          success += 1;
        } catch {
          failed += 1;
        }
      }
      if (currentDeviceSerial && assignments.some((a) => a.serial === currentDeviceSerial)) {
        skipNextAutoSave.current = true;
        setSelectedMediaOrder(assignments.find((a) => a.serial === currentDeviceSerial)?.mediaOrder || []);
      }
      const skippedText = skippedDeviceCount || unusedFileCount
        ? ` | ข้าม ${skippedDeviceCount} เครื่อง, ไฟล์เศษ ${unusedFileCount} ไฟล์`
        : "";
      const assignedTotal = assignments.reduce((sum, item) => sum + item.mediaOrder.length, 0);
      // Says how much of the split actually honoured the device careers, so a device tagged
      // with a career nothing matches is visible rather than silently filled with any clip.
      const careerText = careerMatchCount ? ` | ตรงอาชีพ ${careerMatchCount}/${assignedTotal} คลิป` : "";
      // Surfaced rather than swallowed: a mismatch here means there were not enough clips of
      // the right gender to fill that device's quota, which the operator needs to know about.
      const genderText = genderMismatchCount ? ` | เพศไม่ตรง ${genderMismatchCount} คลิป` : "";
      onLog(failed ? `Settings: กระจายงานสำเร็จ ${success} | พลาด ${failed}` : `Settings: แจกแล้ว ${success} ช่อง${careerText}${genderText}${skippedText}`);
    } finally {
      setDistributing(false);
    }
  }

  return (
    <>
    <ModalFrame open={open} title="Settings" onClose={onClose} className={styles.settingsModalCard}>
      <div className={styles.settingsBody}>
        <div className={styles.settingsIntro}>
          <span className={styles.settingsIntroIcon}><SettingsIcon /></span>
          <p>เปิดเมื่อจะปรับรูปโพสต์และดีเลย์เพิ่มเติม</p>
        </div>

        <div className={styles.settingsTabs}>
          <button type="button" className={`${styles.settingsTabBtn} ${tab === "image" ? styles.settingsTabActive : ""}`} onClick={() => setTab("image")}>Image</button>
          <button type="button" className={`${styles.settingsTabBtn} ${tab === "delay" ? styles.settingsTabActive : ""}`} onClick={() => setTab("delay")}>Delay</button>
        </div>

        {tab === "image" ? (
          <div className={styles.settingsPane}>
            <div className={styles.settingsSectionHead}><Images />จัดการรูป/วิดีโอโพสต์</div>

            <div className={styles.settingsCard}>
              <div className={styles.settingsCardHead}>
                <div>
                  <strong><Pin size={14} />ไฟล์ที่จะโพสต์</strong>
                  <p>ถ้าไม่เลือกไฟล์ ระบบจะใช้คลังไฟล์ทั้งหมดตามปกติ</p>
                </div>
                <button
                  type="button"
                  className={`${styles.settingsPill} ${hasSelectedDevice ? styles.settingsPillActive : ""}`}
                  onClick={onOpenDevicePicker}
                  title="กดเพื่อเลือกอุปกรณ์"
                >{deviceLabel}</button>
              </div>
              {!hasSelectedDevice ? (
                <div className={styles.settingsEmptyBox}>กรุณาเลือก Device ก่อน</div>
              ) : selectedMediaOrder.length === 0 ? (
                <div className={styles.settingsEmptyBox}>ยังไม่มีไฟล์ที่เลือกสำหรับอุปกรณ์นี้</div>
              ) : (
                <div className={styles.settingsLibraryList}>
                  {selectedMediaOrder.map((id, index) => (
                    <div key={id} className={styles.settingsLibraryRow}>
                      <span className={styles.settingsLibraryTitle}>{index + 1}. {library.find((item) => item.id === id)?.title || id}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className={styles.settingsActionRow}>
              <button
                type="button"
                className={`${styles.settingsPillBtn} ${styles.settingsPillBtnPink}`}
                disabled={!hasSelectedDevice}
                onClick={clearSelectedPostMedia}
              >ล้างที่เลือก</button>
              <button
                type="button"
                className={`${styles.settingsPillBtn} ${styles.settingsPillBtnPurple}`}
                disabled={!hasSelectedDevice || distributing}
                onClick={distributePostMediaToDevices}
              >{distributing ? "กำลังกระจาย..." : "กระจายงาน"}</button>
              <span className={styles.settingsCountField}>
                จำนวน
                <input
                  type="number" min={1} value={distributeCount}
                  onChange={(e) => setDistributeCount(Number(e.target.value))}
                />
                คลิป/ช่อง
              </span>
              <span className={styles.settingsPill}>{library.length ? `${library.length} ไฟล์` : "ยังไม่มีไฟล์"}</span>
            </div>

            <div className={styles.settingsCard}>
              <div className={styles.settingsCardHead}>
                <div><strong><FolderOpen size={14} />คลังไฟล์ทั้งหมดในโฟลเดอร์งาน</strong></div>
                <button type="button" className={styles.iconBtn} title="โหลดใหม่" onClick={refreshLibrary}><RefreshCw /></button>
              </div>

              <div className={styles.settingsSourceRow}>
                <button
                  type="button"
                  className={`${styles.settingsSourceBtn} ${librarySource === "results" ? styles.settingsSourceActive : ""}`}
                  onClick={useResultsSource}
                >งานจาก Result</button>
                <button
                  type="button"
                  className={`${styles.settingsSourceBtn} ${librarySource === "folder" ? styles.settingsSourceActive : ""}`}
                  onClick={pickFolder}
                  disabled={pickingFolder}
                >{pickingFolder ? "กำลังเปิดตัวเลือกโฟลเดอร์..." : "Browse folder"}</button>
              </div>
              {librarySource === "folder" && folderInputValue && (
                <div className={styles.settingsFolderInputRow}>
                  <input type="text" readOnly value={folderInputValue} />
                </div>
              )}

              {loadingLibrary && <div className={styles.settingsEmptyBox}>กำลังโหลด...</div>}
              {!loadingLibrary && libraryError && <div className={styles.settingsEmptyBox}>{libraryError}</div>}
              {!loadingLibrary && !libraryError && library.length === 0 && (
                <div className={styles.settingsEmptyBox}>ยังไม่มีรูปภาพหรือวิดีโอ</div>
              )}
              {!loadingLibrary && !libraryError && library.length > 0 && (
                <div className={styles.settingsLibraryList}>
                  {library.map((item) => {
                    const selectedIndex = selectedMediaOrder.indexOf(item.id);
                    const isSelected = selectedIndex !== -1;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.settingsLibraryRow} ${isSelected ? styles.settingsLibraryRowSelected : ""}`}
                        disabled={!hasSelectedDevice}
                        title={hasSelectedDevice ? "กดเพื่อเลือก/ยกเลิกไฟล์นี้" : "กรุณาเลือก Device ก่อน"}
                        onClick={() => toggleMediaSelect(item.id)}
                      >
                        {isSelected
                          ? <span className={styles.settingsLibraryOrderBadge}>{selectedIndex + 1}</span>
                          : <Check size={12} className={styles.settingsLibraryPlay} style={{ visibility: "hidden" }} />}
                        <span className={styles.settingsLibraryTitle}>{item.title}</span>
                        <span className={styles.settingsLibraryMeta}>{item.meta}</span>
                        <span
                          role="button"
                          tabIndex={0}
                          className={styles.iconBtn}
                          title="ดูตัวอย่าง"
                          onClick={(e) => { e.stopPropagation(); setPreviewItem(item); }}
                          onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); setPreviewItem(item); } }}
                        ><Play size={12} /></span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className={styles.settingsPane}>
            <div className={styles.settingsCard}>
              <div className={styles.settingsCardHead}>
                <div><strong><Clock3 size={14} />Delay Controls</strong></div>
              </div>
              <div className={styles.settingsDelayGrid}>
                <label className={styles.settingsDelayField}>
                  <span>Delay short</span>
                  <input type="number" min={0} value={delayShort} onChange={(e) => updateDelay({ delayShort: Number(e.target.value) })} />
                </label>
                <label className={styles.settingsDelayField}>
                  <span>Delay med</span>
                  <input type="number" min={0} value={delayMed} onChange={(e) => updateDelay({ delayMed: Number(e.target.value) })} />
                </label>
                <label className={styles.settingsDelayField}>
                  <span>Delay long</span>
                  <input type="number" min={0} value={delayLong} onChange={(e) => updateDelay({ delayLong: Number(e.target.value) })} />
                </label>
              </div>
            </div>
          </div>
        )}
      </div>
    </ModalFrame>
    <VideoModal
      open={Boolean(previewItem?.previewSource)}
      source={previewItem?.previewSource || ""}
      projectTitle={previewItem?.title || "Final Video"}
      projectId={previewItem?.id || ""}
      onClose={() => setPreviewItem(null)}
    />
    <ConfirmModal
      open={pendingConfirm !== null}
      title={pendingConfirm?.title || ""}
      message={pendingConfirm?.message || ""}
      confirmLabel={pendingConfirm?.confirmLabel}
      tone={pendingConfirm?.tone}
      onCancel={() => { setPendingConfirm(null); setDistributing(false); }}
      onConfirm={() => {
        const confirmed = pendingConfirm;
        setPendingConfirm(null);
        confirmed?.onConfirm();
      }}
    />
    </>
  );
}
