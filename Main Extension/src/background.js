import { ReconnectingWS } from "./lib/ws-client.js";
import {
  ACTION,
  MSG,
  PROVIDER,
  PROTOCOL_VERSION,
  REQUIRED_FLOW_CAPABILITIES,
  envelope,
  resolveWsUrl,
  validateInboundEnvelope,
} from "./lib/protocol.js";

const PROVIDERS = Object.freeze({
  [PROVIDER.GOOGLE_FLOW]: {
    url: "https://labs.google/fx/tools/flow",
    patterns: ["https://labs.google/*"],
  },
  [PROVIDER.GROK]: {
    url: "https://grok.com/imagine",
    patterns: ["https://grok.com/*"],
  },
  [PROVIDER.TIKTOK]: {
    url: "https://www.tiktok.com/tiktokstudio/upload",
    patterns: ["https://*.tiktok.com/*"],
  },
});

const STATUS_REQUEST = "blueviral.status.request";
const PROVIDER_UPDATE = "blueviral.provider.status";
const POPUP_STATUS = "blueviral.popup.status";
const POPUP_RECONNECT = "blueviral.popup.reconnect";
const POPUP_OPEN_PROVIDER = "blueviral.popup.openProvider";
const POPUP_CONNECT_FLOW = "blueviral.popup.connectFlow";
const ALARM_NAME = "blueviral.bridge.keepalive";
const AUTO_CAPTURE_DEBOUNCE_MS = 1_500;

let providerCache = {};
const autoCaptureTimers = new Map();
let grokStatsig = null;
let grokStatsigAt = 0;
const GROK_STATSIG_MAX_AGE = 45_000;

function invalidGrokStatsig(value) {
  if (typeof value !== "string" || value.length < 10) return true;
  try {
    return atob(value).startsWith("x0:");
  } catch {
    return false;
  }
}

function captureGrokStatsig(details) {
  const header = (details.requestHeaders || []).find((row) => String(row.name || "").toLowerCase() === "x-statsig-id");
  if (invalidGrokStatsig(header?.value)) return;
  grokStatsig = header.value;
  grokStatsigAt = Date.now();
}

try {
  const filter = { urls: ["https://grok.com/rest/*", "https://*.grok.com/rest/*"] };
  chrome.webRequest.onBeforeSendHeaders.addListener(captureGrokStatsig, filter, ["requestHeaders", "extraHeaders"]);
  chrome.webRequest.onSendHeaders.addListener(captureGrokStatsig, filter, ["requestHeaders", "extraHeaders"]);
} catch {
  // Grok image generation can still work; video will surface a clear provider error.
}

async function extensionInstallId() {
  const stored = await chrome.storage.local.get("installId");
  if (typeof stored.installId === "string" && /^[A-Za-z0-9-]{16,128}$/.test(stored.installId)) {
    return stored.installId;
  }
  const installId = crypto.randomUUID();
  await chrome.storage.local.set({ installId });
  return installId;
}

async function extensionProfile() {
  const stored = await chrome.storage.local.get(["installId", "profileLabel", "installCreatedAt"]);
  const installId = await extensionInstallId();
  const profileLabel = typeof stored.profileLabel === "string" && stored.profileLabel.trim()
    ? stored.profileLabel.trim().slice(0, 80)
    : `Chrome ${installId.slice(-4)}`;
  const installCreatedAt = stored.installCreatedAt || new Date().toISOString();
  await chrome.storage.local.set({ profileLabel, installCreatedAt });
  return { installId, profileLabel, installCreatedAt };
}

const bus = new ReconnectingWS(resolveWsUrl, {
  onOpen: (diagnostic) => void handleOpen(diagnostic),
  onMessage: (message) => void handleInbound(message),
  onClose: (diagnostic) => void recordDisconnect(diagnostic),
  onProtocolError: () => sendError(null, "invalid protocol message"),
});

async function setConnected(connected) {
  await chrome.storage.local.set({
    connected: Boolean(connected),
    connectionChangedAt: new Date().toISOString(),
  });
}

async function recordDisconnect(diagnostic = {}) {
  await chrome.storage.local.set({
    connected: false,
    connectionChangedAt: new Date().toISOString(),
    lastDisconnectAt: diagnostic.at || new Date().toISOString(),
    lastCloseCode: Number.isInteger(diagnostic.code) ? diagnostic.code : null,
    lastCloseCategory: diagnostic.category || "unknown",
    reconnectCount: Number(diagnostic.reconnectCount || 0),
  });
}

async function handleOpen(diagnostic = {}) {
  await setConnected(true);
  await chrome.storage.local.set({
    lastConnectedAt: diagnostic.connectedAt || new Date().toISOString(),
    reconnectCount: Number(diagnostic.reconnectCount || 0),
  });
  const profile = await extensionProfile();
  await captureAndCleanWakeTabs(profile.installId);
  const capabilities = [...REQUIRED_FLOW_CAPABILITIES];
  bus.send(
    envelope(MSG.EXT_HELLO, null, {
      version: chrome.runtime.getManifest().version,
      extensionVersion: chrome.runtime.getManifest().version,
      protocolVersion: PROTOCOL_VERSION,
      extensionRole: "main",
      ...profile,
      capabilities,
    }),
  );

  const providers = await collectProviderStatus();
  bus.send(envelope(MSG.EXT_STATUS, null, { stage: "bridge.ready", connected: true, providers }));
  sendHeartbeat();
  setTimeout(() => void autoCaptureSignedInProviders(), 250);
}

