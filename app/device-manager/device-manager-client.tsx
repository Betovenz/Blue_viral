"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Pencil, PanelsTopLeft, Plug, Plus, RefreshCw, Smartphone, Trash2, X } from "lucide-react";
import { localAdbBridgeFetch } from "@/lib/client/local-adb-bridge";
import { AppShell } from "../ui";
import { hydrateDeviceRegistry, readDeviceRegistry, writeDeviceRegistry, type DeviceGender, type DeviceRegistryEntry } from "./device-registry-store";
import styles from "./device-manager.module.css";

type BridgeDevice = {
  serial: string;
  udid?: string;
  adbServerPort?: number;
  state: "device" | "unauthorized" | "offline";
  model: string | null;
};
type ManagedDevice = BridgeDevice & DeviceRegistryEntry;

// "" first: a device with no gender set accepts a Final video of either gender, which is the
// safe default for a phone the operator has not classified yet.
const GENDER_OPTIONS: { value: DeviceGender; label: string }[] = [
  { value: "", label: "ทั้งสองเพศ" },
  { value: "male", label: "ชาย" },
  { value: "female", label: "หญิง" },
];

const STATE_LABEL: Record<BridgeDevice["state"], string> = {
  device: "พร้อมใช้งาน",
  offline: "ออฟไลน์",
  unauthorized: "รอยืนยัน USB",
};
const STATE_CLASS: Record<BridgeDevice["state"], string> = {
  device: "online",
  offline: "offline",
  unauthorized: "unauthorized",
};

function displaySerial(device: BridgeDevice) {
  return device.udid || device.serial;
}

// Sorts for display only. The number is whatever the operator typed - it may start anywhere,
// skip values, and repeat across devices; devices sharing a number keep their scan order, and
// devices with no number sink to the bottom. This used to RENUMBER every authorized device to
// 1..N on every scan, which made a typed number like 30 silently snap back to a position index
// and made two devices sharing a number impossible.
function sortByOrderNumber(devices: ManagedDevice[]) {
  return devices
    .map((device, sourceIndex) => ({ device, sourceIndex }))
    .sort((left, right) => (
      (left.device.orderNumber ?? Number.MAX_SAFE_INTEGER) - (right.device.orderNumber ?? Number.MAX_SAFE_INTEGER)
      || left.sourceIndex - right.sourceIndex
    ))
    .map(({ device }) => device);
}

