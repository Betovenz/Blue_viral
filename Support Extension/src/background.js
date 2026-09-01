import { ReconnectingWS } from "./lib/ws-client.js";
import {
  ACTION,
  EXTENSION_ROLE,
  MSG,
  PROTOCOL_VERSION,
  REQUIRED_TIKTOK_CAPABILITIES,
  envelope,
  resolveWsUrl,
  validateInboundEnvelope,
} from "./lib/protocol.js";

const TIKTOK_HOME = "https://www.tiktok.com/";
const TIKTOK_UPLOAD = "https://www.tiktok.com/tiktokstudio/upload";
const TIKTOK_PATTERNS = ["https://*.tiktok.com/*"];
const STATUS_REQUEST = "blueviral.status.request";
const PROVIDER_UPDATE = "blueviral.provider.status";
const ALARM_NAME = "blueviral.tiktok.bridge.keepalive";
const SESSION_COOKIES = new Set(["sessionid", "sessionid_ss", "sid_tt"]);
let providerCache = {};
const wakeTabIds = new Map();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function extensionProfile() {
  const stored = await chrome.storage.local.get(["installId", "profileLabel", "installCreatedAt"]);
  const installId = typeof stored.installId === "string" && /^[A-Za-z0-9-]{16,128}$/.test(stored.installId)
    ? stored.installId
    : crypto.randomUUID();
  const profileLabel = typeof stored.profileLabel === "string" && stored.profileLabel.trim()
    ? stored.profileLabel.trim().slice(0, 80)
    : `TikTok Chrome ${installId.slice(-4)}`;
  const installCreatedAt = stored.installCreatedAt || new Date().toISOString();
  await chrome.storage.local.set({ installId, profileLabel, installCreatedAt });
  return { installId, profileLabel, installCreatedAt };
}

const bus = new ReconnectingWS(resolveWsUrl, {
  onOpen: (diagnostic) => void handleOpen(diagnostic),
  onMessage: (message) => void handleInbound(message),
  onClose: (diagnostic) => void recordDisconnect(diagnostic),
  onProtocolError: () => sendError(null, "invalid protocol message"),
});

async function recordDisconnect(diagnostic = {}) {
  await chrome.storage.local.set({
    connected: false,
    connectionChangedAt: new Date().toISOString(),
    lastDisconnectAt: diagnostic.at || new Date().toISOString(),
    lastCloseCode: Number.isInteger(diagnostic.code) ? diagnostic.code : null,
    lastCloseCategory: diagnostic.category || "unknown",
  });
}

async function handleOpen(diagnostic = {}) {
  await chrome.storage.local.set({
    connected: true,
    connectionChangedAt: new Date().toISOString(),
    lastConnectedAt: diagnostic.connectedAt || new Date().toISOString(),
  });
  const profile = await extensionProfile();
  await captureWakeTabs(profile.installId);
  bus.send(envelope(MSG.EXT_HELLO, null, {
    version: chrome.runtime.getManifest().version,
    extensionVersion: chrome.runtime.getManifest().version,
    protocolVersion: PROTOCOL_VERSION,
    extensionRole: EXTENSION_ROLE,
    ...profile,
    capabilities: [...REQUIRED_TIKTOK_CAPABILITIES],
  }));
  const providers = await collectProviderStatus();
  bus.send(envelope(MSG.EXT_STATUS, null, { stage: "bridge.ready", connected: true, providers }));
  sendHeartbeat();
}

function sendHeartbeat() {
  return bus.send(envelope(MSG.EXT_PING, `heartbeat-${Date.now()}`, { sentAt: new Date().toISOString() }));
}

function sendError(jobId, message) {
  bus.send(envelope(MSG.EXT_ERROR, jobId, { message: String(message || "TikTok Extension error") }));
}

async function sendResult(message, payload) {
  bus.send(envelope(MSG.EXT_RESULT, message.jobId, payload));
  const wake = message.data?.__blueViralWake;
  if (wake?.closeOnSuccess && wake.token) {
    await wait(150);
    await closeWakeTab(wake.token);
  }
}