function sendHeartbeat() {
  return bus.send(envelope(MSG.EXT_PING, `heartbeat-${Date.now()}`, {
    sentAt: new Date().toISOString(),
  }));
}

function sendError(jobId, message) {
  bus.send(envelope(MSG.EXT_ERROR, jobId, { message }));
}

const wakeTabIds = new Map();

async function captureAndCleanWakeTabs(currentInstallId = "") {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    const rawUrl = String(tab.url || tab.pendingUrl || "");
    let parsed;
    try { parsed = new URL(rawUrl); } catch { continue; }
    const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    const token = fragment.get("blueviral_wake") || parsed.searchParams.get("blueviral_wake");
    if (!token) continue;
    const expected = fragment.get("blueviral_expected_install") || parsed.searchParams.get("blueviral_expected_install") || "";
    if (expected && currentInstallId && expected !== currentInstallId) {
      try { await chrome.tabs.remove(tab.id); } catch {}
      continue;
    }
    wakeTabIds.set(token, tab.id);
  }
}

async function closeWakeTab(token) {
  const target = String(token || "");
  if (!target) return;
  await captureAndCleanWakeTabs(await extensionInstallId());
  const tabId = wakeTabIds.get(target);
  wakeTabIds.delete(target);
  if (!Number.isInteger(tabId)) return;
  try { await chrome.tabs.remove(tabId); } catch {}
}

async function sendCommandResult(message, payload) {
  bus.send(envelope(MSG.EXT_RESULT, message.jobId, payload));
  const wake = message.data?.__blueViralWake;
  if (wake?.closeOnSuccess && wake.token) {
    await wait(150);
    await closeWakeTab(wake.token);
  }
}

