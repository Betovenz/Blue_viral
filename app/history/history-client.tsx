"use client";

import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2, Clock3, Film, LoaderCircle, PlayCircle, Plug, RefreshCw, Smartphone, XCircle, Globe2,
} from "lucide-react";
import { AppShell } from "../ui";
import { localBridgeFetch } from "../../lib/client/local-bridge";
import { hydrateDeviceRegistry, readDeviceRegistry } from "../device-manager/device-registry-store";
import styles from "./history.module.css";

const ADB_BRIDGE_URL = "http://127.0.0.1:23480";

type Source = "queue" | "results" | "adb" | "web";
type Status = "success" | "failed" | "processing";
type HistoryEvent = { id: string; date: Date; src: Source; title: string; status: Status; device?: string };

const SOURCE_META: Record<Source, { label: string; icon: React.ReactNode }> = {
  queue: { label: "สร้างโปรเจกต์", icon: <Film /> },
  results: { label: "ผลลัพธ์วิดีโอ", icon: <PlayCircle /> },
  adb: { label: "โพสต์ TikTok ADB", icon: <Smartphone /> },
  web: { label: "โพสต์ TikTok Web", icon: <Globe2 /> },
};

const STATUS_META: Record<Status, { label: string; icon: React.ReactNode }> = {
  success: { label: "สำเร็จ", icon: <CheckCircle2 /> },
  failed: { label: "ล้มเหลว", icon: <XCircle /> },
  processing: { label: "กำลังทำ", icon: <LoaderCircle className="spin" /> },
};

function queueStatus(status: string): Status {
  if (status === "completed") return "success";
  if (status === "failed" || status === "stopped") return "failed";
  return "processing";
}
function resultStatus(status: string): Status {
  if (status === "completed") return "success";
  if (status === "failed") return "failed";
  return "processing";
}

