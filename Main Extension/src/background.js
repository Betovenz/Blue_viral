import { ReconnectingWS } from "./lib/ws-client.js";
import {
  FLOW_RPC, RECAPTCHA_TOKEN_PLACEHOLDER, buildMediaGetInner, buildMediaPollInner, buildVideoSubmitInner,
  extractRpcError, extractRpcFrame, hasQuotaFlag, parseMediaGetFrame, parseMediaPollFrame, parseVideoSubmitFrame,
} from "./lib/flow-batchexecute.js";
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
    // Flow moved to its own domain; labs.google/fx/tools/flow only redirects here now. Opening
    // the destination directly avoids a redirect hop that briefly leaves the tab on a URL the
    // matchers below would have to special-case.
    url: "https://flow.google.com/",
    // Signed-in Flow redirects labs.google/fx/tools/flow -> flow.google.com, and grecaptcha
    // enterprise is loaded on THAT page (confirmed in a HAR of a real session: the
    // /recaptcha/enterprise/reload calls carry this site key and the IMAGE_GENERATION /
    // VIDEO_GENERATION actions). Matching only labs.google meant the real Flow tab was
    // invisible here, so minting ran against a page with no grecaptcha and failed with
    // "grecaptcha.enterprise not ready", while a fresh labs.google tab was opened every time.
    patterns: ["https://labs.google/*", "https://flow.google.com/*"],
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
const POPUP_CLOSE_STALE_FLOW_TABS = "blueviral.popup.closeStaleFlowTabs";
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
      const result = await ensureCharacterFlowTab({ projectId: message.data?.projectId || "" });
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow tab could not be opened");
    }
    return;
  }

  // Mode A: the Extension does the whole batchexecute itself.
  if (action === ACTION.FLOW_ROOM_CREATE) {
    try {
      const { tabId, result } = await runInFlowPage(createFlowRoomInPage, [String(message.data?.title || "Blue Viral")]);
      if (!result?.ok) throw new Error(result?.error || "room create failed");
      await sendCommandResult(message, { action, ok: true, mode: "A", tabId, projectId: result.projectId, title: result.title });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow room could not be created");
    }
    return;
  }

  // Mode B: the Extension only hands the page's tokens to the Bridge, which then calls Flow.
  if (action === ACTION.FLOW_WEB_TOKENS) {
    try {
      const { tabId, result } = await runInFlowPage(readFlowWebTokensInPage);
      if (!result?.at || !result?.bl) throw new Error(`page tokens missing (url=${result?.url || "?"})`);
      await sendCommandResult(message, { action, ok: true, mode: "B", tabId, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow page tokens could not be read");
    }
    return;
  }

  // Video generation, entirely inside the Flow page: mint the reCAPTCHA token and post the
  // batchexecute submit from the same origin within milliseconds, the way the app itself does.
  if (action === ACTION.FLOW_VIDEO_SUBMIT) {
    try {
      const result = await submitFlowVideo(message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow video could not be submitted");
    }
    return;
  }

  if (action === ACTION.FLOW_MEDIA_POLL) {
    try {
      const result = await pollFlowMedia(message.data);
      await sendCommandResult(message, { action, ok: true, ...result });
    } catch (error) {
      sendError(message.jobId, error instanceof Error ? error.message : "Flow media status could not be read");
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
      const result = await refreshCharacterCaptcha(message.data?.projectId || "");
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
    } catch (error) {
      // Surface the real reason. This used to swallow the error and always report the same
      // sentence, which made a tab that simply had not finished loading indistinguishable from a
      // genuinely signed-out session - the Extension's own status said "signed_in" at the same
      // moment this said the session could not be harvested, and nothing said why.
      const detail = error instanceof Error ? error.message : String(error);
      sendError(message.jobId, `Google Labs session could not be harvested: ${detail}`);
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

const FLOW_COOKIE_DOMAINS = ["labs.google", "flow.google.com"];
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
  const perDomain = await Promise.all(
    FLOW_COOKIE_DOMAINS.map((domain) => chrome.cookies.getAll({ domain }).catch(() => [])),
  );
  const rows = perDomain.flat();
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

// A Flow reload has to re-run the app boot and its lazy grecaptcha fetch, which is a lot slower
// than the 20s default used for a plain navigation - and overrunning this wait just means minting
// against a half-loaded page, which is the failure being fixed.
const FLOW_TAB_RELOAD_WAIT_MS = 45_000;

// One definition of "this is a Flow tab", used by discovery, reuse and cleanup alike, so the
// finder and the closer can never disagree about what counts.
function isFlowTabUrl(url) {
  const value = String(url || "");
  if (value.includes("accounts.google.com")) return false;
  return value.includes("labs.google/fx") || value.startsWith("https://flow.google.com/");
}

// flow.google.com/about is the PUBLIC MARKETING page, not the app. Google sends a request there
// whenever it does not consider the visit signed in, and that page loads no grecaptcha at all -
// verified live: zero recaptcha scripts, zero iframes. Minting on it can never succeed, so it
// must not be treated as a usable Flow tab: it gets navigated back to the app instead.
function isFlowMarketingUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.hostname === "flow.google.com" && parsed.pathname.startsWith("/about");
  } catch {
    return false;
  }
}

// Sends a stranded tab back to the app and waits for it to land there.
async function returnFlowTabToApp(tabId) {
  await chrome.tabs.update(tabId, { url: PROVIDERS[PROVIDER.GOOGLE_FLOW].url });
  try {
    await waitForTabComplete(tabId, 30_000);
  } catch {
    // Slow load - the caller's own grecaptcha wait still gets its chance.
  }
}

// grecaptcha enterprise is NOT on the Flow home page. It is loaded by the page that actually has
// the generation UI - a project room - so minting against https://flow.google.com/ failed with
// "grecaptcha.enterprise not ready" no matter how many times the tab was reloaded (measured: two
// full mint attempts, ~2 minutes including a reload, both refused on the home page). This is also
// why refreshing Flow by hand appeared to fix a stalled run: the tab being looked at was a project
// page, not the home page.
//
// So every caller that is about to mint passes the projectId it is generating into, and the tab is
// parked on that room first.
const FLOW_PROJECT_URL_PREFIX = "https://flow.google.com/project/";
const FLOW_PROJECT_ID = /^[A-Za-z0-9-]{8,64}$/;

function flowProjectUrl(projectId) {
  const value = String(projectId || "").trim();
  return FLOW_PROJECT_ID.test(value) ? `${FLOW_PROJECT_URL_PREFIX}${value}` : "";
}

function isOnFlowProject(url, projectId) {
  const wanted = flowProjectUrl(projectId);
  if (!wanted) return false;
  const value = String(url || "");
  return value === wanted || value.startsWith(`${wanted}/`) || value.startsWith(`${wanted}?`) || value.startsWith(`${wanted}#`);
}

// ANY room will do. A reCAPTCHA Enterprise token is bound to the site key, the action and the
// domain - not to the room in the URL - so a token minted while sitting on one project's page is
// valid for a generation submitted into a different project.
function isOnAnyFlowProject(url) {
  return String(url || "").startsWith(FLOW_PROJECT_URL_PREFIX);
}

// Parks an already-resolved Flow tab on the room the caller is generating into. No-op when no
// usable projectId was passed, so every existing call site keeps its old behaviour.
async function parkFlowTabOnProject(tabId, projectId) {
  const wanted = flowProjectUrl(projectId);
  if (!wanted) return false;
  let current = null;
  try {
    current = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (isOnFlowProject(current?.url, projectId)) return false;
  // Already parked on SOME room: leave it there. Navigating to this job's own room instead cost
  // the whole fleet its throughput - ensureFlowTab/mintCaptcha are serialized globally per
  // profile (see bridge/flow-extension-command-queue.mjs), so with many jobs running at once the
  // one shared Flow tab thrashed between rooms and paid a full navigation plus the tab warm-up on
  // every single generation. Measured with 19 concurrent jobs: progress collapsed to roughly one
  // step per minute across the ENTIRE queue, and nine jobs had not moved at all in 13 minutes.
  if (isOnAnyFlowProject(current?.url)) return false;
  await chrome.tabs.update(tabId, { url: wanted });
  await waitForTabReloadComplete(tabId, FLOW_TAB_RELOAD_WAIT_MS);
  await wait(FLOW_TAB_WARMUP_MS);
  return true;
}

// A Flow tab that is still IN the tab strip is not necessarily still RUNNING. Chrome's memory
// saver discards inactive tabs, and a renderer can crash on its own; in both cases the tab keeps
// its id and its URL, so chrome.tabs.get and every isFlowTabUrl check here happily report "this
// is a good Flow tab" while the page behind it is gone - no app, no session, no grecaptcha.
// Scripts injected into that shell mint nothing, so a run stalled and stayed stalled until the
// tab was clicked by hand (clicking is what makes Chrome reload a discarded tab). Detect the
// dead page and reload it here so nobody has to notice and refresh Flow themselves.
//
// Two signals, because neither alone covers both cases: the discarded/frozen flags catch memory
// saver, and an injection probe catches a crashed or blanked renderer that still flies the right
// URL. Returns true when the tab was actually revived.
async function reviveFlowTabIfNeeded(tabId) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false; // Gone entirely - the caller's discovery/create path handles that.
  }
  let dead = tab.discarded === true || tab.frozen === true;
  if (!dead) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => document.readyState,
      });
      const state = results?.[0]?.result;
      dead = state !== "interactive" && state !== "complete";
    } catch {
      dead = true; // Cannot even inject - treat as dead rather than mint against it.
    }
  }
  if (!dead) return false;

  await chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
  await waitForTabReloadComplete(tabId, FLOW_TAB_RELOAD_WAIT_MS);
  await wait(FLOW_TAB_WARMUP_MS);
  return true;
}