async function handleInbound(rawMessage) {
  const checked = validateInboundEnvelope(rawMessage);
  if (!checked.ok) {
    sendError(null, checked.error);
    return;
  }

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
  if (action === ACTION.PING) {
    await sendCommandResult(message, pingResult());
    return;
  }

  if (action === ACTION.STATUS) {
    const providers = await collectProviderStatus();
    bus.send(envelope(MSG.EXT_STATUS, message.jobId, { stage: "status.checked", providers }));
    await sendCommandResult(message, { action, ok: true, providers });
    return;
  }

  if (action === ACTION.ENSURE_FLOW_TAB) {
    try {
      const result = await ensureCharacterFlowTab();
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow tab could not be opened");
    }
    return;
  }

  if (action === ACTION.MINT_CAPTCHA) {
    try {
      const result = await mintCharacterCaptcha(message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "reCAPTCHA could not be minted");
    }
    return;
  }

  if (action === ACTION.REFRESH_CAPTCHA) {
    try {
      const result = await refreshCharacterCaptcha();
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow reCAPTCHA context could not be refreshed");
    }
    return;
  }

  if (action === ACTION.HARVEST_LABS) {
    try {
      const result = await captureFlowSession();
      await sendCommandResult(message, { action, labsTabOpened: true, ...result });
    } catch {
      sendError(message.jobId, "Google Labs session could not be harvested");
    }
    return;
  }

  if (action === ACTION.CONNECT_PROVIDER) {
    try {
      const result = await connectProviderSession(message.data);
      await sendCommandResult(message, { action, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "provider session could not be captured");
    }
    return;
  }

  if (action === ACTION.GENERATE_GROK) {
    try {
      const result = await generateGrokMedia(message.jobId, message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Grok generation failed");
    }
    return;
  }

  if (action === ACTION.SCAN_TIKTOK_PROFILE) {
    try {
      const result = await scanTikTokProfile(message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "TikTok profile scan failed");
    }
    return;
  }

  if (action === ACTION.PUBLISH_TIKTOK) {
    try {
      const result = await publishTikTokWeb(message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "TikTok Web publish failed");
    }
    return;
  }

  sendError(message.jobId, "action is not allowed");
}

function pingResult() {
  return {
    action: ACTION.PING,
    ok: true,
    connected: bus.connected,
    timestamp: new Date().toISOString(),
  };
}

async function waitForFreshGrokStatsig(tabId) {
  if (grokStatsig && Date.now() - grokStatsigAt < GROK_STATSIG_MAX_AGE) return grokStatsig;
  grokStatsig = null;
  grokStatsigAt = 0;
  await chrome.tabs.update(tabId, { url: "https://grok.com/", autoDiscardable: false });
  await waitForTabComplete(tabId, 20_000);
  await chrome.tabs.update(tabId, { url: "https://grok.com/imagine", autoDiscardable: false });
  await waitForTabComplete(tabId, 20_000);
  const deadline = Date.now() + 12_000;
  while (!grokStatsig && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!grokStatsig) throw new Error("Grok did not provide a signed generation token; open Grok Imagine and retry");
  return grokStatsig;
}

async function ensureGrokGenerationTab() {
  const status = await providerStatus(PROVIDER.GROK);
  if (status.loginState !== "signed_in") {
    throw new Error("Sign in to grok.com in this Chrome profile before running Grok Mode");
  }
  const tabs = await queryProviderTabs(PROVIDER.GROK);
  let tab = tabs.find((row) => /^https:\/\/grok\.com\/imagine/i.test(row.url || "")) || tabs[0];
  if (!tab?.id) {
    tab = await chrome.tabs.create({ url: PROVIDERS[PROVIDER.GROK].url, active: false });
    await waitForTabComplete(tab.id, 25_000);
  }
  if (!/^https:\/\/grok\.com\/imagine/i.test(tab.url || "")) {
    await chrome.tabs.update(tab.id, { url: PROVIDERS[PROVIDER.GROK].url, autoDiscardable: false });
    await waitForTabComplete(tab.id, 25_000);
  }
  return tab.id;
}

async function generateGrokMedia(jobId, input) {
  const imagePrompt = String(input.imagePrompt || "").trim();
  const videoPrompt = String(input.videoPrompt || imagePrompt).trim();
  const sourceImageDataUrl = String(input.sourceImageDataUrl || "");
  if (!imagePrompt || !videoPrompt) throw new Error("Grok image and video prompts are required");
  if (sourceImageDataUrl && !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(sourceImageDataUrl)) {
    throw new Error("Grok source image payload is invalid");
  }
  const tabId = await ensureGrokGenerationTab();
  const statsig = await waitForFreshGrokStatsig(tabId);
  const result = await chrome.tabs.sendMessage(tabId, {
    type: "blueviral.grok.generate",
    jobId,
    imagePrompt,
    videoPrompt,
    sourceImageDataUrl,
    aspect: "9:16",
    durationSeconds: 10,
    resolution: "720p",
    statsig,
  });
  if (!result?.ok) throw new Error(result?.error || "Grok generation failed");
  return result;
}

function requireProvider(value) {
  if (typeof value !== "string" || !Object.hasOwn(PROVIDERS, value)) {
    throw new Error("provider is not allowed");
  }
  return value;
}

async function queryProviderTabs(provider) {
  return chrome.tabs.query({ url: PROVIDERS[provider].patterns });
}

const LABS_SESSION_COOKIE = /^(?:(?:__Secure-|__Host-)?(?:next-auth|authjs)\.session-token)(?:\.\d+)?$/;
const GOOGLE_SSO_COOKIES = new Set([
  "SID", "HSID", "SSID", "APISID", "SAPISID", "LSID",
  "__Secure-1PSID", "__Secure-3PSID",
  "__Secure-1PAPISID", "__Secure-3PAPISID",
  "__Secure-1PSIDTS", "__Secure-3PSIDTS",
]);
const GROK_SESSION_COOKIES = new Set(["sso", "sso-rw"]);
const TIKTOK_SESSION_COOKIES = new Set(["sessionid", "sessionid_ss", "sid_tt"]);

function capturedCookie(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    expirationDate: cookie.expirationDate ?? null,
  };
}

async function labsSessionCookies() {
  const rows = await chrome.cookies.getAll({ domain: "labs.google" });
  return rows
    .filter((cookie) => LABS_SESSION_COOKIE.test(cookie.name) && cookie.value)
    .map(capturedCookie);
}

async function googleSsoCookies() {
  const rows = await chrome.cookies.getAll({ domain: "google.com" });
  return rows
    .filter((cookie) => GOOGLE_SSO_COOKIES.has(cookie.name) && cookie.value)
    .map(capturedCookie);
}

async function grokSessionCookies() {
  const rows = await chrome.cookies.getAll({ domain: "grok.com" });
  return rows
    .filter((cookie) => GROK_SESSION_COOKIES.has(cookie.name) && cookie.value)
    .map(capturedCookie);
}

async function tiktokSessionCookies() {
  const rows = await chrome.cookies.getAll({ domain: "tiktok.com" });
  return rows
    .filter((cookie) => TIKTOK_SESSION_COOKIES.has(cookie.name) && cookie.value)
    .map(capturedCookie);
}

function strongestLoginState(states) {
  if (states.includes("signed_in")) return "signed_in";
  if (states.includes("signed_out")) return "signed_out";
  return "unknown";
}

async function providerStatus(provider) {
  const tabs = await queryProviderTabs(provider);
  if (provider === PROVIDER.GOOGLE_FLOW) {
    try {
      const signedIn = (await labsSessionCookies()).length > 0;
      return {
        tabOpen: tabs.length > 0,
        loginState: signedIn ? "signed_in" : "signed_out",
        source: "cookies",
      };
    } catch {
      // DOM status remains a compatibility fallback if the cookie API is unavailable.
    }
  }
  if (provider === PROVIDER.GROK) {
    try {
      const signedIn = (await grokSessionCookies()).length > 0;
      return {
        tabOpen: tabs.length > 0,
        loginState: signedIn ? "signed_in" : "signed_out",
        source: "cookies",
      };
    } catch {
      // DOM status remains a compatibility fallback if the cookie API is unavailable.
    }
  }
  if (provider === PROVIDER.TIKTOK) {
    try {
      const signedIn = (await tiktokSessionCookies()).length > 0;
      return {
        tabOpen: tabs.length > 0,
        loginState: signedIn ? "signed_in" : "signed_out",
        source: "cookies",
      };
    } catch {
      // DOM status remains a compatibility fallback if the cookie API is unavailable.
    }
  }
  if (tabs.length === 0) return { tabOpen: false, loginState: "unknown" };

  const states = await Promise.all(
    tabs.map(async (tab) => {
      if (!Number.isInteger(tab.id)) return "unknown";
      try {
        const response = await chrome.tabs.sendMessage(tab.id, { type: STATUS_REQUEST });
        return response?.provider === provider ? response.loginState : "unknown";
      } catch {
        return "unknown";
      }
    }),
  );
  return { tabOpen: true, loginState: strongestLoginState(states) };
}

async function collectProviderStatus() {
  const entries = await Promise.all(
    Object.keys(PROVIDERS).map(async (provider) => [provider, await providerStatus(provider)]),
  );
  providerCache = Object.fromEntries(entries);
  await chrome.storage.local.set({ providerStatus: providerCache });
  return providerCache;
}

async function focusProviderFromPopup(provider) {
  return ensureProviderTab(provider, { active: true });
}

async function waitForTabComplete(tabId, timeoutMs = 20_000) {
  try {
    const current = await chrome.tabs.get(tabId);
    if (current.status === "complete") return current;
  } catch {
    throw new Error("provider tab was closed");
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("provider tab did not finish loading"));
    }, timeoutMs);
    function onUpdated(updatedTabId, changeInfo, tab) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(tab);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function ensureProviderTab(provider, { active }) {
  const config = PROVIDERS[provider];
  const tabs = await queryProviderTabs(provider);
  const recent = tabs
    .filter((tab) => Number.isInteger(tab.id))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))[0];
  let tab;
  if (recent) {
    tab = active ? await chrome.tabs.update(recent.id, { active: true }) : recent;
  } else {
    tab = await chrome.tabs.create({ url: config.url, active });
  }
  if (!Number.isInteger(tab?.id)) throw new Error("provider tab could not be opened");
  tab = await waitForTabComplete(tab.id);

  const status = await providerStatus(provider);
  providerCache = { ...providerCache, [provider]: status };
  await chrome.storage.local.set({ providerStatus: providerCache });
  return {
    provider,
    tabId: tab.id,
    tabOpen: true,
    loginState: status.loginState,
    url: typeof tab.url === "string" ? tab.url : "",
  };
}

