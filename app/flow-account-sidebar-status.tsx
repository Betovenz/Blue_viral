"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, RefreshCcw } from "lucide-react";
import { GoogleGIcon } from "./ui";
import { flowAccountPresentation } from "@/lib/client/flow-account-status.mjs";
import { connectFlowProvider, refreshFlowAccountStatus, useFlowAccountStatus } from "@/lib/client/flow-account-status-store";
import { grokAccountPresentation } from "@/lib/client/grok-account-status.mjs";
import { connectGrokProvider, refreshGrokAccountStatus, useGrokAccountStatus } from "@/lib/client/grok-account-status-store";
import { GROK_ENABLED } from "@/lib/client/feature-flags";
import { StatusToast } from "./shared-modals";

type BusyAction = "" | "flow-connect" | "flow-refresh" | "grok-connect" | "grok-refresh";

export function FlowAccountSidebarStatus() {
  const flowStatus = useFlowAccountStatus();
  const flow = flowAccountPresentation(flowStatus);
  const grokStatus = useGrokAccountStatus();
  const grok = grokAccountPresentation(grokStatus);
  const [busy, setBusy] = useState<BusyAction>("");
  const [notice, setNotice] = useState<{ message: string; tone: "success" | "error" }>({ message: "", tone: "success" });

  useEffect(() => {
    if (!notice.message) return;
    const timer = window.setTimeout(() => setNotice((current) => ({ ...current, message: "" })), 3600);
    return () => window.clearTimeout(timer);
  }, [notice.message]);

  const connectFlow = async () => {
    if (busy) return;
    setBusy("flow-connect");
    try {
      await connectFlowProvider();
      setNotice({ message: "Google Flow connection was refreshed.", tone: "success" });
    } catch (reason) {
      setNotice({ message: reason instanceof Error ? reason.message : "Google Flow could not be opened.", tone: "error" });
    } finally {
      setBusy("");
    }
  };

  const refreshFlow = async () => {
    if (busy) return;
    setBusy("flow-refresh");
    await refreshFlowAccountStatus(undefined, true);
    setBusy("");
  };

  const connectGrok = async () => {
    if (busy) return;
    setBusy("grok-connect");
    try {
      await connectGrokProvider();
      setNotice({ message: "Grok connection was refreshed.", tone: "success" });
    } catch (reason) {
      setNotice({ message: reason instanceof Error ? reason.message : "Grok connection could not be opened.", tone: "error" });
    } finally {
      setBusy("");
    }
  };

  const refreshGrok = async () => {
    if (busy) return;
    setBusy("grok-refresh");
    await refreshGrokAccountStatus(undefined, true);
    setBusy("");
  };

  return <>
    <div className="sidebar-status-list">
      <div
        className={`sidebar-status-row flow ${busy === "flow-connect" ? "connecting" : flow.tone}`}
        role="status"
        aria-live="polite"
        aria-label={`Google Flow ${busy === "flow-connect" ? "Connecting" : flow.connection}, ${flow.account}, ${flow.credits}`}
      >
        <span className="sidebar-status-dot" aria-hidden="true" />
        <div className="sidebar-status-col">
          <strong><GoogleGIcon />Google Flow{flowStatus.authenticated
            ? ` (คงเหลือ : ${flowStatus.remainingCredits ?? "กำลังตรวจสอบ"} credit)`
            : ""}</strong>
          <span title={flow.account}>{flow.account}</span>
        </div>
        {flow.canConnect ? (
          <button type="button" className="sidebar-status-link" disabled={Boolean(busy)} onClick={() => void connectFlow()}>
            {busy === "flow-connect" ? <LoaderCircle className="spin" /> : "เชื่อมต่อ"}
          </button>
        ) : (
          <button type="button" className="sidebar-status-refresh" disabled={Boolean(busy)} aria-label="Refresh Google Flow connection" title="Refresh connection" onClick={() => void refreshFlow()}>
            <RefreshCcw className={busy === "flow-refresh" ? "spin" : ""} />
          </button>
        )}
      </div>

      {GROK_ENABLED && <div
        className={`sidebar-status-row grok ${busy === "grok-connect" ? "connecting" : grok.tone}`}
        role="status"
        aria-live="polite"
        aria-label={`Grok ${busy === "grok-connect" ? "Connecting" : grok.connection}, ${grok.account}`}
      >
        <span className="sidebar-status-dot" aria-hidden="true" />
        <div className="sidebar-status-col">
          <strong>Grok</strong>
          <span title={grok.account}>{grok.account}</span>
        </div>
        {grok.canConnect ? (
          <button type="button" className="sidebar-status-link" disabled={Boolean(busy)} onClick={() => void connectGrok()}>
            {busy === "grok-connect" ? <LoaderCircle className="spin" /> : "เชื่อมต่อ"}
          </button>
        ) : (
          <button type="button" className="sidebar-status-refresh" disabled={Boolean(busy)} aria-label="Refresh Grok connection" title="Refresh connection" onClick={() => void refreshGrok()}>
            <RefreshCcw className={busy === "grok-refresh" ? "spin" : ""} />
          </button>
        )}
      </div>}
    </div>

    <StatusToast message={notice.message} tone={notice.tone} onClose={() => setNotice((current) => ({ ...current, message: "" }))} />
  </>;
}