// Collapses the browser down to ONE Flow tab: the most recently used one survives, every other
// labs.google / flow.google.com tab is closed. Driven from the popup button so it can be proven by
// hand that the Extension really can close tabs, and reusable by anything that wants to tidy up.
//
// "Most recently used" beats "the one we opened": the operator's own tab is the one they are
// looking at, and a Bridge profile wake can leave several behind that were never interacted with.
// characterFlowTabId is re-pointed at the survivor so the next mint reuses it instead of the tab
// that just disappeared.
async function collapseFlowTabsToNewest() {
  const tabs = (await chrome.tabs.query({}))
    .filter((tab) => Number.isInteger(tab.id) && typeof tab.url === "string" && isFlowTabUrl(tab.url));
  if (tabs.length === 0) return { found: 0, closed: 0, keptTabId: null };
  const [keep, ...stale] = [...tabs].sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0));
  const results = await Promise.all(stale.map((tab) => chrome.tabs.remove(tab.id).then(() => true).catch(() => false)));
  characterFlowTabId = keep.id;
  return { found: tabs.length, closed: results.filter(Boolean).length, keptTabId: keep.id, keptUrl: keep.url };
}

// Closes every Flow tab except `keepTabId`. Used when the shared tab is already known (or was
// just created) and something else - a Bridge profile wake, the operator - opened another.
async function closeOtherFlowTabs(keepTabId) {
  const stale = (await chrome.tabs.query({}))
    .filter((tab) => Number.isInteger(tab.id) && tab.id !== keepTabId && typeof tab.url === "string" && isFlowTabUrl(tab.url));
  await Promise.all(stale.map((tab) => chrome.tabs.remove(tab.id).catch(() => {})));
  return stale.length;
}