async function ensureTikTokUploadTab() {
  const tabs = await queryProviderTabs(PROVIDER.TIKTOK);
  let tab = tabs
    .filter((candidate) => Number.isInteger(candidate.id) && /\/tiktokstudio\/upload/i.test(candidate.url || ""))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0))[0];
  const created = !tab;
  if (tab) {
    tab = await chrome.tabs.update(tab.id, { active: true });
  } else {
    tab = await chrome.tabs.create({ url: PROVIDERS[PROVIDER.TIKTOK].url, active: true });
  }
  if (!Number.isInteger(tab?.id)) throw new Error("TikTok upload tab could not be opened");
  await waitForTabComplete(tab.id, 30_000);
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
    const parsed = node?.textContent ? JSON.parse(node.textContent) : null;
    const scope = parsed?.["__DEFAULT_SCOPE__"] || {};
    const contextUser = scope?.["webapp.app-context"]?.user;
    candidates.push(normalize(contextUser));
    for (const [key, block] of Object.entries(scope)) {
      if (!/user|account|profile/i.test(key) || !block || typeof block !== "object") continue;
      candidates.push(normalize(block.user), normalize(block.userInfo?.user), normalize(block));
    }
  } catch {}
  try {
    candidates.push(normalize(globalThis.SIGI_STATE?.AppContext?.user));
    for (const user of Object.values(globalThis.SIGI_STATE?.UserModule?.users || {})) {
      candidates.push(normalize(user));
    }
  } catch {}
  const profileLink = document.querySelector('a[data-e2e="nav-profile"][href^="/@"], [data-e2e="nav-profile"] a[href^="/@"]')
    || [...document.querySelectorAll('a[href^="/@"]')].find((link) => {
      const label = String(link.getAttribute("aria-label") || link.textContent || "").trim();
      return /^(profile|โปรไฟล์)$/i.test(label);
    });
  const handle = /^\/@([\w.-]+)/.exec(profileLink?.getAttribute("href") || "")?.[1] || "";
  if (handle) {
    const image = profileLink.querySelector("img");
    candidates.push({
      uniqueId: handle,
      nickname: String(profileLink.getAttribute("aria-label") || handle).trim(),
      avatar: String(image?.currentSrc || image?.src || "").trim(),
    });
  }
  // Prefer the RICHEST candidate, not merely the first one carrying a handle. The SSR blob holds
  // several user objects and the leanest (often app-context) has only a uniqueId - taking it
  // meant the card showed a bare @handle with no avatar and no channel name while a fuller
  // object sat right behind it in the same payload.
  function score(account) {
    if (!account?.uniqueId) return -1;
    return (account.nickname && account.nickname !== account.uniqueId ? 3 : 0)
      + (account.avatar ? 4 : 0);
  }
  return candidates
    .filter((account) => account?.uniqueId)
    .sort((left, right) => score(right) - score(left))[0] || null;
}

// Reads the signed-in account off the page, reloading once and polling if the first read
// comes back empty.
//
// Why the retry is needed: TikTok mints the session via XHR without a full page load, so a tab
// that was open before sign-in still holds the SSR JSON and SIGI_STATE of the LOGGED-OUT
// render — no uniqueId anywhere — and the profile nav may not have re-rendered either. A
// single read then returns nothing while providerStatus already says "signed_in", and the
// account falls back to the generic Chrome-profile label ("Chrome 04a2") with no handle and no
// avatar. Reloading the tab once makes it re-fetch SSR *with* the session cookie; polling
// covers the window where the reload is still in flight and the tab isn't injectable yet.
const TIKTOK_ACCOUNT_RELOAD_WAIT_MS = 12_000;
const TIKTOK_ACCOUNT_READ_DEADLINE_MS = 12_000;
const TIKTOK_ACCOUNT_READ_POLL_MS = 700;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readTikTokAccountOnce(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: readTikTokAccountInPage,
    });
    return result?.[0]?.result || null;
  } catch {
    // Tab still navigating / not injectable yet — the caller retries.
    return null;
  }
}

