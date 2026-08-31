"use client";

import { useEffect, useMemo, useState } from "react";
import { PanelsTopLeft, Plug, RefreshCw, Smartphone } from "lucide-react";
import { AppShell } from "../ui";
import { readDeviceRegistry, writeDeviceRegistry, type DeviceRegistryEntry } from "./device-registry-store";
import styles from "./device-manager.module.css";

const ADB_BRIDGE_URL = "http://127.0.0.1:23480";

type BridgeDevice = { serial: string; state: "device" | "unauthorized" | "offline"; model: string | null };
type ManagedDevice = BridgeDevice & DeviceRegistryEntry;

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

export default function DeviceManagerClient() {
  const [devices, setDevices] = useState<ManagedDevice[]>([]);
  const [bridgeStatus, setBridgeStatus] = useState<"checking" | "connected" | "offline">("checking");
  const [query, setQuery] = useState("");
  const [scrcpyError, setScrcpyError] = useState("");
  const [scrcpySerial, setScrcpySerial] = useState("");

  async function refreshDevices() {
    setBridgeStatus("checking");
    try {
      const res = await fetch(`${ADB_BRIDGE_URL}/devices`, { signal: AbortSignal.timeout(4000) });
      const data: { ok: boolean; devices?: BridgeDevice[]; error?: string } = await res.json();
      if (!data.ok || !data.devices) {
        setBridgeStatus("offline");
        return;
      }
      setBridgeStatus("connected");
      setDevices(data.devices.map((d) => ({ ...d, ...readDeviceRegistry(d.serial) })));
    } catch {
      setBridgeStatus("offline");
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshDevices();
  }, []);

  useEffect(() => {
    if (!scrcpyError) return;
    const timer = window.setTimeout(() => setScrcpyError(""), 5000);
    return () => window.clearTimeout(timer);
  }, [scrcpyError]);

  async function openScrcpy(serial: string) {
    setScrcpyError("");
    setScrcpySerial(serial);
    try {
      const res = await fetch(`${ADB_BRIDGE_URL}/devices/${encodeURIComponent(serial)}/scrcpy`, {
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
    writeDeviceRegistry(serial, patch);
    setDevices((prev) => prev.map((d) => (d.serial === serial ? { ...d, ...patch } : d)));
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return devices;
    return devices.filter((d) => (
      d.serial.toLowerCase().includes(q)
      || (d.model || "").toLowerCase().includes(q)
      || d.nickname.toLowerCase().includes(q)
    ));
  }, [devices, query]);

  const shownCount = devices.filter((d) => d.shownOnPost).length;

  return (
    <AppShell active="devices">
      <div className={styles.page}>
        <header className={styles.header}>
          <div>
            <h1><PanelsTopLeft />Device Manager</h1>
            <p>จัดการอุปกรณ์ ADB ที่เชื่อมต่ออยู่ — ตั้งชื่อเล่น และเลือกว่าเครื่องไหนจะไปแสดงในหน้า &quot;โพสต์ TikTok ADB&quot;</p>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.btn} onClick={refreshDevices}>
              <RefreshCw />สแกนใหม่
            </button>
          </div>
        </header>

        {bridgeStatus === "offline" && (
          <div className={styles.bridgeWarning}>
            <Plug />
            ไม่ได้เชื่อมต่อ ADB Bridge — รัน <code>npm run dev:adb-bridge</code> แล้วกด สแกนใหม่
          </div>
        )}

        {scrcpyError && (
          <div className={styles.bridgeWarning}>
            <Smartphone />
            {scrcpyError}
          </div>
        )}

        <div className={styles.toolbar}>
          <input
            className={styles.search}
            placeholder="ค้นหาชื่อเครื่อง, รุ่น หรือ UDID..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className={styles.summary}>
            พบ {devices.length} เครื่อง — แสดงในหน้า Post อยู่ {shownCount} เครื่อง
          </span>
        </div>

        <div className={styles.gridScroll}>
          {filtered.length === 0 ? (
            <div className={styles.empty}>
              {devices.length === 0
                ? (bridgeStatus === "checking" ? "กำลังสแกนอุปกรณ์..." : "ไม่พบอุปกรณ์ — เชื่อม USB แล้วเปิด USB debugging")
                : "ไม่พบเครื่องที่ตรงกับคำค้นหา"}
            </div>
          ) : (
            <div className={styles.grid}>
              {filtered.map((device) => (
                <DeviceCard
                  key={device.serial}
                  device={device}
                  onChange={(patch) => updateDevice(device.serial, patch)}
                  onOpenScrcpy={() => void openScrcpy(device.serial)}
                  scrcpyPending={scrcpySerial === device.serial}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}

function DeviceCard({ device, onChange, onOpenScrcpy, scrcpyPending }: {
  device: ManagedDevice;
  onChange: (patch: Partial<DeviceRegistryEntry>) => void;
  onOpenScrcpy: () => void;
  scrcpyPending: boolean;
}) {
  const stateClass = STATE_CLASS[device.state];
  return (
    <div className={`${styles.card} ${device.shownOnPost ? styles.shown : ""}`}>
      <div className={styles.cardTop}>
        <button
          type="button"
          className={styles.cardIcon}
          title="เปิด scrcpy — ควบคุมหน้าจอเครื่องนี้แบบสด"
          disabled={device.state !== "device" || scrcpyPending}
          onClick={onOpenScrcpy}
        >
          <Smartphone />
        </button>
        <label className={styles.toggle} title="แสดงในหน้าโพสต์ TikTok ADB">
          <input
            type="checkbox"
            checked={device.shownOnPost}
            onChange={(e) => onChange({ shownOnPost: e.target.checked })}
          />
          <span className={styles.toggleTrack}><span className={styles.toggleThumb} /></span>
        </label>
      </div>
      <div>
        <input
          className={styles.cardTitle}
          value={device.nickname}
          placeholder={device.model || device.serial}
          onChange={(e) => onChange({ nickname: e.target.value })}
        />
        <div className={styles.cardUdid}>{device.serial}</div>
      </div>
      <div className={`${styles.cardState} ${styles[stateClass]}`}>
        <span className={`${styles.statusDot} ${styles[stateClass]}`} />
        {STATE_LABEL[device.state]}
      </div>
      <div className={styles.cardFoot}>
        <span className={styles.cardFootLabel}>{device.model || "—"}</span>
      </div>
    </div>
  );
}
