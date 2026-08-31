// Grok is built but not in use yet, so it is hidden from the popup rather than removed —
// the provider plumbing (background.js, provider-status.js) is untouched and flipping this
// back to true restores the row. Mirrors GROK_ENABLED in the web app's lib/client/feature-flags.ts.
const GROK_ENABLED = false;

const LABELS = {
  google_flow: "Google Flow",
  ...(GROK_ENABLED ? { grok: "Grok" } : {}),
  tiktok: "TikTok",
};

const version = document.getElementById("version");
const bridgeDot = document.getElementById("bridgeDot");
const connectionLabel = document.getElementById("connectionLabel");
const connectionDetail = document.getElementById("connectionDetail");
const providers = document.getElementById("providers");
const reconnect = document.getElementById("reconnect");
const flowState = document.getElementById("flowState");
const flowConnect = document.getElementById("flowConnect");
let currentFlowState = "offline";

version.textContent = `v${chrome.runtime.getManifest().version}`;

function renderConnection(connected, port) {
  bridgeDot.classList.toggle("connected", connected);
  connectionLabel.textContent = connected ? "Connected" : "Offline";
  connectionDetail.textContent = connected && port ? `Blue Viral · 127.0.0.1:${port}` : "Blue Viral Bridge not connected";
}

function readableState(status) {
  if (!status?.tabOpen) return "Tab closed";
  if (status.loginState === "signed_in") return "Signed in";
  if (status.loginState === "signed_out") return "Signed out";
  return "Login unknown";
}

function renderProviders(statuses = {}) {
  providers.textContent = "";
  for (const [provider, label] of Object.entries(LABELS)) {
    if (provider === "google_flow") continue;
    const status = statuses[provider] || { tabOpen: false, loginState: "unknown" };
    const item = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = `status-dot ${status.loginState}`;

    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "provider-name";
    name.textContent = label;
    const state = document.createElement("div");
    state.className = "provider-state";
    state.textContent = readableState(status);
    text.append(name, state);

    const open = document.createElement("button");
    open.type = "button";
    open.textContent = status.tabOpen ? "Focus" : "Open";
    open.addEventListener("click", async () => {
      open.disabled = true;
      await chrome.runtime.sendMessage({ type: "blueviral.popup.openProvider", provider });
      open.disabled = false;
      await refresh();
    });
    item.append(dot, text, open);
    providers.appendChild(item);
  }
}

function renderFlow(flow = {}) {
  currentFlowState = ["connected", "needs_login", "offline"].includes(flow.state)
    ? flow.state
    : "offline";
  flowState.textContent = currentFlowState === "connected"
    ? "Connected"
    : currentFlowState === "needs_login"
      ? "Needs Login"
      : "Offline";
  flowState.className = currentFlowState;
  flowConnect.textContent = currentFlowState === "connected" ? "Refresh / Focus" : "Open / Login";
  flowConnect.disabled = currentFlowState === "offline";
}

async function refresh() {
  try {
    const status = await chrome.runtime.sendMessage({ type: "blueviral.popup.status" });
    renderConnection(Boolean(status?.connected), status?.port);
    renderProviders(status?.providers);
    renderFlow(status?.flow);
  } catch {
    renderConnection(false, null);
    renderProviders();
    renderFlow({ state: "offline" });
  }
}

reconnect.addEventListener("click", async () => {
  reconnect.disabled = true;
  connectionLabel.textContent = "Checking Connection";
  try {
    await chrome.runtime.sendMessage({ type: "blueviral.popup.reconnect" });
    setTimeout(() => void refresh(), 900);
  } finally {
    setTimeout(() => { reconnect.disabled = false; }, 900);
  }
});

flowConnect.addEventListener("click", async () => {
  flowConnect.disabled = true;
  flowState.textContent = currentFlowState === "connected" ? "Refreshing" : "Waiting for Login";
  try {
    await chrome.runtime.sendMessage({ type: "blueviral.popup.connectFlow" });
  } finally {
    await refresh();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.providerStatus) renderProviders(changes.providerStatus.newValue);
  if (changes.connected || changes.port) void refresh();
});

void refresh();