// Resolves once the tab reports "complete" for a load that STARTED after this call - a plain
// waitForTabComplete would return instantly on the reload we just requested, because the tab is
// still "complete" from the previous page until the reload actually begins. Never rejects: on
// timeout it resolves anyway and the caller's poll takes over.
function waitForTabReloadComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let sawLoading = false;
    let settled = false;
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }
    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === "loading") sawLoading = true;
      else if (changeInfo.status === "complete" && sawLoading) finish();
    }
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function readTikTokAccountWithRetry(tabId) {
  const first = await readTikTokAccountOnce(tabId);
  if (first?.uniqueId) return first;

  // Reload so the tab re-fetches SSR *with* the session cookie, then WAIT FOR THAT RELOAD.
  //
  // Sleeping a fixed 700ms and polling a fixed number of times (what the reference
  // implementation does) just reads whatever happens to be on screen at those instants. On a
  // cold profile - right after the Extension is reloaded, or on a tab this scan opened itself -
  // the SSR fetch is often still in flight for longer than that whole budget, so every attempt
  // lands on the logged-out render and the scan reports "unidentified" for an account that is
  // signed in and reads back fine moments later. There a miss is cosmetic (generic label, rename
  // by hand); here it blocks posting, so wait for the reload to actually land, then poll to a
  // deadline instead of a fixed attempt count.
  try {
    await chrome.tabs.reload(tabId);
    await waitForTabReloadComplete(tabId, TIKTOK_ACCOUNT_RELOAD_WAIT_MS);
  } catch {
    // Tab gone or not reloadable - the poll below still tries the live page.
  }
  const deadline = Date.now() + TIKTOK_ACCOUNT_READ_DEADLINE_MS;
  for (;;) {
    const account = await readTikTokAccountOnce(tabId);
    if (account?.uniqueId) return account;
    if (Date.now() >= deadline) break;
    await delay(TIKTOK_ACCOUNT_READ_POLL_MS);
  }
  // Identity still unknown; the caller keeps returning install/profile info so the UI can at
  // least show the connected profile.
  return first;
}

// The account identity (uniqueId / nickname / avatar) only exists on the main tiktok.com
// render - its SSR blob, SIGI_STATE and profile nav. TikTok Studio (/tiktokstudio/*) serves a
// different app with none of those, so a Studio tab always reads back empty. The provider's
// tab pattern matches every *.tiktok.com tab and the scan takes the most recently accessed
// one, which right after a post is exactly the Studio upload tab - the account then came back
// with no handle and no avatar, and readTikTokAccountWithRetry additionally RELOADED that
// upload tab trying to fix it.
function isTikTokAccountReadableUrl(url) {
  return /^https:\/\/(?:www\.)?tiktok\.com\//i.test(String(url || ""))
    && !/^https:\/\/[^/]*tiktok\.com\/tiktokstudio\//i.test(String(url || ""));
}

async function scanTikTokProfile(data = {}) {
  const interactive = data.interactive !== false;
  let tabs = (await queryProviderTabs(PROVIDER.TIKTOK))
    .filter((tab) => Number.isInteger(tab.id))
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0));
  let tab = tabs.find((row) => isTikTokAccountReadableUrl(row.url)) || null;
  let createdTabId = null;
  if (!tab && interactive) {
    // Never hijack a Studio/upload tab for this - open our own readable one and close it after.
    tab = await chrome.tabs.create({ url: "https://www.tiktok.com/", active: true });
    if (Number.isInteger(tab?.id)) {
      createdTabId = tab.id;
      tab = await waitForTabComplete(tab.id, 30_000);
    }
  }
  const status = await providerStatus(PROVIDER.TIKTOK);
  const profile = await extensionProfile();
  let account = null;
  if (Number.isInteger(tab?.id) && status.loginState === "signed_in") {
    account = await readTikTokAccountWithRetry(tab.id);
  }
  const response = {
    installId: profile.installId,
    profileLabel: profile.profileLabel,
    loginState: status.loginState,
    connected: bus.connected,
    scannedAt: new Date().toISOString(),
    uniqueId: String(account?.uniqueId || ""),
    nickname: String(account?.nickname || account?.uniqueId || profile.profileLabel),
    avatar: String(account?.avatar || ""),
  };
  if (Number.isInteger(createdTabId) && status.loginState === "signed_in" && data.cleanupAfterSuccess !== false) {
    try { await chrome.tabs.remove(createdTabId); } catch {}
  }
  return response;
}

async function sendTikTokPublisherMessage(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["src/content/tiktok-publisher.js"],
    });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function publishTikTokWeb(data = {}) {
  const provider = await providerStatus(PROVIDER.TIKTOK);
  if (provider.loginState !== "signed_in") {
    throw new Error("TikTok is not signed in on this Chrome profile");
  }
  const mediaUrl = String(data.mediaUrl || "");
  // Mirrors exactly what the Bridge itself serves under /media/ (its own route allows the
  // character/ storyboard/ final/ subfolders). This pattern used to forbid any "/" after
  // /media/, so every Final - which the Bridge serves from /media/final/... - was rejected
  // here, and only files uploaded straight into the media root could ever be posted.
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/media\/(?:(?:character|storyboard|final)\/)?[A-Za-z0-9][A-Za-z0-9_.%-]*$/i.test(mediaUrl)) {
    throw new Error("TikTok media URL is not an approved local Bridge asset");
  }
  const finalize = String(data.finalize || "prepare");
  if (!["prepare", "post", "schedule"].includes(finalize)) throw new Error("TikTok finalize mode is not allowed");
  const opened = await ensureTikTokUploadTab();
  const result = await sendTikTokPublisherMessage(opened.tabId, {
    type: "blueviral.tiktok.publish",
    mediaUrl,
    caption: String(data.caption || ""),
    hashtags: Array.isArray(data.hashtags) ? data.hashtags : [],
    finalize,
    scheduleAt: String(data.scheduleAt || ""),
    settings: {
      aiLabel: Boolean(data.settings?.aiLabel),
      disclose: Boolean(data.settings?.disclose),
      yourBrand: Boolean(data.settings?.yourBrand),
      brandedContent: Boolean(data.settings?.brandedContent),
    },
  });
  if (!result?.ok) throw new Error(result?.error || "TikTok upload could not be completed");
  if (opened.created && finalize !== "prepare") {
    try { await chrome.tabs.remove(opened.tabId); } catch {}
  }
  return result;
}