async function handleInbound(rawMessage) {
  const checked = validateInboundEnvelope(rawMessage);
  if (!checked.ok) return sendError(null, checked.error);
  const message = checked.value;
  if (message.type === MSG.EXT_PING) {
    bus.send(envelope(MSG.EXT_PONG, message.jobId, { receivedAt: new Date().toISOString() }));
    return;
  }
  if (message.type === MSG.EXT_PONG) {
    await chrome.storage.local.set({ lastHeartbeatAt: new Date().toISOString() });
    return;
  }
  const action = message.data.action;
  try {
    if (action === ACTION.PING) {
      await sendResult(message, { action, ok: true, connected: bus.connected, timestamp: new Date().toISOString() });
      return;
    }
    if (action === ACTION.STATUS) {
      const providers = await collectProviderStatus();
      bus.send(envelope(MSG.EXT_STATUS, message.jobId, { stage: "status.checked", providers }));
      await sendResult(message, { action, ok: true, providers });
      return;
    }
    if (action === ACTION.SCAN_TIKTOK_PROFILE) {
      await sendResult(message, { action, ok: true, ...await scanTikTokProfile(message.data) });
      return;
    }
    if (action === ACTION.PUBLISH_TIKTOK) {
      await sendResult(message, { action, ok: true, ...await publishTikTok(message.data) });
      return;
    }
    sendError(message.jobId, "action is not supported by Support Extension");
  } catch (error) {
    sendError(message.jobId, error instanceof Error ? error.message : String(error));
  }
}

async function queryTikTokTabs() {
  return chrome.tabs.query({ url: TIKTOK_PATTERNS });
}

async function signedIn() {
  try {
    const cookies = await chrome.cookies.getAll({ domain: "tiktok.com" });
    return cookies.some((cookie) => SESSION_COOKIES.has(cookie.name) && cookie.value);
  } catch { return false; }
}

async function providerStatus() {
  const tabs = await queryTikTokTabs();
  const cookieSignedIn = await signedIn();
  if (cookieSignedIn) return { tabOpen: tabs.length > 0, loginState: "signed_in", source: "cookies" };
  if (!tabs.length) return { tabOpen: false, loginState: "signed_out", source: "cookies" };
  const states = await Promise.all(tabs.map(async (tab) => {
    if (!Number.isInteger(tab.id)) return "unknown";
    try { return (await chrome.tabs.sendMessage(tab.id, { type: STATUS_REQUEST }))?.loginState || "unknown"; }
    catch { return "unknown"; }
  }));
  return { tabOpen: true, loginState: states.includes("signed_out") ? "signed_out" : "unknown" };
}

async function collectProviderStatus() {
  providerCache = { tiktok: await providerStatus() };
  await chrome.storage.local.set({ providerStatus: providerCache });
  return providerCache;
}

async function waitForTabComplete(tabId, timeoutMs = 30_000) {
  try {
    const current = await chrome.tabs.get(tabId);
    if (current.status === "complete") return current;
  } catch { throw new Error("TikTok tab was closed"); }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("TikTok tab did not finish loading"));
    }, timeoutMs);
    function onUpdated(id, changeInfo, tab) {
      if (id !== tabId || changeInfo.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(tab);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function ensureUploadTab() {
  const tabs = await queryTikTokTabs();
  let tab = tabs.filter((row) => Number.isInteger(row.id) && /\/tiktokstudio\/upload/i.test(row.url || ""))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))[0];
  const created = !tab;
  tab = tab ? await chrome.tabs.update(tab.id, { active: true }) : await chrome.tabs.create({ url: TIKTOK_UPLOAD, active: true });
  if (!Number.isInteger(tab?.id)) throw new Error("TikTok upload tab could not be opened");
  await waitForTabComplete(tab.id);
  return { tabId: tab.id, created };
}