// ONE Flow tab, always - the Automate Tik rule, adopted by request. Every resolve collapses the
// browser to a single Flow tab before using it: the tab this Extension is already driving wins
// when it is still alive (so an operator glancing at another Flow tab never has it hijacked
// mid-job); otherwise the most recently used Flow tab survives and the rest are closed. A
// Bridge profile wake opens a fresh Flow tab per recovery, so without this they piled up.
async function ensureCharacterFlowTab({ active = false, projectId = "" } = {}) {
  let existing = null;
  if (Number.isInteger(characterFlowTabId)) {
    const current = await chrome.tabs.get(characterFlowTabId).catch(() => null);
    if (isFlowTabUrl(current?.url)) {
      await closeOtherFlowTabs(current.id);
      existing = current;
    } else {
      characterFlowTabId = null;
    }
  }
  if (!existing) {
    const collapsed = await collapseFlowTabsToNewest();
    existing = Number.isInteger(collapsed.keptTabId) ? await chrome.tabs.get(collapsed.keptTabId).catch(() => null) : null;
  }
  if (existing) {
    characterFlowTabId = existing.id;
    // A tab left on the marketing page goes back to the app first; any other live tab is
    // revived if Chrome discarded it, then parked on the room.
    if (isFlowMarketingUrl(existing.url)) await returnFlowTabToApp(existing.id);
    else if (!(await reviveFlowTabIfNeeded(existing.id))) await waitForTabComplete(existing.id);
    await parkFlowTabOnProject(existing.id, projectId);
    if (active) await focusTab(existing);
    return { provider: PROVIDER.GOOGLE_FLOW, tabId: existing.id, reused: true };
  }

  // Capture the in-flight promise into a local: .finally() below clears the shared slot as soon
  // as it settles, so reading the variable again after the await can find null.
  let creating = characterFlowTabCreating;
  if (!creating) {
    creating = (async () => {
      const tab = await chrome.tabs.create({
        // Open straight into the room when one was named - one navigation instead of home-then-park.
        url: flowProjectUrl(projectId) || PROVIDERS[PROVIDER.GOOGLE_FLOW].url,
        active,
      });
      if (!Number.isInteger(tab?.id)) throw new Error("Flow tab could not be opened");
      await waitForTabComplete(tab.id);
      await wait(FLOW_TAB_WARMUP_MS);
      characterFlowTabId = tab.id;
      return { provider: PROVIDER.GOOGLE_FLOW, tabId: tab.id, reused: false };
    })().finally(() => {
      characterFlowTabCreating = null;
    });
    characterFlowTabCreating = creating;
  }
  const created = await creating;
  // Anything that opened a Flow tab while ours was loading is a duplicate now.
  await closeOtherFlowTabs(created.tabId);
  await parkFlowTabOnProject(created.tabId, projectId);
  return created;
}