// Character generation never automates Flow's UI. This shared tab exists only
// so the extension can mint a fresh reCAPTCHA Enterprise token in MAIN world.
let characterFlowTabId = null;
let characterFlowTabCreating = null;
let characterFlowTabRefreshing = null;
// A freshly-opened tab has no behavioral signal for grecaptcha's risk model
// yet (no real dwell time, no prior interaction) and mints a low-score
// token that Google is more likely to flag as PUBLIC_ERROR_UNUSUAL_ACTIVITY.
// A tab someone has actually been sitting on scores fine. Since we can't
// fake real interaction, the next best thing is giving a brand-new tab time
// to sit idle before minting from it at all, rather than minting the moment
// the page reports "complete".
//
// Two named presets so the original (instant-mint) behavior isn't lost if
// this turns out not to help: "blueviral" (0ms) is what this project shipped
// with before adopting this warm-tab insight; "bkode" (15s) is the current
// default. Flip FLOW_TAB_WARMUP_PROFILE below to switch back.
const FLOW_TAB_WARMUP_PROFILES = { blueviral: 0, bkode: 15_000 };
const FLOW_TAB_WARMUP_PROFILE = "bkode";
const FLOW_TAB_WARMUP_MS = FLOW_TAB_WARMUP_PROFILES[FLOW_TAB_WARMUP_PROFILE];

async function findCharacterFlowTab() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab) =>
      Number.isInteger(tab.id)
      && typeof tab.url === "string"
      && tab.url.includes("labs.google/fx")
      && !tab.url.includes("accounts.google.com"))
    .sort((left, right) => {
      const leftFlow = left.url.includes("/tools/flow") ? 1 : 0;
      const rightFlow = right.url.includes("/tools/flow") ? 1 : 0;
      return rightFlow - leftFlow
        || Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0);
    })[0] || null;
}

// The Bridge's browser-profile wake recovery opens a fresh Flow tab by URL
// every time the Extension's socket has to reconnect, and that tab is never
// auto-closed since the session must stay alive. Left unchecked this piles up
// one orphaned labs.google tab per reconnect. Collapse back down to the one
// tab we're actually keeping so only a single Flow tab/window survives.
async function closeStaleFlowTabs(keepTabId) {
  const tabs = await chrome.tabs.query({});
  const stale = tabs.filter((tab) =>
    Number.isInteger(tab.id)
    && tab.id !== keepTabId
    && typeof tab.url === "string"
    && tab.url.includes("labs.google/fx")
    && !tab.url.includes("accounts.google.com"));
  await Promise.all(stale.map((tab) => chrome.tabs.remove(tab.id).catch(() => {})));
}

async function ensureCharacterFlowTab({ active = false } = {}) {
  if (Number.isInteger(characterFlowTabId)) {
    try {
      const current = await chrome.tabs.get(characterFlowTabId);
      if (current?.url?.includes("labs.google/fx")) {
        if (active) await focusTab(current);
        await closeStaleFlowTabs(characterFlowTabId);
        return { provider: PROVIDER.GOOGLE_FLOW, tabId: characterFlowTabId, reused: true };
      }
    } catch {
      // Closed tab; continue to discovery/create.
    }
    characterFlowTabId = null;
  }

  const existing = await findCharacterFlowTab();
  if (existing) {
    characterFlowTabId = existing.id;
    await waitForTabComplete(existing.id);
    if (active) await focusTab(existing);
    await closeStaleFlowTabs(existing.id);
    return { provider: PROVIDER.GOOGLE_FLOW, tabId: existing.id, reused: true };
  }

  if (!characterFlowTabCreating) {
    characterFlowTabCreating = (async () => {
      const tab = await chrome.tabs.create({
        url: PROVIDERS[PROVIDER.GOOGLE_FLOW].url,
        active,
      });
      if (!Number.isInteger(tab?.id)) throw new Error("Flow tab could not be opened");
      await waitForTabComplete(tab.id);
      await wait(FLOW_TAB_WARMUP_MS);
      characterFlowTabId = tab.id;
      await closeStaleFlowTabs(tab.id);
      return { provider: PROVIDER.GOOGLE_FLOW, tabId: tab.id, reused: false };
    })().finally(() => {
      characterFlowTabCreating = null;
    });
  }
  return characterFlowTabCreating;
}

async function focusTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  await chrome.tabs.update(tab.id, { active: true });
  if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
}