function readTikTokAccountInPage() {
  function normalize(user) {
    if (!user || typeof user !== "object") return null;
    const uniqueId = String(user.uniqueId || user.unique_id || "").replace(/^@/, "").trim();
    if (!uniqueId) return null;
    return {
      uniqueId,
      nickname: String(user.nickname || user.nickName || uniqueId).trim(),
      avatar: String(user.avatarMedium || user.avatarLarger || user.avatarThumb || "").trim(),
    };
  }
  const candidates = [];
  try {
    const node = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    const scope = (node?.textContent ? JSON.parse(node.textContent) : null)?.["__DEFAULT_SCOPE__"] || {};
    candidates.push(normalize(scope?.["webapp.app-context"]?.user));
    for (const [key, block] of Object.entries(scope)) {
      if (/user|account|profile/i.test(key) && block && typeof block === "object") {
        candidates.push(normalize(block.user), normalize(block.userInfo?.user), normalize(block));
      }
    }
  } catch {}
  try {
    candidates.push(normalize(globalThis.SIGI_STATE?.AppContext?.user));
    for (const user of Object.values(globalThis.SIGI_STATE?.UserModule?.users || {})) candidates.push(normalize(user));
  } catch {}
  const link = document.querySelector('a[data-e2e="nav-profile"][href^="/@"], [data-e2e="nav-profile"] a[href^="/@"]');
  const handle = /^\/@([\w.-]+)/.exec(link?.getAttribute("href") || "")?.[1] || "";
  if (handle) candidates.push({ uniqueId: handle, nickname: handle, avatar: String(link.querySelector("img")?.src || "") });
  const score = (account) => (account?.uniqueId ? 1 : -100) + (account?.nickname !== account?.uniqueId ? 3 : 0) + (account?.avatar ? 4 : 0);
  return candidates.filter(Boolean).sort((left, right) => score(right) - score(left))[0] || null;
}

async function readAccount(tabId) {
  try {
    const result = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: readTikTokAccountInPage });
    return result?.[0]?.result || null;
  } catch { return null; }
}

async function scanTikTokProfile(data = {}) {
  let tabs = (await queryTikTokTabs()).filter((tab) => Number.isInteger(tab.id))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0));
  let tab = tabs.find((row) => /^https:\/\/(?:www\.)?tiktok\.com\/(?!tiktokstudio\/)/i.test(row.url || ""));
  let createdTabId = null;
  if (!tab && data.interactive !== false) {
    tab = await chrome.tabs.create({ url: TIKTOK_HOME, active: true });
    createdTabId = tab?.id;
    if (Number.isInteger(tab?.id)) tab = await waitForTabComplete(tab.id);
  }
  const status = await providerStatus();
  const profile = await extensionProfile();
  let account = Number.isInteger(tab?.id) && status.loginState === "signed_in" ? await readAccount(tab.id) : null;
  if (!account?.uniqueId && Number.isInteger(tab?.id) && status.loginState === "signed_in") {
    try { await chrome.tabs.reload(tab.id); await wait(1_200); await waitForTabComplete(tab.id, 12_000); } catch {}
    const deadline = Date.now() + 12_000;
    while (!account?.uniqueId && Date.now() < deadline) { account = await readAccount(tab.id); if (!account?.uniqueId) await wait(700); }
  }
  if (Number.isInteger(createdTabId) && status.loginState === "signed_in" && data.cleanupAfterSuccess !== false) {
    try { await chrome.tabs.remove(createdTabId); } catch {}
  }
  return {
    ...profile,
    loginState: status.loginState,
    connected: bus.connected,
    scannedAt: new Date().toISOString(),
    uniqueId: String(account?.uniqueId || ""),
    nickname: String(account?.nickname || account?.uniqueId || profile.profileLabel),
    avatar: String(account?.avatar || ""),
  };
}