async function focusTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  await chrome.tabs.update(tab.id, { active: true });
  if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
}

// Sign-in / cookie-harvest page. The NextAuth session-token for labs.google is minted by the /fx
// app shell itself; /fx/tools/flow bounces straight to flow.google.com, so a tab parked on Flow
// never lands on labs.google - a signed-out profile stayed signed out with nothing to sign in on.
// When no session cookie is found, the shared tab is sent to /fx IN FRONT and given time for SSO
// to settle or for the operator to sign in there (the Automate Tik rule).
const LABS_CONNECT_URL = "https://labs.google/fx";
const LABS_SIGNIN_WAIT_MS = 75_000;

async function captureFlowSession({ active = false, attempts = 8 } = {}) {
  const opened = await ensureCharacterFlowTab({ active });
  let labs = [];
  for (let attempt = 0; attempt < attempts && labs.length === 0; attempt += 1) {
    labs = await labsSessionCookies();
    if (labs.length === 0) await wait(attempt === 0 ? 400 : 900);
  }
  const installId = await extensionInstallId();
  if (labs.length === 0) {
    // Not connected: open labs.google/fx for real (a fresh load, in front) - the /fx shell mints
    // the session-token on load once Google SSO is present, and it is the page to sign in on
    // when it is not. Then wait for the cookie to appear.
    try {
      await chrome.tabs.update(opened.tabId, { url: `${LABS_CONNECT_URL}?connect=${Date.now()}`, active: true });
      const tab = await chrome.tabs.get(opened.tabId);
      if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
      await waitForTabComplete(opened.tabId, 45_000);
    } catch {
      // The tab disappeared while surfacing sign-in; the caller still gets a Needs Login result.
    }
    const deadline = Date.now() + LABS_SIGNIN_WAIT_MS;
    while (labs.length === 0 && Date.now() < deadline) {
      await wait(2_000);
      labs = await labsSessionCookies();
    }
    if (labs.length === 0) {
      return {
        ok: false,
        requiresLogin: true,
        labsTabOpened: true,
        installId,
        cookie: "",
        cookieInject: "",
        error: "เปิด labs.google/fx ให้แล้ว — ลงชื่อเข้าใช้ Google ในแท็บนั้น แล้วกดเชื่อมต่ออีกครั้ง",
      };
    }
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


// ---------------------------------------------------------------- Flow batchexecute (A / B)
//
// Flow moved off labs.google's REST API onto flow.google.com's Boq "batchexecute" RPC. Creating
// a room is rpcid jHPbke, captured from a real session:
//
//   POST /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=jHPbke&source-path=/&bl=<build>
//        &f.sid=<session>&hl=<lang>&_reqid=<n>&rt=c
//   f.req=[[["jHPbke","[\"projects/*\",[null,[\"<title>\"]],[null,22]]",null,"generic"]]]&at=<xsrf>
//   -> response is Google's chunked envelope; the jHPbke frame carries ["<projectId>",["<title>"]]
//
// Unlike the old API this needs three values that only exist inside the page - at (XSRF),
// f.sid (session) and bl (frontend build id) - which is why there are two ways to do it and
// both are shipped for comparison. Note there is NO reCAPTCHA token anywhere in this call.
//
// Reads Boq's page globals. WIZ_global_data is the object the Angular frontend itself reads
// these from, so they are always the values the live page would send.
function readFlowWebTokensInPage() {
  const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
  return {
    at: String(data.SNlM0e || ""),          // XSRF token
    sid: String(data.FdrFJe || ""),         // f.sid
    bl: String(data.cfb2h || ""),           // frontend build id
    hl: String(data.EP1ykd ? "" : (document.documentElement.lang || "en")),
    url: location.href,
  };
}

// Runs entirely inside the Flow page (mode A): same origin, same cookies, same tokens the app
// itself uses, so nothing has to be exported and nothing can go stale between read and send.
async function createFlowRoomInPage(title) {
  const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
  const at = String(data.SNlM0e || "");
  const sid = String(data.FdrFJe || "");
  const bl = String(data.cfb2h || "");
  if (!at || !bl) return { ok: false, error: `page tokens missing at=${Boolean(at)} bl=${Boolean(bl)} url=${location.href}` };

  const inner = JSON.stringify(["projects/*", [null, [String(title || "Blue Viral")]], [null, 22]]);
  const freq = JSON.stringify([[["jHPbke", inner, null, "generic"]]]);
  const params = new URLSearchParams({
    rpcids: "jHPbke",
    "source-path": "/",
    bl,
    hl: document.documentElement.lang || "en",
    _reqid: String(Math.floor(Math.random() * 900000) + 100000),
    rt: "c",
  });
  if (sid) params.set("f.sid", sid);

  let text;
  try {
    const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" },
      body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
    });
    text = await response.text();
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, body: text.slice(0, 300) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  // Response is Google's chunked-JSON envelope prefixed with )]}' - find the jHPbke frame and
  // read the project id out of its (string-encoded) payload.
  try {
    const frame = /\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s.exec(text);
    if (!frame) return { ok: false, error: "jHPbke frame not found", body: text.slice(0, 300) };
    const payload = JSON.parse(JSON.parse(`"${frame[1]}"`));
    const projectId = Array.isArray(payload) ? String(payload[0] || "") : "";
    if (!projectId) return { ok: false, error: "no projectId in response", body: text.slice(0, 300) };
    return { ok: true, projectId, title: String(title || "") };
  } catch (error) {
    return { ok: false, error: `parse failed: ${error?.message || error}`, body: text.slice(0, 300) };
  }
}

// Both modes need a Flow APP tab (never the /about marketing page) to run in.
async function flowAppTabId() {
  const opened = await ensureCharacterFlowTab();
  const tab = await chrome.tabs.get(opened.tabId).catch(() => null);
  if (isFlowMarketingUrl(tab?.url)) await returnFlowTabToApp(opened.tabId);
  return opened.tabId;
}

async function runInFlowPage(func, args = []) {
  const tabId = await flowAppTabId();
  const results = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args });
  return { tabId, result: results?.[0]?.result };
}