export default function DeviceManagerClient() {
  const [devices, setDevices] = useState<ManagedDevice[]>([]);
  const [bridgeStatus, setBridgeStatus] = useState<"checking" | "connected" | "offline">("checking");
  const [query, setQuery] = useState("");
  // Whether the detected-ADB strip is expanded. Open by default; a collapse the user performs
  // themselves is remembered. The collapsed bar still carries the pending count, so shutting it
  // never hides the fact that something is waiting.
  const [detectedOpen, setDetectedOpen] = useState(true);
  const [scannedPorts, setScannedPorts] = useState<number[]>([]);
  const [scrcpyError, setScrcpyError] = useState("");
  const [scrcpySerial, setScrcpySerial] = useState("");

  async function refreshDevices() {
    setBridgeStatus("checking");
    try {
      // The registry lives on the Bridge now, so it has to be in memory before any scanned
      // device is merged with it - otherwise every phone renders as unconfigured for a frame
      // and, worse, a save made from that state would write those blanks back.
      await hydrateDeviceRegistry();
      const res = await localAdbBridgeFetch("/devices", { signal: AbortSignal.timeout(5000) });
      const data: { ok: boolean; devices?: BridgeDevice[]; adbServerPorts?: number[]; error?: string } = await res.json();
      if (!data.ok || !data.devices) {
        setBridgeStatus("offline");
        return;
      }
      setBridgeStatus("connected");
      setScannedPorts(data.adbServerPorts || []);
      setDevices(data.devices.map((device) => ({ ...device, ...readDeviceRegistry(device.serial) })));
    } catch {
      setBridgeStatus("offline");
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshDevices();
  }, []);

  const DETECTED_OPEN_KEY = "blueviral.deviceManager.detectedOpen";
  useEffect(() => {
    // Read after mount, not in the initial state, so server and client render the same markup.
    // Only an explicitly stored choice overrides the open-by-default: a missing key must stay
    // open rather than being read as "collapsed".
    try {
      const stored = window.localStorage.getItem(DETECTED_OPEN_KEY);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (stored !== null) setDetectedOpen(stored === "1");
    } catch { /* storage unavailable - keep the default */ }
  }, []);

  function toggleDetected() {
    setDetectedOpen((current) => {
      const next = !current;
      try { window.localStorage.setItem(DETECTED_OPEN_KEY, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  }

  useEffect(() => {
    if (!scrcpyError) return;
    const timer = window.setTimeout(() => setScrcpyError(""), 5000);
    return () => window.clearTimeout(timer);
  }, [scrcpyError]);

  async function openScrcpy(serial: string) {
    setScrcpyError("");
    setScrcpySerial(serial);
    try {
      const res = await localAdbBridgeFetch(`/devices/${encodeURIComponent(serial)}/scrcpy`, {
        method: "POST",
        signal: AbortSignal.timeout(6000),
      });
      const data: { ok: boolean; error?: string } = await res.json();
      if (!data.ok) setScrcpyError(data.error || "เปิด scrcpy ไม่สำเร็จ");
    } catch {
      setScrcpyError("เปิด scrcpy ไม่สำเร็จ — ADB Bridge ไม่ตอบสนอง");
    } finally {
      setScrcpySerial("");
    }
  }

  function updateDevice(serial: string, patch: Partial<DeviceRegistryEntry>) {
    const next = writeDeviceRegistry(serial, patch);
    setDevices((current) => current.map((device) => (device.serial === serial ? { ...device, ...next } : device)));
  }

  // Shared by the bulk button and the per-row "เพิ่ม" button so both authorize identically.
  function addAllPending() {
    // Deliberately keyed off every unauthorized device, not the filtered view: the button is
    // labelled with pendingCount, which is unfiltered, so adding only the search matches would
    // authorize fewer devices than the number on the button.
    addDevices(devices.filter((device) => !device.authorized).map((device) => device.serial));
  }

  function addDevices(serials: string[]) {
    if (!serials.length) return;
    setDevices((current) => {
      let nextOrder = current.filter((device) => device.authorized).length + 1;
      const wanted = new Set(serials);
      return current.map((device) => {
        if (!wanted.has(device.serial) || device.authorized) return device;
        const next = writeDeviceRegistry(device.serial, { authorized: true, shownOnPost: true, orderNumber: nextOrder });
        nextOrder += 1;
        return { ...device, ...next };
      });
    });
  }

  function removeAuthorization(serial: string) {
    updateDevice(serial, { authorized: false, shownOnPost: false });
  }

  // Writes exactly the number typed, and touches no other device. The previous version treated
  // the value as a target POSITION and rewrote every other device's number to close the gap,
  // so numbers could never be sparse or duplicated.
  function setDeviceOrderNumber(serial: string, requestedOrder: number) {
    if (!Number.isInteger(requestedOrder) || requestedOrder < 1) return;
    updateDevice(serial, { orderNumber: requestedOrder });
  }


  const authorizedDevices = sortByOrderNumber(devices.filter((device) => device.authorized));
  const shownCount = authorizedDevices.filter((device) => device.shownOnPost).length;
  // A device leaves this list the moment it is authorized and only comes back if it is removed
  // from the list above - the two sections never show the same phone at once. The header count
  // still counts EVERY device found on every scanned port (authorized ones included), because
  // that number answers "what did the scan see", not "what is left to add".
  const detectedDevices = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const pending = devices.filter((device) => !device.authorized);
    if (!normalized) return pending;
    return pending.filter((device) => (
      displaySerial(device).toLowerCase().includes(normalized)
      || String(device.adbServerPort || 5037).includes(normalized)
      || STATE_LABEL[device.state].toLowerCase().includes(normalized)
      // The model column is visible now, so it has to be searchable too.
      || String(device.model || "").toLowerCase().includes(normalized)
    ));
  }, [devices, query]);

  const pendingCount = devices.filter((device) => !device.authorized).length;
  return (
    <AppShell active="devices">
      <div className={styles.page}>
        <header className={styles.header}>
          <div>
            <h1><PanelsTopLeft />ADB Device Manager</h1>
            <p>สแกน ADB Server ทุกพอร์ต แล้วเลือกเฉพาะอุปกรณ์ที่อนุญาตให้ Blue Viral ใช้งาน</p>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.btn} onClick={refreshDevices} disabled={bridgeStatus === "checking"}>
              <RefreshCw className={bridgeStatus === "checking" ? styles.spin : ""} />สแกนทุกพอร์ต
            </button>
          </div>
        </header>

        {bridgeStatus === "offline" && (
          <div className={styles.bridgeWarning}>
            <Plug />ระบบ ADB ภายในยังไม่พร้อม กรุณาปิดโปรแกรมแล้วเปิดใหม่ จากนั้นกดสแกนอีกครั้ง
          </div>
        )}
        {scrcpyError && <div className={styles.bridgeWarning}><Smartphone />{scrcpyError}</div>}

        <div className={styles.workspace}>
          <section className={`${styles.deviceSection} ${styles.authorizedSection}`}>
            <div className={styles.sectionHeader}>
              <div>
                <h2>อุปกรณ์ที่อนุญาตให้ใช้งาน <span>{authorizedDevices.length} เครื่อง</span></h2>
                <p>เปิดสวิตช์เพื่อให้เครื่องแสดงในหน้า “โพสต์ TikTok ADB”</p>
              </div>
              <div className={styles.actions}>
                <span className={styles.postSummary}>แสดงหน้าโพสต์ {shownCount} เครื่อง</span>
              </div>
            </div>

            <div className={styles.authorizedScroll}>
              {authorizedDevices.length === 0 ? (
                <div className={styles.empty}>เลือกอุปกรณ์จากรายการด้านล่าง แล้วกด “เพิ่มอุปกรณ์ที่เลือก”</div>
              ) : (
                <div className={styles.grid}>
                  {authorizedDevices.map((device) => (
                    <AuthorizedDeviceCard
                      key={device.serial}
                      device={device}
                      onChange={(patch) => updateDevice(device.serial, patch)}
                      onMoveOrder={(orderNumber) => setDeviceOrderNumber(device.serial, orderNumber)}
                      onRemove={() => removeAuthorization(device.serial)}
                      onOpenScrcpy={() => void openScrcpy(device.serial)}
                      scrcpyPending={scrcpySerial === device.serial}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className={`${styles.strip} ${detectedOpen ? styles.stripOpen : ""}`}>
            <div className={styles.stripHead}>
              <button
                type="button"
                className={styles.stripToggle}
                aria-expanded={detectedOpen}
                aria-controls="detected-body"
                onClick={toggleDetected}
              >
                {detectedOpen ? <ChevronDown /> : <ChevronRight />}
                <span className={styles.stripTitle}>ADB ที่ตรวจพบ</span>
                {/* The count stays on the collapsed bar so shutting the strip never hides the
                    fact that something is waiting to be added. Counts every device on every
                    scanned port, authorized ones included. */}
                <span className={styles.stripCount}>
                  {devices.length} เครื่อง · {scannedPorts.length || 1} พอร์ต
                  {pendingCount ? ` · รอเพิ่ม ${pendingCount}` : devices.length ? " · เพิ่มครบแล้ว" : ""}
                </span>
              </button>
              <button type="button" className={styles.btn} onClick={refreshDevices} disabled={bridgeStatus === "checking"}>
                <RefreshCw className={bridgeStatus === "checking" ? styles.spin : ""} />สแกนใหม่
              </button>
              {pendingCount > 0 && (
                <button type="button" className={`${styles.btn} ${styles.primary}`} onClick={addAllPending}>
                  <Plus />เพิ่มทั้งหมด ({pendingCount})
                </button>
              )}
            </div>

            {detectedOpen && (
              <div className={styles.stripBody} id="detected-body">
                {pendingCount > 2 && (
                  <div className={styles.stripSearch}>
                    <input className={styles.search} placeholder="ค้นหารุ่น, UDID, Serial หรือ Port..." value={query} onChange={(event) => setQuery(event.target.value)} />
                  </div>
                )}

                <div className={styles.detectedRows}>
                  {detectedDevices.map((device) => (
                    <div key={device.serial} className={styles.detectedRow}>
                      <div className={styles.detectedWho}>
                        <span className={device.model ? styles.model : styles.modelUnknown}>{device.model || "ไม่ทราบรุ่น"}</span>
                        <span className={styles.detectedMeta}>
                          <code>{displaySerial(device)}</code>
                          <span className={styles.port}>Port {device.adbServerPort || 5037}</span>
                          <span className={`${styles.status} ${styles[STATE_CLASS[device.state]]}`}>
                            <i />
                            {/* Spelled out here rather than in a footnote: this is the one state
                                the operator has to go and fix on the phone itself. */}
                            {device.state === "unauthorized" ? "รอยืนยัน USB บนเครื่อง" : STATE_LABEL[device.state]}
                          </span>
                        </span>
                      </div>
                      <button type="button" className={styles.rowAdd} onClick={() => addDevices([device.serial])}>เพิ่ม</button>
                    </div>
                  ))}

                  {!detectedDevices.length && (
                    <div className={styles.stripEmpty}>
                      {bridgeStatus === "checking"
                        ? "กำลังสแกนทุก ADB Port..."
                        : query.trim()
                          ? "ไม่พบอุปกรณ์ที่ตรงกับคำค้นหา"
                          : devices.length
                            ? "ไม่มีเครื่องรอเพิ่ม — เสียบเครื่องใหม่แล้วกดสแกน"
                            : "ไม่พบอุปกรณ์"}
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </AppShell>
  );
}

// Live screen thumbnail for a card.
//
// Polls rather than streams: one `adb exec-out screencap -p` per tick is cheap and needs no
// extra tooling on the device, and the Bridge already serialises ADB commands so several cards
// refreshing at once queue instead of thrashing.
//
// Three things keep it from becoming a battery/ADB hog, which was the known cost of this card
// direction: it never polls an offline device, it stops entirely while the tab is hidden
// (document.visibilitychange), and a tick is skipped whenever the previous request is still in
// flight, so a slow device throttles itself instead of stacking requests.
const SCREEN_POLL_MS = 6_000;

function useDeviceScreen(serial: string, online: boolean) {
  const [src, setSrc] = useState("");
  const inFlight = useRef(false);
  const currentUrl = useRef("");

  const swap = useCallback((next: string) => {
    // Object URLs are only released when told to; without this every tick leaks a full-size PNG.
    if (currentUrl.current) URL.revokeObjectURL(currentUrl.current);
    currentUrl.current = next;
    setSrc(next);
  }, []);

  useEffect(() => {
    // Offline devices are never polled. The last frame is not cleared here on purpose - doing
    // that means a setState in the effect body; the return value below hides it instead, and
    // the frame is released by the next successful swap or by the unmount cleanup.
    if (!online) return;
    let cancelled = false;

    async function tick() {
      if (cancelled || inFlight.current || document.hidden) return;
      inFlight.current = true;
      try {
        const response = await localAdbBridgeFetch(`/devices/${encodeURIComponent(serial)}/screen`, {
          cache: "no-store",
          signal: AbortSignal.timeout(9_000),
        });
        // The Bridge answers JSON (not a PNG) when the device can't be captured — asleep,
        // unplugged mid-poll. Leave the last good frame up rather than blanking the card.
        if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) return;
        const blob = await response.blob();
        if (cancelled || !blob.size) return;
        swap(URL.createObjectURL(blob));
      } catch {
        // Bridge down or timed out - keep whatever frame is showing and try again next tick.
      } finally {
        inFlight.current = false;
      }
    }

    void tick();
    const timer = window.setInterval(() => void tick(), SCREEN_POLL_MS);
    // Fetch immediately on return instead of waiting out the interval the hidden tab skipped.
    const onVisible = () => { if (!document.hidden) void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [serial, online, swap]);

  // Release the last frame when the card unmounts.
  useEffect(() => () => { if (currentUrl.current) URL.revokeObjectURL(currentUrl.current); }, []);

  return online ? src : "";
}

function AuthorizedDeviceCard({ device, onChange, onMoveOrder, onRemove, onOpenScrcpy, scrcpyPending }: {
  device: ManagedDevice;
  onChange: (patch: Partial<DeviceRegistryEntry>) => void;
  onMoveOrder: (orderNumber: number) => void;
  onRemove: () => void;
  onOpenScrcpy: () => void;
  scrcpyPending: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(device.nickname);
  const [editingOrder, setEditingOrder] = useState(false);
  const [draftOrder, setDraftOrder] = useState(String(device.orderNumber || 1));
  const [editingCareer, setEditingCareer] = useState(false);
  const [draftCareer, setDraftCareer] = useState(device.career);
  const stateClass = STATE_CLASS[device.state];
  const visibleName = device.nickname || device.model || displaySerial(device);
  const online = device.state === "device";
  const screen = useDeviceScreen(device.serial, online);

  function saveName() {
    onChange({ nickname: draftName.trim() });
    setEditing(false);
  }

  function saveOrder() {
    const requested = Number(draftOrder);
    if (Number.isInteger(requested) && requested > 0) onMoveOrder(requested);
    setEditingOrder(false);
  }

  function saveCareer() {
    onChange({ career: draftCareer.trim() });
    setEditingCareer(false);
  }

  return (
    <article className={`${styles.card} ${device.shownOnPost ? styles.shown : ""}`}>
      <div className={styles.cardBody}>
        <button
          type="button"
          className={styles.screen}
          aria-label={`เปิด scrcpy ของ ${visibleName}`}
          title={online ? `เปิด scrcpy ของ ${visibleName}` : "เครื่องออฟไลน์"}
          disabled={!online || scrcpyPending}
          onClick={onOpenScrcpy}
        >
          {screen
            // A blob: object URL from screencap can't go through the image optimizer, and the
            // frame is replaced every few seconds - next/image would add work for no benefit.
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={screen} alt={`หน้าจอของ ${visibleName}`} />
            : <span className={styles.screenIdle}><Smartphone /></span>}
          {screen && <span className={styles.screenLive}>LIVE</span>}
        </button>

        <div className={styles.cardInfo}>
          <div className={styles.nameRow}>
            {editingOrder ? (
              <span className={styles.orderEditor}>
                <span>#</span>
                <input autoFocus type="number" min="1" step="1" value={draftOrder} onChange={(event) => setDraftOrder(event.target.value)} onBlur={saveOrder} onKeyDown={(event) => { if (event.key === "Enter") saveOrder(); if (event.key === "Escape") setEditingOrder(false); }} />
              </span>
            ) : (
              <button type="button" className={styles.orderButton} aria-label={`เปลี่ยนลำดับ ${visibleName}`} onClick={() => { setDraftOrder(String(device.orderNumber || 1)); setEditingOrder(true); }}>
                #{String(device.orderNumber || 1).padStart(2, "0")}
              </button>
            )}
            {editing ? (
              <>
                <input className={styles.nameInput} autoFocus value={draftName} placeholder={visibleName} onChange={(event) => setDraftName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") saveName(); if (event.key === "Escape") setEditing(false); }} />
                <button type="button" className={styles.iconButton} aria-label="บันทึกชื่อ" onClick={saveName}><Check /></button>
                <button type="button" className={styles.iconButton} aria-label="ยกเลิก" onClick={() => { setDraftName(device.nickname); setEditing(false); }}><X /></button>
              </>
            ) : (
              <>
                <strong>{visibleName}</strong>
                <button type="button" className={styles.editButton} aria-label={`แก้ชื่อ ${visibleName}`} onClick={() => { setDraftName(device.nickname); setEditing(true); }}><Pencil /></button>
              </>
            )}
          </div>

          <code className={styles.cardUdid}>{displaySerial(device)}</code>

          <div className={styles.genderRow}>
            <select
              className={styles.genderSelect}
              value={device.gender}
              aria-label={`เพศของ ${visibleName}`}
              title="ใช้จับคู่กับเพศของวิดีโอตอนกระจายงาน"
              onChange={(event) => onChange({ gender: event.target.value as DeviceGender })}
            >
              {GENDER_OPTIONS.map((option) => (
                <option key={option.value || "any"} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>

          <div className={styles.careerRow}>
            {editingCareer ? (
              <>
                <input
                  className={styles.careerInput}
                  autoFocus
                  maxLength={60}
                  value={draftCareer}
                  placeholder="พิมพ์อาชีพ เช่น พยาบาล"
                  aria-label={`อาชีพของ ${visibleName}`}
                  onChange={(event) => setDraftCareer(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") saveCareer(); if (event.key === "Escape") setEditingCareer(false); }}
                />
                <button type="button" className={styles.iconButton} aria-label="บันทึกอาชีพ" onClick={saveCareer}><Check /></button>
                <button type="button" className={styles.iconButton} aria-label="ยกเลิก" onClick={() => { setDraftCareer(device.career); setEditingCareer(false); }}><X /></button>
              </>
            ) : (
              <button
                type="button"
                className={`${styles.careerChip} ${device.career ? "" : styles.unset}`}
                aria-label={`แก้อาชีพของ ${visibleName}`}
                onClick={() => { setDraftCareer(device.career); setEditingCareer(true); }}
              >
                <em>อาชีพ</em><b>{device.career || "ยังไม่ตั้ง"}</b>
              </button>
            )}
          </div>

          <div className={styles.cardMeta}>
            <span className={`${styles.status} ${styles[stateClass]}`}><i />{STATE_LABEL[device.state]}</span>
            <span className={styles.port}>Port {device.adbServerPort || 5037}</span>
          </div>
        </div>
      </div>

      <div className={styles.cardFoot}>
        <label className={styles.toggle} title="แสดงในหน้าโพสต์ TikTok ADB">
          <input type="checkbox" checked={device.shownOnPost} onChange={(event) => onChange({ shownOnPost: event.target.checked })} />
          <span className={styles.toggleTrack}><span className={styles.toggleThumb} /></span>
        </label>
        <span>{device.model || "ไม่ทราบรุ่น"}</span>
        <button type="button" className={styles.removeButton} aria-label={`ยกเลิกอนุญาต ${visibleName}`} onClick={onRemove}><Trash2 />นำออก</button>
      </div>
    </article>
  );
}