function dayLabel(d: Date) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const cmp = new Date(d); cmp.setHours(0, 0, 0, 0);
  const diffDays = Math.round((today.getTime() - cmp.getTime()) / 86_400_000);
  if (diffDays === 0) return "วันนี้";
  if (diffDays === 1) return "เมื่อวาน";
  return d.toLocaleDateString("th-TH", { day: "numeric", month: "long", year: "numeric" });
}
function timeLabel(d: Date) {
  return d.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export default function HistoryClient() {
  const [events, setEvents] = useState<HistoryEvent[] | null>(null);
  const [adbOffline, setAdbOffline] = useState(false);
  const [webOffline, setWebOffline] = useState(false);
  const [query, setQuery] = useState("");
  const [activeSrc, setActiveSrc] = useState<Source | "all">("all");
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setAdbOffline(false);
    setWebOffline(false);
    const titleById: Record<string, string> = {};
    const collected: HistoryEvent[] = [];

    // Results — also builds the id->title map the ADB source needs (appendPostHistory only
    // ever stores the Result's id, not a human title).
    try {
      const res = await fetch("/api/results", { cache: "no-store" });
      const payload = await res.json() as { ok?: boolean; data?: { results?: {
        id: string; status: string; createdAt: string; projectTitle: string;
      }[] } };
      for (const row of payload.data?.results || []) {
        titleById[row.id] = row.projectTitle;
        collected.push({
          id: `results:${row.id}`, date: new Date(row.createdAt), src: "results",
          title: row.projectTitle, status: resultStatus(row.status),
        });
      }
    } catch { /* Results API is server-hosted — a failure here is a real outage, not "offline bridge" */ }

    // Queue (Create Project generation jobs)
    try {
      const res = await fetch("/api/queue", { cache: "no-store" });
      const payload = await res.json() as { ok?: boolean; data?: { queueItems?: {
        id: string; status: string; completedAt: string | null; stoppedAt: string | null;
        startedAt: string | null; enqueuedAt: string;
        snapshot?: { project?: { title?: string } };
      }[] } };
      for (const row of payload.data?.queueItems || []) {
        const at = row.completedAt || row.stoppedAt || row.startedAt || row.enqueuedAt;
        collected.push({
          id: `queue:${row.id}`, date: new Date(at), src: "queue",
          title: row.snapshot?.project?.title || "โปรเจกต์ไม่มีชื่อ", status: queueStatus(row.status),
        });
      }
    } catch { /* server-hosted — real outage */ }

    // TikTok ADB — from the ADB bridge's own post-history JSON store.
    // Nicknames come from the Bridge-side device registry; without this the rows would fall back
    // to raw ADB serials.
    await hydrateDeviceRegistry();
    try {
      const res = await fetch(`${ADB_BRIDGE_URL}/post-history`, { signal: AbortSignal.timeout(4_000) });
      const payload = await res.json() as { ok?: boolean; events?: {
        id: string; deviceId: string; fileName: string; status: string; postedAt: string;
      }[] };
      if (!payload.ok) throw new Error("adb bridge offline");
      for (const row of payload.events || []) {
        const registry = readDeviceRegistry(row.deviceId);
        collected.push({
          id: `adb:${row.id}`, date: new Date(row.postedAt), src: "adb",
          title: titleById[row.fileName] || row.fileName,
          status: row.status === "success" ? "success" : "failed",
          device: registry.nickname || row.deviceId,
        });
      }
    } catch {
      setAdbOffline(true);
    }

    // TikTok Web — a separate local bridge (port auto-discovered), reachable only while the
    // Blue Viral desktop app / extension is running. Its log stream is coarser (mixed step
    // events, not one row per post) — level "error" is the only reliable failure signal.
    try {
      const res = await localBridgeFetch("/api/tiktok/post-web/logs?limit=100");
      const payload = await res.json() as { ok?: boolean; data?: { logs?: {
        id: string; at: string; level: "info" | "warn" | "error"; stage: string; message: string;
      }[] } };
      if (!payload.ok) throw new Error("web bridge offline");
      for (const row of payload.data?.logs || []) {
        collected.push({
          id: `web:${row.id}`, date: new Date(row.at), src: "web",
          title: row.message || row.stage, status: row.level === "error" ? "failed" : "success",
        });
      }
    } catch {
      setWebOffline(true);
    }

    collected.sort((a, b) => b.date.getTime() - a.date.getTime());
    setEvents(collected);
    setLoading(false);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh();
  }, []);

  const filtered = useMemo(() => {
    if (!events) return [];
    const q = query.trim().toLowerCase();
    return events.filter((e) => (
      (activeSrc === "all" || e.src === activeSrc)
      && (!q || e.title.toLowerCase().includes(q))
    ));
  }, [events, query, activeSrc]);

  const grouped = useMemo(() => {
    const map = new Map<string, HistoryEvent[]>();
    for (const e of filtered) {
      const key = dayLabel(e.date);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(e);
    }
    return [...map.entries()];
  }, [filtered]);

  return (
    <AppShell active="history">
      <div className={styles.page}>
        <header className={styles.header}>
          <div>
            <h1><Clock3 />History</h1>
            <p>ไทม์ไลน์รวมกิจกรรมจากทุกฟีเจอร์ — สร้างโปรเจกต์ · ผลลัพธ์วิดีโอ · โพสต์ TikTok ADB · โพสต์ TikTok Web</p>
          </div>
          <button type="button" className={styles.btn} onClick={refresh} disabled={loading}>
            <RefreshCw />{loading ? "กำลังโหลด..." : "รีเฟรช"}
          </button>
        </header>

        {adbOffline && (
          <div className={styles.bridgeWarning}>
            <Plug />ไม่ได้เชื่อมต่อ ADB Bridge — ประวัติโพสต์ TikTok ADB จะไม่แสดง จนกว่าจะรัน <code>npm run dev:adb-bridge</code>
          </div>
        )}
        {webOffline && (
          <div className={styles.bridgeWarning}>
            <Plug />ไม่ได้เชื่อมต่อ Local Bridge — ประวัติโพสต์ TikTok Web จะไม่แสดง จนกว่า Blue Viral desktop/extension จะเชื่อมต่อ
          </div>
        )}

        <div className={styles.toolbar}>
          <input
            className={styles.search}
            placeholder="ค้นหาชื่อโปรเจกต์..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className={styles.filterChips}>
            <button type="button" className={`${styles.filterChip} ${activeSrc === "all" ? styles.active : ""}`} onClick={() => setActiveSrc("all")}>ทั้งหมด</button>
            {(Object.keys(SOURCE_META) as Source[]).map((key) => (
              <button
                key={key}
                type="button"
                className={`${styles.filterChip} ${activeSrc === key ? styles.active : ""}`}
                onClick={() => setActiveSrc(key)}
              >{SOURCE_META[key].icon}{SOURCE_META[key].label}</button>
            ))}
          </div>
          <span className={styles.summary}>{filtered.length} รายการ</span>
        </div>

        <div className={styles.scroll}>
          {events === null ? (
            <div className={styles.empty}>กำลังโหลด...</div>
          ) : grouped.length === 0 ? (
            <div className={styles.empty}>ยังไม่มีกิจกรรม</div>
          ) : grouped.map(([label, items]) => (
            <div className={styles.day} key={label}>
              <div className={styles.dayLabel}>{label}</div>
              <div className={styles.timeline}>
                {items.map((item) => (
                  <div className={`${styles.item} ${styles[item.status]}`} key={item.id}>
                    <div className={styles.card}>
                      <span className={styles.time}>{timeLabel(item.date)}</span>
                      <div className={styles.body}>
                        <div className={styles.title}>{item.title}</div>
                        <div className={styles.meta}>
                          <span className={`${styles.srcTag} ${styles[item.src]}`}>
                            {SOURCE_META[item.src].icon}{SOURCE_META[item.src].label}
                          </span>
                          {item.device && <span className={styles.deviceMeta}><Smartphone />{item.device}</span>}
                        </div>
                      </div>
                      <span className={`${styles.statusPill} ${styles[item.status]}`}>
                        {STATUS_META[item.status].icon}{STATUS_META[item.status].label}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </AppShell>
  );
}