async function mintCharacterCaptcha(data) {
  const siteKey = typeof data?.siteKey === "string" ? data.siteKey : "";
  const captchaAction = typeof data?.captchaAction === "string" ? data.captchaAction : "";
  if (!siteKey || !captchaAction) throw new Error("siteKey and captchaAction are required");

  let lastError = "reCAPTCHA Enterprise is not ready";
  let tabId = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Resolve the tab per attempt: the retry below reloads the page, and a tab can also be
    // closed between attempts, so a tabId read once up front can be stale by the second try.
    const opened = await ensureCharacterFlowTab({ projectId: data?.projectId || "" });
    tabId = opened.tabId;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: mintRecaptchaInPage,
        args: [siteKey, captchaAction],
      });
      const result = results?.[0]?.result;
      if (typeof result?.token === "string" && result.token) {
        return { provider: PROVIDER.GOOGLE_FLOW, tabId, token: result.token };
      }
      lastError = result?.error || lastError;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt === 0) {
      // WAIT, do not reload. Reloading resets the page's grecaptcha context, so a reload here
      // makes the retry strictly worse than the first attempt - and on a shared tab it also
      // pulls the page out from under every other job minting at the same time. grecaptcha
      // loads lazily, so the usual reason a first mint misses is simply that it had not
      // finished initialising. Giving it a moment is what the reference implementation does,
      // and reviveFlowTabIfNeeded above already handles the genuinely-dead-tab case.
      await wait(2_000);
    }
  }
  throw new Error(lastError);
}

