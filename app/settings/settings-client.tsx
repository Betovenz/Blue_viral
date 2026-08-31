"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  LoaderCircle,
  Save,
  Settings,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { localBridgeFetch } from "../../lib/client/local-bridge";
import { ConfirmModal } from "../shared-modals";
import { AppShell } from "../ui";

type ProviderKey = "openai" | "openrouter" | "gemini" | "kie";
type ProviderStatus = { provider: ProviderKey; configured: boolean; masked: string | null; updatedAt: string | null };
type StatusMap = Record<ProviderKey, ProviderStatus>;
type Notice = { tone: "success" | "error" | "info"; text: string } | null;
// Replaces window.confirm() — see ConfirmModal in ../shared-modals.
type PendingConfirm = { title: string; message: string; confirmLabel?: string; tone?: "danger" | "primary"; onConfirm: () => void };

const PROVIDERS: Array<{ key: ProviderKey; name: string; description: string; placeholder: string }> = [
  { key: "openai", name: "OpenAI", description: "คิด 5 Hashtag จากชื่อวิดีโอ และวางบท/รูปแบบเรื่องตามอารมณ์ภาพยนตร์", placeholder: "sk-…" },
  { key: "openrouter", name: "OpenRouter", description: "ตัวเลือกสำรองสำหรับคิด Hashtag บท และ Storyboard เมื่อไม่ใช้ OpenAI", placeholder: "sk-or-…" },
  { key: "gemini", name: "Gemini", description: "ช่วยคิด Hashtag บท และรูปแบบเนื้อเรื่องให้ตรงกับอารมณ์ภาพยนตร์", placeholder: "AIza…" },
  { key: "kie", name: "KIE.ai", description: "API สำหรับงานสร้างภาพ วิดีโอ และเครื่องมือสื่อของ KIE", placeholder: "วาง KIE API key…" },
];

const EMPTY_STATUS = Object.fromEntries(PROVIDERS.map(({ key }) => [key, {
  provider: key, configured: false, masked: null, updatedAt: null,
}])) as StatusMap;

function errorText(value: unknown) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value && typeof value.message === "string") return value.message;
  return "เกิดข้อผิดพลาด กรุณาลองใหม่";
}

async function envelope<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null) as { ok?: boolean; data?: T; error?: unknown } | null;
  if (response.status === 404) throw new Error("Bridge ยังไม่โหลดระบบ API Keys กรุณาปิดและเปิด Blue Viral ใหม่หนึ่งครั้ง");
  if (!response.ok || payload?.ok !== true || !payload.data) throw new Error(errorText(payload?.error));
  return payload.data;
}