async function captureFlowSession({ active = false, attempts = 8 } = {}) {
  const opened = await ensureCharacterFlowTab({ active });
  let labs = [];
  for (let attempt = 0; attempt < attempts && labs.length === 0; attempt += 1) {
    labs = await labsSessionCookies();
    if (labs.length === 0) await wait(attempt === 0 ? 400 : 900);
  }
  const installId = await extensionInstallId();
  if (labs.length === 0) {
    try {
      await chrome.tabs.update(opened.tabId, { active: true });
      const tab = await chrome.tabs.get(opened.tabId);
      if (Number.isInteger(tab.windowId)) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch {
      // The caller still receives a deterministic Needs Login result.
    }
    return {
      ok: false,
      requiresLogin: true,
      installId,
      cookie: "",
      cookieInject: "",
    };
  }
  let google = [];
  try {
    google = await googleSsoCookies();
  } catch {
    // labs-only is the required fallback and is sufficient for an active session.
  }
  return {
    ok: true,
    requiresLogin: false,
    installId,
    cookie: JSON.stringify(labs),
    cookieInject: JSON.stringify(labs.concat(google)),
  };
}

async function captureGrokSession({ active = true, attempts = 8 } = {}) {
  let cookies = await grokSessionCookies();
  const opened = cookies.length
    ? { provider: PROVIDER.GROK, tabOpen: (await queryProviderTabs(PROVIDER.GROK)).length > 0 }
    : await ensureProviderTab(PROVIDER.GROK, { active });
  for (let attempt = 0; attempt < attempts && cookies.length === 0; attempt += 1) {
    cookies = await grokSessionCookies();
    if (cookies.length === 0) await wait(attempt === 0 ? 400 : 900);
  }
  const installId = await extensionInstallId();
  return cookies.length
    ? { ok: true, requiresLogin: false, provider: PROVIDER.GROK, installId, cookie: JSON.stringify(cookies), tabOpen: opened.tabOpen !== false }
    : { ok: false, requiresLogin: true, provider: PROVIDER.GROK, installId, cookie: "", tabOpen: opened.tabOpen !== false };
}

async function connectProviderSession(data = {}) {
  const provider = requireProvider(data.provider);
  const active = data.interactive !== false;
  if (provider === PROVIDER.GOOGLE_FLOW) {
    return { provider, ...(await captureFlowSession({ active, attempts: 8 })) };
  }
  if (provider === PROVIDER.GROK) {
    return captureGrokSession({ active, attempts: 8 });
  }
  return {
    ok: false,
    provider,
    unsupported: true,
    requiresLogin: false,
  };
}

async function mintCharacterCaptcha(data) {
  const opened = await ensureCharacterFlowTab();
  const siteKey = typeof data?.siteKey === "string" ? data.siteKey : "";
  const captchaAction = typeof data?.captchaAction === "string" ? data.captchaAction : "";
  if (!siteKey || !captchaAction) throw new Error("siteKey and captchaAction are required");

  let lastError = "reCAPTCHA Enterprise is not ready";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: opened.tabId },
        world: "MAIN",
        func: mintRecaptchaInPage,
        args: [siteKey, captchaAction],
      });
      const result = results?.[0]?.result;
      if (typeof result?.token === "string" && result.token) {
        return { provider: PROVIDER.GOOGLE_FLOW, tabId: opened.tabId, token: result.token };
      }
      lastError = result?.error || lastError;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt === 0) await wait(2_000);
  }
  throw new Error(lastError);
}

async function refreshCharacterCaptcha() {
  if (!characterFlowTabRefreshing) {
    characterFlowTabRefreshing = (async () => {
      const opened = await ensureCharacterFlowTab();
      await chrome.tabs.update(opened.tabId, { url: "https://labs.google/fx" });
      await waitForTabComplete(opened.tabId, 30_000);
      await chrome.tabs.update(opened.tabId, { url: PROVIDERS[PROVIDER.GOOGLE_FLOW].url });
      await waitForTabComplete(opened.tabId, 30_000);
      characterFlowTabId = opened.tabId;
      return { provider: PROVIDER.GOOGLE_FLOW, tabId: opened.tabId };
    })().finally(() => {
      characterFlowTabRefreshing = null;
    });
  }
  return characterFlowTabRefreshing;
}

async function mintRecaptchaInPage(siteKey, captchaAction) {
  try {
    if (typeof grecaptcha === "undefined" || !grecaptcha.enterprise) {
      return { token: null, error: "grecaptcha.enterprise not ready" };
    }
    await new Promise((resolve) => grecaptcha.enterprise.ready(resolve));
    const token = await Promise.race([
      grecaptcha.enterprise.execute(siteKey, { action: captchaAction }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("reCAPTCHA execute timed out")), 15_000)),
    ]);
    return { token, error: null };
  } catch (error) {
    return {
      token: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function bridgeProviderRequest(provider, method = "GET", { interactive = true } = {}) {
  const { port } = await chrome.storage.local.get("port");
  if (!Number.isInteger(port)) {
    return { ok: false, data: { provider, connected: false, authenticated: false, sessionState: "offline" } };
  }
  const route = provider === PROVIDER.GOOGLE_FLOW
    ? `/api/flow/${method === "POST" ? "connect" : "status"}`
    : `/api/grok/${method === "POST" ? "connect" : "status"}`;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify({ interactive }) : undefined,
      cache: "no-store",
      credentials: "omit",
    });
    const payload = await response.json();
    if (!response.ok) return { ok: false, error: payload?.error, flow: payload?.flow };
    return payload;
  } catch {
    return { ok: false, data: { provider, connected: false, authenticated: false, sessionState: "offline" } };
  }
}