async function refreshCharacterCaptcha(projectId = "") {
  if (!characterFlowTabRefreshing) {
    characterFlowTabRefreshing = (async () => {
      const opened = await ensureCharacterFlowTab({ projectId });
      await chrome.tabs.update(opened.tabId, { url: "https://flow.google.com/?reload=1" });
      await waitForTabComplete(opened.tabId, 30_000);
      // Land back on the room when one was named. Returning to the home page here would undo the
      // parking and put the next mint back on a page that carries no grecaptcha.
      await chrome.tabs.update(opened.tabId, { url: flowProjectUrl(projectId) || PROVIDERS[PROVIDER.GOOGLE_FLOW].url });
      await waitForTabComplete(opened.tabId, 30_000);
      characterFlowTabId = opened.tabId;
      return { provider: PROVIDER.GOOGLE_FLOW, tabId: opened.tabId };
    })().finally(() => {
      characterFlowTabRefreshing = null;
    });
  }
  return characterFlowTabRefreshing;
}

// ---------------------------------------------------------------- Flow video via batchexecute
//
// Runs INSIDE the Flow project page (world: MAIN). Mints the reCAPTCHA token there and posts the
// batchexecute envelope from the same origin straight away - the two steps the app itself does
// ~250 ms apart. `inner` arrives with placeholders (lib/flow-batchexecute.js) because this
// function is serialised by executeScript and can import nothing; the substitution is inlined.
async function submitFlowVideoInPage(siteKey, captchaAction, rpcid, inner, sourcePath, tokenPlaceholder) {
  try {
    const deadline = Date.now() + 20_000;
    while ((typeof grecaptcha === "undefined" || !grecaptcha.enterprise) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (typeof grecaptcha === "undefined" || !grecaptcha.enterprise) {
      return { ok: false, error: `grecaptcha.enterprise not ready at ${location.href}` };
    }
    const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
    const at = String(data.SNlM0e || "");
    const sid = String(data.FdrFJe || "");
    const bl = String(data.cfb2h || "");
    if (!at || !bl) return { ok: false, error: `page tokens missing at=${Boolean(at)} bl=${Boolean(bl)} url=${location.href}` };

    await new Promise((resolve) => grecaptcha.enterprise.ready(resolve));
    const token = await Promise.race([
      grecaptcha.enterprise.execute(siteKey, { action: captchaAction }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("reCAPTCHA execute timed out")), 15_000)),
    ]);
    if (!token) return { ok: false, error: "reCAPTCHA returned no token" };

    const fill = (value) => {
      if (Array.isArray(value)) return value.map(fill);
      if (value === tokenPlaceholder) return token;
      if (value === "__BLUE_VIRAL_UUID__") return crypto.randomUUID().toUpperCase();
      return value;
    };
    const freq = JSON.stringify([[[rpcid, JSON.stringify(fill(inner)), null, "generic"]]]);
    const params = new URLSearchParams({
      rpcids: rpcid,
      "source-path": sourcePath || "/",
      bl,
      hl: document.documentElement.lang || "en",
      _reqid: String(Math.floor(Math.random() * 900000) + 100000),
      rt: "c",
    });
    if (sid) params.set("f.sid", sid);
    const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" },
      body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text: text.slice(0, 200_000), url: location.href };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Same envelope without a captcha: status polls and media lookups.