async function publisherMessage(tabId, message) {
  try { return await chrome.tabs.sendMessage(tabId, message); }
  catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content/tiktok-publisher.js"] });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function publishTikTok(data = {}) {
  if ((await providerStatus()).loginState !== "signed_in") throw new Error("TikTok is not signed in on this Chrome profile");
  const mediaUrl = String(data.mediaUrl || "");
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/media\/(?:(?:character|storyboard|final)\/)?[A-Za-z0-9][A-Za-z0-9_.%-]*$/i.test(mediaUrl)) {
    throw new Error("TikTok media URL is not an approved local Bridge asset");
  }
  const finalize = String(data.finalize || "prepare");
  if (!["prepare", "post", "schedule"].includes(finalize)) throw new Error("TikTok finalize mode is not allowed");
  const opened = await ensureUploadTab();
  const result = await publisherMessage(opened.tabId, {
    type: "blueviral.tiktok.publish",
    mediaUrl,
    caption: String(data.caption || ""),
    hashtags: Array.isArray(data.hashtags) ? data.hashtags : [],
    finalize,
    scheduleAt: String(data.scheduleAt || ""),
    settings: {
      aiLabel: Boolean(data.settings?.aiLabel), disclose: Boolean(data.settings?.disclose),
      yourBrand: Boolean(data.settings?.yourBrand), brandedContent: Boolean(data.settings?.brandedContent),
    },
  });
  if (!result?.ok) throw new Error(result?.error || "TikTok upload could not be completed");
  if (opened.created && finalize !== "prepare") { try { await chrome.tabs.remove(opened.tabId); } catch {} }
  return result;
}

async function captureWakeTabs(currentInstallId = "") {
  for (const tab of await chrome.tabs.query({})) {
    if (!Number.isInteger(tab.id)) continue;
    let parsed;
    try { parsed = new URL(String(tab.url || tab.pendingUrl || "")); } catch { continue; }
    const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    const token = fragment.get("blueviral_wake") || parsed.searchParams.get("blueviral_wake");
    if (!token) continue;
    const expected = fragment.get("blueviral_expected_install") || parsed.searchParams.get("blueviral_expected_install") || "";
    if (expected && currentInstallId && expected !== currentInstallId) { try { await chrome.tabs.remove(tab.id); } catch {} continue; }
    wakeTabIds.set(token, tab.id);
  }
}

async function closeWakeTab(token) {
  await captureWakeTabs((await extensionProfile()).installId);
  const tabId = wakeTabIds.get(String(token || ""));
  wakeTabIds.delete(String(token || ""));
  if (Number.isInteger(tabId)) { try { await chrome.tabs.remove(tabId); } catch {} }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "blueviral.fetchTikTokMedia") {
    (async () => {
      if (typeof message.url !== "string"
        || !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/media\/(?:(?:character|storyboard|final)\/)?[A-Za-z0-9][A-Za-z0-9_.%-]*$/i.test(message.url)) {
        throw new Error("only local Blue Viral media can be posted");
      }
      const response = await fetch(message.url, { credentials: "omit", cache: "no-store" });
      if (!response.ok) throw new Error(`TikTok media HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      if (!buffer.byteLength) throw new Error("TikTok media is empty");
      if (buffer.byteLength > 64 * 1024 * 1024) throw new Error("TikTok media is larger than the 64 MB browser relay limit");
      const bytes = new Uint8Array(buffer);
      let binary = "";
      const chunkSize = 0x8000;
      for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunkSize));
      }
      return { ok: true, base64: btoa(binary), type: response.headers.get("content-type") || "video/mp4" };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }
  if (message?.type === PROVIDER_UPDATE && message.provider === "tiktok") {
    providerCache = { ...providerCache, tiktok: { tabOpen: true, loginState: message.loginState } };
    chrome.storage.local.set({ providerStatus: providerCache }).catch(() => {});
    return;
  }
  if (message?.type === "blueviral.tiktok.popup.status") {
    Promise.all([chrome.storage.local.get(["port"]), collectProviderStatus()])
      .then(([stored, providers]) => sendResponse({ connected: bus.connected, port: stored.port || null, providers }));
    return true;
  }
  if (message?.type === "blueviral.tiktok.popup.reconnect") { bus.reconnectNow(); sendResponse({ ok: true }); return; }
  if (message?.type === "blueviral.tiktok.popup.open") {
    chrome.tabs.create({ url: TIKTOK_HOME, active: true }).then(() => sendResponse({ ok: true }));
    return true;
  }
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  if (bus.connected) sendHeartbeat(); else void bus.ensure();
});
setInterval(() => void bus.refreshTarget(), 10_000);
void bus.ensure();