export function SettingsClient() {
  const [status, setStatus] = useState<StatusMap>(EMPTY_STATUS);
  const [keys, setKeys] = useState<Record<ProviderKey, string>>({ openai: "", openrouter: "", gemini: "", kie: "" });
  const [visible, setVisible] = useState<Record<ProviderKey, boolean>>({ openai: false, openrouter: false, gemini: false, kie: false });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<ProviderKey | null>(null);
  const [deleting, setDeleting] = useState<ProviderKey | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [providerNotice, setProviderNotice] = useState<Partial<Record<ProviderKey, Notice>>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const hasInput = useMemo(() => Object.values(keys).some((value) => value.trim()), [keys]);

  useEffect(() => {
    let active = true;
    localBridgeFetch("/api/settings/api-keys", { cache: "no-store", signal: AbortSignal.timeout(5_000) })
      .then((response) => envelope<{ providers: StatusMap }>(response))
      .then((data) => { if (active) setStatus({ ...EMPTY_STATUS, ...data.providers }); })
      .catch((error) => { if (active) setNotice({ tone: "error", text: errorText(error) }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function saveKeys() {
    const pending = Object.fromEntries(Object.entries(keys).filter(([, value]) => value.trim()));
    if (!Object.keys(pending).length) {
      setNotice({ tone: "error", text: "กรุณากรอก API key อย่างน้อยหนึ่งช่อง" });
      return;
    }
    setSaving(true);
    setNotice({ tone: "info", text: "กำลังบันทึก API key…" });
    try {
      const data = await envelope<{ providers: StatusMap }>(await localBridgeFetch("/api/settings/api-keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys: pending }),
        signal: AbortSignal.timeout(20_000),
      }));
      setStatus({ ...EMPTY_STATUS, ...data.providers });
      setKeys({ openai: "", openrouter: "", gemini: "", kie: "" });
      setNotice({ tone: "success", text: "บันทึก API key แบบเข้ารหัสเรียบร้อยแล้ว" });
    } catch (error) {
      setNotice({ tone: "error", text: errorText(error) });
    } finally {
      setSaving(false);
    }
  }

  async function testProvider(provider: ProviderKey) {
    if (!keys[provider].trim() && !status[provider].configured) {
      setProviderNotice((current) => ({ ...current, [provider]: { tone: "error", text: "กรุณากรอกหรือบันทึก API key ก่อนทดสอบ" } }));
      return;
    }
    setTesting(provider);
    setProviderNotice((current) => ({ ...current, [provider]: { tone: "info", text: "กำลังทดสอบการเชื่อมต่อ…" } }));
    try {
      const data = await envelope<{ message: string }>(await localBridgeFetch("/api/settings/api-keys/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, key: keys[provider].trim() || undefined }),
        signal: AbortSignal.timeout(20_000),
      }));
      setProviderNotice((current) => ({ ...current, [provider]: { tone: "success", text: data.message } }));
    } catch (error) {
      setProviderNotice((current) => ({ ...current, [provider]: { tone: "error", text: errorText(error) } }));
    } finally {
      setTesting(null);
    }
  }

  function deleteProvider(provider: ProviderKey) {
    setPendingConfirm({
      title: "ลบ API key",
      message: `ลบ API key ของ ${PROVIDERS.find((row) => row.key === provider)?.name || provider} ใช่หรือไม่?`,
      confirmLabel: "ลบ",
      tone: "danger",
      onConfirm: () => doDeleteProvider(provider),
    });
  }

  async function doDeleteProvider(provider: ProviderKey) {
    setDeleting(provider);
    try {
      const data = await envelope<{ providers: StatusMap }>(await localBridgeFetch("/api/settings/api-keys/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider }),
        signal: AbortSignal.timeout(10_000),
      }));
      setStatus({ ...EMPTY_STATUS, ...data.providers });
      setKeys((current) => ({ ...current, [provider]: "" }));
      setProviderNotice((current) => ({ ...current, [provider]: { tone: "success", text: "ลบ API key แล้ว" } }));
    } catch (error) {
      setProviderNotice((current) => ({ ...current, [provider]: { tone: "error", text: errorText(error) } }));
    } finally {
      setDeleting(null);
    }
  }

  return <>
    <AppShell active="settings">
    <div className="page settings-page">
      <header className="page-head settings-head">
        <div><h1>Setting API</h1><p>จัดการ API Key ที่ใช้กับ Blue Viral</p></div>
        <span className="settings-section-chip"><Settings /> API Keys</span>
      </header>

      <section className="settings-security" aria-label="API key security">
        <ShieldCheck />
        <div><strong>เก็บคีย์อย่างปลอดภัยในเครื่องนี้</strong><span>API Key ถูกเข้ารหัสด้วยบัญชี Windows ปัจจุบัน ค่าจริงจะไม่ถูกส่งกลับมาแสดงบนหน้าเว็บ</span></div>
      </section>

      {notice && <div className={`settings-notice ${notice.tone}`} role="status">
        {notice.tone === "success" ? <CheckCircle2 /> : notice.tone === "error" ? <AlertCircle /> : <LoaderCircle className="spin" />}
        <span>{notice.text}</span>
      </div>}

      <section className="settings-api-panel panel" aria-labelledby="api-keys-title">
        <div className="settings-panel-head">
          <div><span className="settings-panel-icon"><KeyRound /></span><div><h2 id="api-keys-title">API Keys</h2><p>กรอกเฉพาะคีย์ที่ต้องการเพิ่มหรือเปลี่ยน ช่องว่างจะไม่ทับค่าเดิม</p></div></div>
          <span className="settings-count">{Object.values(status).filter((row) => row.configured).length}/4 พร้อมใช้</span>
        </div>

        <p className="settings-prompt-priority">เมื่อบันทึกคีย์ ระบบใช้ช่วยคิด 5 Hashtag จากชื่อวิดีโอ และช่วยวางบท/รูปแบบเนื้อเรื่อง/Storyboard ตามอารมณ์ภาพยนตร์ในโหมด API ช่วยคิด โดยเรียง OpenAI → OpenRouter → Gemini ส่วน KIE.ai ใช้เฉพาะงานสื่อ</p>

        <div className="settings-provider-grid" aria-busy={loading}>
          {PROVIDERS.map((provider) => {
            const row = status[provider.key];
            const feedback = providerNotice[provider.key];
            const isTesting = testing === provider.key;
            const isDeleting = deleting === provider.key;
            return <article className="settings-provider" key={provider.key}>
              <div className="settings-provider-head">
                <div><span className={`settings-provider-mark ${provider.key}`}>{provider.name.slice(0, 1)}</span><div><h3>{provider.name}</h3><p>{provider.description}</p></div></div>
                <span className={`settings-key-state ${row.configured ? "configured" : "empty"}`}>
                  {loading ? "กำลังโหลด…" : row.configured ? `บันทึกแล้ว ${row.masked || ""}` : "ยังไม่ได้ตั้งค่า"}
                </span>
              </div>

              <label className="settings-key-label" htmlFor={`api-key-${provider.key}`}>API Key</label>
              <div className="settings-key-input">
                <input
                  id={`api-key-${provider.key}`}
                  type={visible[provider.key] ? "text" : "password"}
                  value={keys[provider.key]}
                  placeholder={provider.placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setKeys((current) => ({ ...current, [provider.key]: event.target.value }))}
                />
                <button type="button" onClick={() => setVisible((current) => ({ ...current, [provider.key]: !current[provider.key] }))} aria-label={visible[provider.key] ? "ซ่อน API key" : "แสดง API key"} title={visible[provider.key] ? "ซ่อน" : "แสดง"}>
                  {visible[provider.key] ? <EyeOff /> : <Eye />}
                </button>
              </div>

              <div className="settings-provider-actions">
                <button type="button" className="settings-test" onClick={() => testProvider(provider.key)} disabled={isTesting || saving || isDeleting}>
                  {isTesting ? <LoaderCircle className="spin" /> : <FlaskConical />} Test API
                </button>
                {row.configured && <button type="button" className="settings-delete" onClick={() => deleteProvider(provider.key)} disabled={isDeleting || saving || isTesting}>
                  {isDeleting ? <LoaderCircle className="spin" /> : <Trash2 />} ลบ
                </button>}
              </div>
              {feedback && <p className={`settings-provider-feedback ${feedback.tone}`} role="status">
                {feedback.tone === "success" ? <CheckCircle2 /> : feedback.tone === "error" ? <AlertCircle /> : <LoaderCircle className="spin" />}
                {feedback.text}
              </p>}
            </article>;
          })}
        </div>

        <div className="settings-save-bar">
          <p><ShieldCheck /> กด Test ได้ทั้งคีย์ที่เพิ่งกรอกและคีย์ที่บันทึกไว้แล้ว</p>
          <button type="button" className="primary settings-save" onClick={saveKeys} disabled={!hasInput || saving || Boolean(testing) || Boolean(deleting)}>
            {saving ? <LoaderCircle className="spin" /> : <Save />} {saving ? "กำลังบันทึก…" : "บันทึก API Keys"}
          </button>
        </div>
      </section>
    </div>
    </AppShell>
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
  </>;
}