async function flowRpcInPage(rpcid, inner, sourcePath) {
  try {
    const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
    const at = String(data.SNlM0e || "");
    const sid = String(data.FdrFJe || "");
    const bl = String(data.cfb2h || "");
    if (!at || !bl) return { ok: false, error: `page tokens missing at=${Boolean(at)} bl=${Boolean(bl)} url=${location.href}` };
    const freq = JSON.stringify([[[rpcid, JSON.stringify(inner), null, "generic"]]]);
    const params = new URLSearchParams({
      rpcids: rpcid,
      "source-path": sourcePath || "/",
      bl,
      hl: document.documentElement.lang || "en",
      _reqid: String(Math.floor(Math.random() * 900000) + 100000),
      rt: "c",
    });
    if (sid) params.set("f.sid", sid);
    const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" },
      body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text: text.slice(0, 200_000), url: location.href };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function flowSourcePath(projectId) {
  const url = flowProjectUrl(projectId);
  return url ? url.replace(FLOW_PROJECT_URL_PREFIX, "/project/") : "/";
}

// Flow answers a rejected token or a bad envelope with an HTTP error or a frame that carries no
// media. Both surface as an Error whose message keeps the captcha wording the Bridge's retry
// branch keys on, so a refresh-and-resubmit happens instead of a whole-step retry.
function describeFlowRpcFailure(result, rpcid) {
  if (result?.error) return result.error;
  const body = String(result?.text || "").slice(0, 300).replace(/\s+/g, " ");
  if (result?.status === 403 || /recaptcha|unusual activity/i.test(body)) return `reCAPTCHA evaluation failed (batchexecute ${rpcid} HTTP ${result?.status}): ${body}`;
  return `batchexecute ${rpcid} failed (HTTP ${result?.status}): ${body}`;
}

async function submitFlowVideo(data) {
  const siteKey = typeof data?.siteKey === "string" ? data.siteKey : "";
  const captchaAction = typeof data?.captchaAction === "string" ? data.captchaAction : "";
  const projectId = typeof data?.projectId === "string" ? data.projectId.trim() : "";
  if (!siteKey || !captchaAction) throw new Error("siteKey and captchaAction are required");
  if (!flowProjectUrl(projectId)) throw new Error("a Flow projectId is required to submit a video");
  const mode = data?.mode === "reference" ? "reference" : "startImage";
  const rpcid = mode === "reference" ? FLOW_RPC.VIDEO_REFERENCE : FLOW_RPC.VIDEO_START_IMAGE;
  const inner = buildVideoSubmitInner({ mode, prompt: data?.prompt, projectId, mediaId: data?.mediaId, videoModel: data?.videoModel });

  let lastError = "reCAPTCHA Enterprise is not ready";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // The room page is where grecaptcha lives; resolve the tab per attempt as mint does.
    const opened = await ensureCharacterFlowTab({ projectId });
    const results = await chrome.scripting.executeScript({
      target: { tabId: opened.tabId },
      world: "MAIN",
      func: submitFlowVideoInPage,
      args: [siteKey, captchaAction, rpcid, inner, flowSourcePath(projectId), RECAPTCHA_TOKEN_PLACEHOLDER],
    });
    const result = results?.[0]?.result;
    if (result?.ok) {
      const parsed = parseVideoSubmitFrame(extractRpcFrame(result.text, rpcid));
      if (parsed?.mediaId) return { provider: PROVIDER.GOOGLE_FLOW, tabId: opened.tabId, rpcid, mode, projectId, ...parsed };
      // Flow answers an exhausted quota with a normal-looking frame that just carries no media.
      if (hasQuotaFlag(result.text)) throw new Error("FLOW_USER_QUOTA_REACHED: Google Flow quota exhausted for this account");
      const rpcError = extractRpcError(result.text, rpcid);
      throw new Error(`batchexecute ${rpcid} returned no media${rpcError ? ` (rpc error ${rpcError})` : `: ${String(result.text || "").slice(0, 300).replace(/\s+/g, " ")}`}`);
    }
    lastError = describeFlowRpcFailure(result, rpcid);
    // Only a not-yet-loaded grecaptcha earns a second try; a rejected submit is the Bridge's call.
    if (!/grecaptcha\.enterprise not ready/.test(lastError)) break;
    await wait(2_000);
  }
  throw new Error(lastError);
}