function scheduleAutoCapture(provider) {
  if (![PROVIDER.GOOGLE_FLOW, PROVIDER.GROK].includes(provider)) return;
  clearTimeout(autoCaptureTimers.get(provider));
  autoCaptureTimers.set(provider, setTimeout(() => {
    autoCaptureTimers.delete(provider);
    void providerStatus(provider).then((status) => {
      if (status.loginState === "signed_in" && bus.connected) {
        return bridgeProviderRequest(provider, "POST", { interactive: false });
      }
      return null;
    }).catch(() => {});
  }, AUTO_CAPTURE_DEBOUNCE_MS));
}

async function autoCaptureSignedInProviders() {
  for (const provider of [PROVIDER.GOOGLE_FLOW, PROVIDER.GROK]) {
    const status = await providerStatus(provider);
    if (status.loginState === "signed_in") scheduleAutoCapture(provider);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
      return {
        ok: true,
        base64: btoa(binary),
        contentType: response.headers.get("content-type") || "video/mp4",
      };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : "TikTok media fetch failed" }));
    return true;
  }

  if (message?.type === "blueviral.fetchAsset") {
    (async () => {
      if (typeof message.url !== "string" || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(message.url)) {
        throw new Error("only local Blue Viral assets can be attached");
      }
      const response = await fetch(message.url, { credentials: "omit", cache: "no-store" });
      if (!response.ok) throw new Error(`reference asset HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > 10 * 1024 * 1024) throw new Error("reference image is larger than 10 MB");
      const pathname = new URL(message.url).pathname;
      return {
        ok: true,
        bytes: Array.from(new Uint8Array(buffer)),
        contentType: response.headers.get("content-type") || "image/png",
        filename: pathname.split("/").pop() || "reference.png",
      };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : "asset fetch failed" }));
    return true;
  }

  if (message?.type === PROVIDER_UPDATE) {
    const provider = message.provider;
    const loginState = message.loginState;
    const senderUrl = sender.tab?.url || "";
    if (
      Object.hasOwn(PROVIDERS, provider) &&
      ["signed_in", "signed_out", "unknown"].includes(loginState) &&
      PROVIDERS[provider].patterns.some((pattern) => hostPatternMatches(pattern, senderUrl))
    ) {
      providerCache = { ...providerCache, [provider]: { tabOpen: true, loginState } };
      void chrome.storage.local.set({ providerStatus: providerCache });
      if (loginState === "signed_in") scheduleAutoCapture(provider);
    }
    return;
  }

  if (message?.type === POPUP_STATUS) {
    Promise.all([
      chrome.storage.local.get(["connected", "port"]),
      collectProviderStatus(),
      bridgeProviderRequest(PROVIDER.GOOGLE_FLOW, "GET"),
      bridgeProviderRequest(PROVIDER.GROK, "GET"),
    ]).then(
      ([connection, providers, flowStatus, grokStatus]) => sendResponse({
        connected: Boolean(connection.connected),
        port: Number.isInteger(connection.port) ? connection.port : null,
        providers,
        flow: flowStatus?.flow || flowStatus?.data || { state: "offline", sessionState: "offline", authenticated: false, accountCount: 0 },
        grok: grokStatus?.data || { provider: "grok", connected: false, authenticated: false, sessionState: "offline", generationEnabled: false },
      }),
    );
    return true;
  }

  if (message?.type === POPUP_RECONNECT) {
    bus.reconnectNow();
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === POPUP_OPEN_PROVIDER) {
    try {
      const provider = requireProvider(message.provider);
      (provider === PROVIDER.GROK
        ? bridgeProviderRequest(provider, "POST")
        : focusProviderFromPopup(provider))
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch(() => sendResponse({ ok: false, error: "provider tab could not be opened" }));
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : "invalid provider" });
    }
    return true;
  }

  if (message?.type === POPUP_CONNECT_FLOW) {
    bridgeProviderRequest(PROVIDER.GOOGLE_FLOW, "POST").then(sendResponse);
    return true;
  }
});

function hostPatternMatches(pattern, url) {
  try {
    const host = new URL(url).hostname;
    if (pattern.includes("labs.google")) return host === "labs.google";
    if (pattern.includes("grok.com")) return host === "grok.com";
    if (pattern.includes("tiktok.com")) return host === "tiktok.com" || host.endsWith(".tiktok.com");
    return false;
  } catch {
    return false;
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    // Re-run discovery even while connected. Portable instances deliberately move their
    // Bridge when a port is occupied, and a stored connection can otherwise remain attached
    // to an older Electron/Portable Bridge forever.
    void bus.refreshTarget();
    if (bus.connected) sendHeartbeat();
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  const currentUrl = String(tab?.url || tab?.pendingUrl || changeInfo.url || "");
  if (currentUrl.includes("blueviral_wake=")) {
    void extensionInstallId().then((installId) => captureAndCleanWakeTabs(installId));
  }
  if (changeInfo.status !== "complete" || typeof tab?.url !== "string") return;
  if (tab.url.startsWith("https://labs.google/")) scheduleAutoCapture(PROVIDER.GOOGLE_FLOW);
  if (tab.url.startsWith("https://grok.com/")) scheduleAutoCapture(PROVIDER.GROK);
});

chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed || !cookie?.value) return;
  const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  if (domain === "labs.google" && LABS_SESSION_COOKIE.test(cookie.name)) scheduleAutoCapture(PROVIDER.GOOGLE_FLOW);
  if (domain === "grok.com" && GROK_SESSION_COOKIES.has(cookie.name)) scheduleAutoCapture(PROVIDER.GROK);
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  void setConnected(false);
  void bus.ensure();
});

chrome.runtime.onStartup.addListener(() => void bus.refreshTarget());

void chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
void setConnected(false);
void bus.ensure();