async function pollFlowMedia(data) {
  const projectId = typeof data?.projectId === "string" ? data.projectId.trim() : "";
  const mediaIds = Array.isArray(data?.mediaIds) ? data.mediaIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
  if (!mediaIds.length) throw new Error("mediaIds are required");
  const tabId = await flowAppTabId();
  const sourcePath = flowSourcePath(projectId);
  const run = async (rpcid, inner) => {
    const results = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: flowRpcInPage, args: [rpcid, inner, sourcePath] });
    const result = results?.[0]?.result;
    if (!result?.ok) throw new Error(describeFlowRpcFailure(result, rpcid));
    return result.text;
  };
  let entries = [];
  try {
    entries = parseMediaPollFrame(extractRpcFrame(await run(FLOW_RPC.MEDIA_POLL_V2, [mediaIds, null, null, [1]]), FLOW_RPC.MEDIA_POLL_V2));
  } catch {
    entries = [];
  }
  if (!entries.length) {
    entries = parseMediaPollFrame(extractRpcFrame(await run(FLOW_RPC.MEDIA_POLL, buildMediaPollInner(mediaIds)), FLOW_RPC.MEDIA_POLL));
  }
  const media = [];
  for (const id of mediaIds) {
    let entry = entries.find((candidate) => candidate.mediaId === id) || { mediaId: id, status: "unknown", statusCode: null, url: null, error: null, workflowId: "", projectId: "" };
    // The poll frame reports completion but not the file; the media lookup carries the CDN url.
    if (entry.status === "completed" && !entry.url) {
      const detail = parseMediaGetFrame(extractRpcFrame(await run(FLOW_RPC.MEDIA_GET, buildMediaGetInner(id)), FLOW_RPC.MEDIA_GET));
      if (detail?.url) entry = { ...entry, url: detail.url, workflowId: entry.workflowId || detail.workflowId, projectId: entry.projectId || detail.projectId };
    }
    media.push(entry);
  }
  return { provider: PROVIDER.GOOGLE_FLOW, tabId, media };
}

async function mintRecaptchaInPage(siteKey, captchaAction) {
  try {
    // The Flow app loads reCAPTCHA lazily, so on a tab that has just opened grecaptcha is not
    // there yet. Bailing on the first look reported "not ready" for a page that was only a
    // second away from having it. Injecting the script ourselves is not an option here: the
    // page enforces Trusted Types and its CSP blocks the recaptcha script (both verified live),
    // so waiting for the app to load it is the only route.
    const deadline = Date.now() + 20_000;
    while ((typeof grecaptcha === "undefined" || !grecaptcha.enterprise) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (typeof grecaptcha === "undefined" || !grecaptcha.enterprise) {
      return { token: null, error: `grecaptcha.enterprise not ready at ${location.href}` };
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

  if (message?.type === POPUP_CLOSE_STALE_FLOW_TABS) {
    collapseFlowTabsToNewest()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : "tabs could not be closed" }));
    return true;
  }
});

function hostPatternMatches(pattern, url) {
  try {
    const host = new URL(url).hostname;
    if (pattern.includes("flow.google.com")) return host === "flow.google.com";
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
  if (tab.url.startsWith("https://labs.google/") || tab.url.startsWith("https://flow.google.com/")) scheduleAutoCapture(PROVIDER.GOOGLE_FLOW);
  if (tab.url.startsWith("https://grok.com/")) scheduleAutoCapture(PROVIDER.GROK);
});

chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed || !cookie?.value) return;
  const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  if (FLOW_COOKIE_DOMAINS.includes(domain) && LABS_SESSION_COOKIE.test(cookie.name)) scheduleAutoCapture(PROVIDER.GOOGLE_FLOW);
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
