import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  hardenSecretFile,
  protectSecret,
  unprotectSecret,
} from "./os-secret-store.mjs";
import { FLOW_IMAGE_MODEL } from "../lib/pipeline/flow-image-model.js";

const FLOW_API_BASE = "https://aisandbox-pa.googleapis.com/v1";
const FLOW_PROJECT_CREATE_URL = "https://labs.google/fx/api/trpc/project.createProject";
const FLOW_SESSION_URL = "https://labs.google/fx/api/auth/session";
const FLOW_TOOL = "PINHOLE";
const FLOW_MODEL = FLOW_IMAGE_MODEL;
const FLOW_ASPECT = "IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR";
const FLOW_SITE_KEY = "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV";
const FLOW_CAPTCHA_ACTION = "IMAGE_GENERATION";
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const FLOW_IMAGE_HOSTS = new Set(["flow-content.google"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class CharacterFlowError extends Error {
  constructor(code, message, { status = 502, stage = "unknown", retryable = false } = {}) {
    super(message);
    this.name = "CharacterFlowError";
    this.code = code;
    this.status = status;
    this.stage = stage;
    this.retryable = retryable;
  }
}

function defaultAccountStorePath() {
  const localAppData = process.env.LOCALAPPDATA
    || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Blue Viral", "flow-accounts.json");
}

function accountStorePath() {
  return path.resolve(process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE || defaultAccountStorePath());
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function safeAccountId(value) {
  const id = asNonEmptyString(value);
  return id ? id.slice(0, 128) : "";
}

function normalizeAccount(raw, index) {
  const session = isRecord(raw?.session) ? raw.session : {};
  const accessToken = asNonEmptyString(
    raw?.accessToken || raw?.access_token || session.accessToken || session.access_token,
  );
  const cookie = asNonEmptyString(
    raw?.cookie || raw?.cookieHeader || raw?.sessionCookie || session.cookie || session.cookieHeader,
  );
  return {
    ...raw,
    id: safeAccountId(raw?.id || raw?.accountId || raw?.email) || `flow-account-${index + 1}`,
    enabled: raw?.enabled !== false,
    accessToken,
    cookie,
    cookieProtected: asNonEmptyString(raw?.cookieProtected),
    cookieInjectProtected: asNonEmptyString(raw?.cookieInjectProtected),
    authMode: asNonEmptyString(raw?.authMode),
    email: asNonEmptyString(raw?.email),
    installId: asNonEmptyString(raw?.installId),
    sessionExpiresAt: asNonEmptyString(raw?.sessionExpiresAt || raw?.expires),
    mainProjectId: asNonEmptyString(raw?.mainProjectId || raw?.projectId),
    characterProjectId: asNonEmptyString(raw?.characterProjectId),
  };
}

async function readAccountDocumentOptional() {
  const filename = accountStorePath();
  try {
    const parsed = JSON.parse(await readFile(filename, "utf8"));
    const source = Array.isArray(parsed) ? parsed : parsed?.accounts;
    if (!Array.isArray(source)) return { filename, document: { accounts: [] }, accounts: [] };
    return {
      filename,
      document: Array.isArray(parsed) ? { accounts: parsed } : parsed,
      accounts: source.map(normalizeAccount),
    };
  } catch {
    return { filename, document: { accounts: [] }, accounts: [] };
  }
}

async function atomicWriteAccountDocument(filename, document) {
  const temp = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, filename);
  await hardenSecretFile(filename);
}

async function loadAccountDocument() {
  const filename = accountStorePath();
  let document;
  try {
    document = JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CharacterFlowError(
        "FLOW_ACCOUNT_UNAVAILABLE",
        "Flow ยังไม่ได้เชื่อมต่อ",
        { status: 503, stage: "flow.connection", retryable: false },
      );
    }
    throw new CharacterFlowError(
      "FLOW_ACCOUNT_UNAVAILABLE",
      "Flow ยังไม่ได้เชื่อมต่อ",
      { status: 503, stage: "flow.connection", retryable: false },
    );
  }
  const source = Array.isArray(document) ? document : document?.accounts;
  if (!Array.isArray(source)) {
    throw new CharacterFlowError(
      "FLOW_ACCOUNT_UNAVAILABLE",
      "Flow ยังไม่ได้เชื่อมต่อ",
      { status: 503, stage: "flow.connection", retryable: false },
    );
  }
  return {
    filename,
    document: Array.isArray(document) ? { accounts: document } : document,
    accounts: source.map(normalizeAccount),
  };
}

async function persistCharacterProject(loaded, accountId, characterProjectId) {
  let latestDocument = loaded.document;
  try {
    const parsed = JSON.parse(await readFile(loaded.filename, "utf8"));
    if (isRecord(parsed) && Array.isArray(parsed.accounts)) latestDocument = parsed;
  } catch {
    // The lock holder still has a valid snapshot. A later atomic rename prevents
    // readers from observing partial JSON.
  }
  const source = Array.isArray(latestDocument.accounts) ? latestDocument.accounts : [];
  const accounts = source.map((raw, index) => {
    const normalized = normalizeAccount(raw, index);
    return normalized.id === accountId ? { ...raw, characterProjectId } : raw;
  });
  const nextDocument = { ...latestDocument, accounts };
  await atomicWriteAccountDocument(loaded.filename, nextDocument);
}

async function withAccountStoreLock(filename, operation) {
  const lockPath = `${filename}.lock`;
  await mkdir(path.dirname(filename), { recursive: true });
  const deadline = Date.now() + 10_000;
  let handle = null;
  while (!handle) {
    try {
      handle = await import("node:fs/promises").then(({ open }) =>
        open(lockPath, "wx", 0o600));
      await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const { stat, unlink } = await import("node:fs/promises");
        const details = await stat(lockPath);
        if (Date.now() - details.mtimeMs > 30_000) {
          await unlink(lockPath);
          continue;
        }
      } catch (nested) {
        if (nested?.code === "ENOENT") continue;
      }
      if (Date.now() >= deadline) {
        throw new CharacterFlowError(
          "FLOW_PROJECT_FAILED",
          "Flow กำลังถูกใช้งานโดย Process อื่น",
          { status: 502, stage: "project.lock", retryable: true },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await operation();
  } finally {
    await handle.close().catch(() => {});
    await import("node:fs/promises")
      .then(({ unlink }) => unlink(lockPath))
      .catch(() => {});
  }
}

let accountCursor = 0;

// `detail` carries the reason the capture actually failed.
//
// Every non-disconnect failure of harvestLabs used to be flattened into a bare "please sign in to
// Google Flow", which is only sometimes true - a tab that would not load, a blocked injection, a
// timeout and a genuinely signed-out session all produced the same sentence. That is how a real
// bug (a missing function in the Extension) went on reading as a login problem for two builds,
// and it is why "Flow will not connect" on another machine cannot be diagnosed remotely today.
// The message still leads with the actionable instruction; the cause is appended when there is one.
function flowLoginRequired(stage = "flow.connection", detail = "") {
  const reason = String(detail || "").trim().slice(0, 200);
  return new CharacterFlowError(
    "FLOW_LOGIN_REQUIRED",
    reason ? `กรุณาเข้าสู่ระบบ Google Flow (${reason})` : "กรุณาเข้าสู่ระบบ Google Flow",
    { status: 401, stage, retryable: false },
  );
}

function cookieHeaderFromCapture(value) {
  let rows;
  try {
    rows = JSON.parse(value);
  } catch {
    rows = null;
  }
  if (!Array.isArray(rows)) return "";
  const labsSessionName = /^(?:(?:__Secure-|__Host-)?(?:next-auth|authjs)\.session-token)(?:\.\d+)?$/;
  const googleSsoNames = new Set([
    "SID", "HSID", "SSID", "APISID", "SAPISID", "LSID",
    "__Secure-1PSID", "__Secure-3PSID",
    "__Secure-1PAPISID", "__Secure-3PAPISID",
    "__Secure-1PSIDTS", "__Secure-3PSIDTS",
  ]);
  return rows
    .filter((row) => {
      const name = asNonEmptyString(row?.name);
      const domain = asNonEmptyString(row?.domain).replace(/^\./, "").toLowerCase();
      return Boolean(name && asNonEmptyString(row?.value)) && (
        (domain === "labs.google" && labsSessionName.test(name))
        || ((domain === "google.com" || domain.endsWith(".google.com")) && googleSsoNames.has(name))
      );
    })
    .map((row) => `${row.name}=${row.value}`)
    .join("; ");
}

async function deriveFlowSession(cookie, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(FLOW_SESSION_URL, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Cookie: cookie,
        Origin: "https://labs.google",
        Referer: "https://labs.google/",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CharacterFlowError(
      "FLOW_SESSION_UNAVAILABLE",
      "ไม่สามารถตรวจสอบการเข้าสู่ระบบ Google Flow ได้",
      { status: 503, stage: "flow.session", retryable: true },
    );
  }
  if (REDIRECT_STATUSES.has(response.status) || response.status === 401 || response.status === 403) {
    throw flowLoginRequired("flow.session");
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw flowLoginRequired("flow.session");
  }
  const accessToken = asNonEmptyString(payload?.access_token || payload?.accessToken);
  if (!response.ok || !isRecord(payload?.user) || !accessToken) {
    throw flowLoginRequired("flow.session");
  }
  return {
    accessToken,
    email: asNonEmptyString(payload.user.email),
    expiresAt: asNonEmptyString(payload.expires),
  };
}

async function persistCapturedSession({ labsCookieHeader, labsCookieCapture, cookieInjectCapture, session, installId }) {
  const filename = accountStorePath();
  return withAccountStoreLock(filename, async () => {
    const loaded = await readAccountDocumentOptional();
    const source = Array.isArray(loaded.document.accounts) ? loaded.document.accounts : [];
    const cookieProtected = await protectSecret(labsCookieCapture || labsCookieHeader);
    const cookieInjectProtected = cookieInjectCapture ? await protectSecret(cookieInjectCapture) : "";
    const stableKey = session.email || labsCookieHeader;
    const accountId = `flow-${crypto.createHash("sha256").update(stableKey).digest("hex").slice(0, 16)}`;
    let matched = false;
    let matchedId = accountId;
    const accounts = [];
    for (let index = 0; index < source.length; index += 1) {
      const raw = source[index];
      const current = normalizeAccount(raw, index);
      const sameAccount = current.id === accountId
        || Boolean(session.email && current.email && current.email === session.email)
        || Boolean(installId && current.installId && current.installId === installId);
      const scrubbed = { ...raw };
      delete scrubbed.accessToken;
      delete scrubbed.access_token;
      delete scrubbed.cookie;
      delete scrubbed.cookieHeader;
      delete scrubbed.sessionCookie;
      if (isRecord(scrubbed.session)) {
        const nested = { ...scrubbed.session };
        delete nested.accessToken;
        delete nested.access_token;
        scrubbed.session = nested;
      }
      if (current.cookie && !current.cookieProtected) {
        scrubbed.cookieProtected = await protectSecret(current.cookie);
        scrubbed.authMode = "cookie";
      }
      if (sameAccount) {
        matched = true;
        matchedId = current.id || accountId;
        accounts.push({
          ...scrubbed,
          id: matchedId,
          email: session.email || current.email || "",
          enabled: true,
          authMode: "cookie",
          installId,
          cookieProtected,
          cookieInjectProtected,
          sessionExpiresAt: session.expiresAt || "",
          sessionUpdatedAt: new Date().toISOString(),
        });
      } else {
        accounts.push(scrubbed);
      }
    }
    if (!matched) {
      accounts.push({
        id: accountId,
        email: session.email,
        enabled: true,
        authMode: "cookie",
        installId,
        cookieProtected,
        cookieInjectProtected,
        sessionExpiresAt: session.expiresAt,
        sessionUpdatedAt: new Date().toISOString(),
      });
    }
    await atomicWriteAccountDocument(filename, { ...loaded.document, accounts });
    return {
      id: matched ? matchedId : accountId,
      email: session.email,
      accessToken: session.accessToken,
      cookie: labsCookieHeader,
      flowCookie: labsCookieCapture || labsCookieHeader,
      flowCookieInject: cookieInjectCapture || labsCookieCapture || labsCookieHeader,
      authMode: "cookie",
      installId,
      sessionExpiresAt: session.expiresAt,
    };
  });
}

export async function connectFlowAccount({
  extensionCommand,
  expectedInstallId = "",
  captureAction = "harvestLabs",
  captureData = {},
  fetchImpl = fetch,
} = {}) {
  if (typeof extensionCommand !== "function") {
    throw new CharacterFlowError(
      "EXTENSION_NOT_CONNECTED",
      "Extension ยังไม่ได้เชื่อมต่อ",
      { status: 503, stage: "extension.connect", retryable: true },
    );
  }
  let captured;
  try {
    // A signed-out profile is sent to labs.google/fx and given up to ~75 s to sign in (plus the
    // page load) before the Extension answers; the wait has to outlast that or the answer is
    // reported as a timeout while the operator is still typing their password.
    captured = await extensionCommand(
      captureAction,
      { provider: "google_flow", ...captureData },
      150_000,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not connected|disconnected/i.test(message)) {
      throw new CharacterFlowError(
        "EXTENSION_NOT_CONNECTED",
        "Extension ยังไม่ได้เชื่อมต่อ",
        { status: 503, stage: "extension.connect", retryable: true },
      );
    }
    throw flowLoginRequired("flow.capture", message);
  }
  // requiresLogin is the Extension's own verdict that no session cookie exists - that one really
  // is "sign in". Anything else here is a capture that failed for a different reason.
  if (!captured?.ok || captured?.requiresLogin) {
    throw flowLoginRequired("flow.capture", captured?.requiresLogin ? "" : String(captured?.error || "capture returned no session"));
  }
  const capturedInstallId = safeAccountId(captured.installId);
  if (!capturedInstallId || (expectedInstallId && capturedInstallId !== expectedInstallId)) {
    throw new CharacterFlowError(
      "FLOW_PROFILE_MISMATCH",
      "โปรไฟล์ Extension ไม่ตรงกับบัญชี Google Flow",
      { status: 409, stage: "flow.capture", retryable: false },
    );
  }

  const injectHeader = cookieHeaderFromCapture(captured.cookieInject);
  const labsCookieHeader = cookieHeaderFromCapture(captured.cookie);
  if (!labsCookieHeader) throw flowLoginRequired("flow.capture");

  let session;
  try {
    session = injectHeader
      ? await deriveFlowSession(injectHeader, fetchImpl)
      : null;
  } catch (error) {
    if (!(error instanceof CharacterFlowError) || error.code !== "FLOW_LOGIN_REQUIRED") throw error;
  }
  if (!session) session = await deriveFlowSession(labsCookieHeader, fetchImpl);
  return persistCapturedSession({
    labsCookieHeader,
    labsCookieCapture: captured.cookie,
    cookieInjectCapture: captured.cookieInject,
    session,
    installId: capturedInstallId,
  });
}

export async function flowConnectionStatus({
  extensionConnected = false,
  extensionInstallId = "",
} = {}) {
  if (!extensionConnected) {
    return { state: "offline", sessionState: "offline", authenticated: false, accountCount: 0 };
  }
  const loaded = await readAccountDocumentOptional();
  const accounts = loaded.accounts.filter((account) =>
    account.enabled
    && (account.cookieProtected || account.cookie)
    && (!extensionInstallId || (account.installId && account.installId === extensionInstallId)),
  );
  if (!accounts.length) {
    return { state: "needs_login", sessionState: "login_required", authenticated: false, accountCount: 0 };
  }
  const now = Date.now();
  const active = accounts.filter((account) => {
    if (!account.sessionExpiresAt) return true;
    const expires = Date.parse(account.sessionExpiresAt);
    return !Number.isFinite(expires) || expires > now + 30_000;
  });
  return {
    state: active.length ? "connected" : "needs_login",
    sessionState: active.length ? "authenticated" : "expired",
    authenticated: active.length > 0,
    accountCount: accounts.length,
    accountIdentifier: active[0]?.email || null,
  };
}

async function migrateLegacyAccountStore(loaded) {
  const needsMigration = loaded.accounts.some((account) =>
    account.cookie || account.accessToken,
  );
  if (!needsMigration) return;
  await withAccountStoreLock(loaded.filename, async () => {
    const latest = await readAccountDocumentOptional();
    const accounts = [];
    for (let index = 0; index < latest.document.accounts.length; index += 1) {
      const raw = latest.document.accounts[index];
      const current = normalizeAccount(raw, index);
      const next = { ...raw };
      delete next.accessToken;
      delete next.access_token;
      delete next.cookie;
      delete next.cookieHeader;
      delete next.sessionCookie;
      if (isRecord(next.session)) {
        const nested = { ...next.session };
        delete nested.accessToken;
        delete nested.access_token;
        delete nested.cookie;
        delete nested.cookieHeader;
        next.session = nested;
      }
      if (!current.cookieProtected && current.cookie) {
        next.cookieProtected = await protectSecret(current.cookie);
        next.authMode = "cookie";
      }
      accounts.push(next);
    }
    await atomicWriteAccountDocument(loaded.filename, { ...latest.document, accounts });
  });
}

export async function selectFlowAccount({
  fetchImpl = fetch,
  extensionInstallId = "",
  advanceCursor = true,
} = {}) {
  let loaded = await loadAccountDocument();
  if (extensionInstallId) {
    await migrateLegacyAccountStore(loaded);
    loaded = await loadAccountDocument();
  }
  const usable = loaded.accounts.filter((account) =>
    account.enabled
    && (account.cookieProtected || account.cookie)
    && (!extensionInstallId || (account.installId && account.installId === extensionInstallId)),
  );
  if (!usable.length) {
    throw new CharacterFlowError(
      "FLOW_ACCOUNT_UNAVAILABLE",
      "Flow ยังไม่ได้เชื่อมต่อ",
      { status: 503, stage: "flow.connection", retryable: false },
    );
  }
  const account = usable[accountCursor % usable.length];
  if (advanceCursor) accountCursor = (accountCursor + 1) % usable.length;
  if (account.cookieProtected) {
    try {
      const storedCookie = await unprotectSecret(account.cookieProtected);
      account.flowCookie = storedCookie;
      account.cookie = cookieHeaderFromCapture(storedCookie) || storedCookie;
      if (account.cookieInjectProtected) {
        account.flowCookieInject = await unprotectSecret(account.cookieInjectProtected);
      } else {
        account.flowCookieInject = account.flowCookie;
      }
    } catch {
      throw flowLoginRequired("flow.session");
    }
  }
  if (account.authMode === "cookie" || !account.accessToken) {
    const session = await deriveFlowSession(account.cookie, fetchImpl);
    account.accessToken = session.accessToken;
    account.email = session.email || account.email;
    account.sessionExpiresAt = session.expiresAt || account.sessionExpiresAt;
  }
  return { loaded, account };
}

function flowHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "text/plain;charset=UTF-8",
    Accept: "*/*",
    Origin: "https://labs.google",
    Referer: "https://labs.google/",
  };
}

function deepFind(value, key) {
  if (!value || typeof value !== "object") return null;
  if (Object.hasOwn(value, key) && value[key] !== null && value[key] !== undefined) {
    return value[key];
  }
  for (const nested of Object.values(value)) {
    const found = deepFind(nested, key);
    if (found !== null) return found;
  }
  return null;
}

async function readProviderResponse(response) {
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // Error bodies and tRPC responses are not guaranteed to be plain JSON.
  }
  return { text, payload };
}

function providerFailure(response, responseText, stage, fallbackCode) {
  if (response.status === 401) {
    return new CharacterFlowError(
      "FLOW_AUTH_EXPIRED",
      "การเชื่อมต่อ Flow หมดอายุ กรุณาเชื่อมต่อใหม่",
      { status: 401, stage, retryable: false },
    );
  }
  const unusual = response.status === 403
    && /recaptcha|unusual activity|automated quer|permission_denied/i.test(responseText);
  if (unusual) {
    return new CharacterFlowError(
      "FLOW_GENERATION_REJECTED",
      "Flow ปฏิเสธ reCAPTCHA เนื่องจากกิจกรรมผิดปกติ",
      { status: 403, stage, retryable: true },
    );
  }
  return new CharacterFlowError(
    fallbackCode,
    `Flow ตอบกลับ HTTP ${response.status}`,
    { status: 502, stage, retryable: response.status >= 500 || response.status === 429 },
  );
}

async function createCharacterProject(account, fetchImpl) {
  const body = {
    json: {
      projectTitle: `Blue Viral Characters ${new Date().toISOString().slice(0, 10)}`,
      toolName: FLOW_TOOL,
    },
  };
  let response;
  try {
    response = await fetchImpl(FLOW_PROJECT_CREATE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "*/*",
        Origin: "https://labs.google",
        Referer: "https://labs.google/fx/tools/flow",
        Cookie: account.cookie,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CharacterFlowError(
      "FLOW_PROJECT_FAILED",
      "เชื่อมต่อ Flow เพื่อสร้าง Character Project ไม่สำเร็จ",
      { status: 502, stage: "project.create", retryable: true },
    );
  }
  const result = await readProviderResponse(response);
  if (!response.ok) throw providerFailure(response, result.text, "project.create", "FLOW_PROJECT_FAILED");
  const projectId = asNonEmptyString(deepFind(result.payload, "projectId"));
  if (!projectId) {
    throw new CharacterFlowError(
      "FLOW_PROJECT_FAILED",
      "Flow ไม่ส่ง Character Project ID กลับมา",
      { status: 502, stage: "project.create", retryable: true },
    );
  }
  return projectId;
}

async function ensureCharacterProject(selected, fetchImpl) {
  if (selected.account.characterProjectId) return selected.account.characterProjectId;
  return withAccountStoreLock(selected.loaded.filename, async () => {
    const latest = await loadAccountDocument();
    const current = latest.accounts.find((account) => account.id === selected.account.id);
    if (!current?.enabled || (!current.cookie && !current.cookieProtected)) {
      throw new CharacterFlowError(
        "FLOW_ACCOUNT_UNAVAILABLE",
        "Flow ยังไม่ได้เชื่อมต่อ",
        { status: 503, stage: "flow.connection", retryable: false },
      );
    }
    current.accessToken = selected.account.accessToken;
    current.cookie = selected.account.cookie;
    selected.account = current;
    selected.loaded = latest;
    if (current.characterProjectId) return current.characterProjectId;
    const projectId = await createCharacterProject(current, fetchImpl);
    await persistCharacterProject(latest, current.id, projectId);
    current.characterProjectId = projectId;
    return projectId;
  });
}

function decodeReferenceDataUrl(value) {
  if (!value) return null;
  if (typeof value !== "string") {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "รูป Ref ไม่ถูกต้อง",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value);
  if (!match) {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "รูป Ref ต้องเป็น PNG, JPEG หรือ WEBP",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  const bytes = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!bytes.length || bytes.length > MAX_REFERENCE_BYTES) {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "รูป Ref ต้องมีขนาดไม่เกิน 10 MB",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  return bytes;
}

async function uploadReference({ account, projectId, bytes, fetchImpl }) {
  const body = {
    clientContext: { projectId, tool: FLOW_TOOL },
    imageBytes: bytes.toString("base64"),
  };
  let response;
  try {
    response = await fetchImpl(`${FLOW_API_BASE}/flow/uploadImage`, {
      method: "POST",
      headers: flowHeaders(account.accessToken),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new CharacterFlowError(
      "FLOW_REF_UPLOAD_FAILED",
      "อัปโหลดรูป Ref ไป Flow ไม่สำเร็จ",
      { status: 502, stage: "reference.upload", retryable: true },
    );
  }
  const result = await readProviderResponse(response);
  if (!response.ok) throw providerFailure(response, result.text, "reference.upload", "FLOW_REF_UPLOAD_FAILED");
  const mediaId = asNonEmptyString(
    result.payload?.media?.name || deepFind(result.payload, "mediaId") || deepFind(result.payload, "name"),
  );
  if (!mediaId) {
    throw new CharacterFlowError(
      "FLOW_REF_UPLOAD_FAILED",
      "Flow ไม่ส่ง mediaId ของรูป Ref กลับมา",
      { status: 502, stage: "reference.upload", retryable: true },
    );
  }
  return mediaId;
}

function clientContext(projectId, recaptchaToken) {
  return {
    recaptchaContext: {
      token: recaptchaToken,
      applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB",
    },
    projectId,
    tool: FLOW_TOOL,
    sessionId: `;${Date.now()}`,
  };
}

function generationPayload({ projectId, prompt, recaptchaToken, referenceMediaId }) {
  const context = clientContext(projectId, recaptchaToken);
  return {
    clientContext: context,
    mediaGenerationContext: { batchId: crypto.randomUUID() },
    useNewMedia: true,
    requests: [{
      clientContext: context,
      imageModelName: FLOW_MODEL,
      imageAspectRatio: FLOW_ASPECT,
      structuredPrompt: { parts: [{ text: prompt }] },
      seed: crypto.randomInt(0, 1_000_000),
      imageInputs: referenceMediaId
        ? [{ imageInputType: "IMAGE_INPUT_TYPE_REFERENCE", name: referenceMediaId }]
        : [],
    }],
  };
}

async function generateImage({ account, projectId, prompt, recaptchaToken, referenceMediaId, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(
      `${FLOW_API_BASE}/projects/${encodeURIComponent(projectId)}/flowMedia:batchGenerateImages`,
      {
        method: "POST",
        headers: flowHeaders(account.accessToken),
        body: JSON.stringify(generationPayload({
          projectId,
          prompt,
          recaptchaToken,
          referenceMediaId,
        })),
        // Flow genuinely takes longer than 120s for some prompts under load — aborting too
        // early here doesn't cancel the job on Flow's side, it just discards our own connection
        // while Flow keeps rendering the free NARWHAL image with no way for us to retrieve it.
        // 240s gives real generations enough room to finish over this same connection instead.
        signal: AbortSignal.timeout(240_000),
      },
    );
  } catch (fetchError) {
    console.error("[DEBUG generateImage fetch failed]", fetchError);
    throw new CharacterFlowError(
      "FLOW_GENERATION_REJECTED",
      "เชื่อมต่อ Flow เพื่อสร้างภาพไม่สำเร็จ",
      { status: 502, stage: "image.generate", retryable: true },
    );
  }
  const result = await readProviderResponse(response);
  if (!response.ok) throw providerFailure(response, result.text, "image.generate", "FLOW_GENERATION_REJECTED");
  const generation = unwrapGenerationPayload(result.payload);
  const fifeUrl = asNonEmptyString(deepFind(generation, "fifeUrl"));
  const mediaId = asNonEmptyString(deepFind(generation, "mediaId") || generation?.media?.[0]?.name);
  if (!fifeUrl || !mediaId) {
    throw new CharacterFlowError(
      "FLOW_RESULT_INVALID",
      "Flow ส่งผลลัพธ์ภาพไม่สมบูรณ์",
      { status: 502, stage: "image.result", retryable: false },
    );
  }
  const dimensions = generation?.media?.[0]?.image?.dimensions
    || deepFind(generation, "dimensions")
    || {};
  return {
    fifeUrl,
    mediaId,
    width: Number.isFinite(Number(dimensions.width)) ? Number(dimensions.width) : null,
    height: Number.isFinite(Number(dimensions.height)) ? Number(dimensions.height) : null,
  };
}

function unwrapGenerationPayload(payload) {
  const nestedText = payload?.response?.content?.text ?? payload?.content?.text;
  if (typeof nestedText === "string" && nestedText.trim()) {
    try {
      const nested = JSON.parse(nestedText);
      if (isRecord(nested)) return nested;
    } catch {
      // Fall back to the already parsed direct provider response.
    }
  }
  return payload;
}

function validateFlowContentUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new CharacterFlowError(
      "FLOW_DOWNLOAD_FAILED",
      "URL ผลลัพธ์จาก Flow ไม่ถูกต้อง",
      { status: 502, stage: "result.download", retryable: false },
    );
  }
  if (
    url.protocol !== "https:"
    || !FLOW_IMAGE_HOSTS.has(url.hostname.toLowerCase())
    || url.username
    || url.password
    || (url.port && url.port !== "443")
  ) {
    throw new CharacterFlowError(
      "FLOW_DOWNLOAD_FAILED",
      "Flow ส่ง URL ผลลัพธ์จาก Host ที่ไม่ได้รับอนุญาต",
      { status: 502, stage: "result.download", retryable: false },
    );
  }
  return url;
}

async function readLimitedBody(response) {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_OUTPUT_BYTES) {
    throw new CharacterFlowError(
      "FLOW_DOWNLOAD_FAILED",
      "ไฟล์ผลลัพธ์จาก Flow ใหญ่เกิน 20 MB",
      { status: 502, stage: "result.download", retryable: false },
    );
  }
  if (!response.body?.getReader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_OUTPUT_BYTES) {
      throw new CharacterFlowError(
        "FLOW_DOWNLOAD_FAILED",
        "ไฟล์ผลลัพธ์จาก Flow ใหญ่เกิน 20 MB",
        { status: 502, stage: "result.download", retryable: false },
      );
    }
    return bytes;
  }
  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_OUTPUT_BYTES) {
        await reader.cancel();
        throw new CharacterFlowError(
          "FLOW_DOWNLOAD_FAILED",
          "ไฟล์ผลลัพธ์จาก Flow ใหญ่เกิน 20 MB",
          { status: 502, stage: "result.download", retryable: false },
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function verifiedImageExtension(contentType, bytes) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (type === "image/png"
    && bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return ".png";
  }
  if (type === "image/jpeg"
    && bytes.length >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ".jpg";
  }
  if (type === "image/webp"
    && bytes.length >= 12
    && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  throw new CharacterFlowError(
    "FLOW_DOWNLOAD_FAILED",
    "ผลลัพธ์จาก Flow ไม่ใช่ไฟล์ภาพที่รองรับ",
    { status: 502, stage: "result.download", retryable: false },
  );
}

async function downloadImage({ fifeUrl, mediaId, mediaDir, mediaBaseUrl, fetchImpl }) {
  let currentUrl = validateFlowContentUrl(fifeUrl);
  let response = null;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    try {
      response = await fetchImpl(currentUrl, {
        method: "GET",
        credentials: "omit",
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new CharacterFlowError(
        "FLOW_DOWNLOAD_FAILED",
        "ดาวน์โหลดภาพจาก Flow ไม่สำเร็จ",
        { status: 502, stage: "result.download", retryable: true },
      );
    }
    if (!REDIRECT_STATUSES.has(response.status)) break;
    if (redirectCount === 3) {
      throw new CharacterFlowError(
        "FLOW_DOWNLOAD_FAILED",
        "Flow redirect ผลลัพธ์มากเกินไป",
        { status: 502, stage: "result.download", retryable: false },
      );
    }
    const location = response.headers.get("location");
    currentUrl = validateFlowContentUrl(new URL(location || "", currentUrl).toString());
  }
  if (!response.ok) {
    throw new CharacterFlowError(
      "FLOW_DOWNLOAD_FAILED",
      `ดาวน์โหลดภาพจาก Flow ไม่สำเร็จ (HTTP ${response.status})`,
      { status: 502, stage: "result.download", retryable: true },
    );
  }
  const bytes = await readLimitedBody(response);
  if (!bytes.length) {
    throw new CharacterFlowError(
      "FLOW_DOWNLOAD_FAILED",
      "ไฟล์ผลลัพธ์จาก Flow มีขนาดไม่ถูกต้อง",
      { status: 502, stage: "result.download", retryable: true },
    );
  }
  const extension = verifiedImageExtension(response.headers.get("content-type"), bytes);
  const filename = `character-${mediaId.replace(/[^A-Za-z0-9_-]/g, "_")}${extension}`;
  const categoryDir = path.join(mediaDir, "character");
  await mkdir(categoryDir, { recursive: true });
  await writeFile(path.join(categoryDir, filename), bytes);
  return `${mediaBaseUrl}/media/character/${encodeURIComponent(filename)}`;
}

function validateGenerateInput(input) {
  const prompt = asNonEmptyString(input?.prompt);
  if (!prompt || prompt.length > 20_000) {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "Prompt ต้องมีความยาว 1–20,000 ตัวอักษร",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  if (input?.provider && input.provider !== "google-flow") {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "Character Generate รองรับ Google Flow เท่านั้น",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  if (input?.aspectRatio && input.aspectRatio !== "3:4") {
    throw new CharacterFlowError(
      "VALIDATION_ERROR",
      "Character Generate ใช้สัดส่วนภาพ 3:4 เท่านั้น",
      { status: 400, stage: "validate", retryable: false },
    );
  }
  return {
    prompt,
    referenceBytes: decodeReferenceDataUrl(input?.referenceImageDataUrl),
  };
}

function requireExtensionResult(result, stage) {
  if (!result?.ok) {
    throw new CharacterFlowError(
      stage === "captcha.refresh" ? "FLOW_CAPTCHA_FAILED" : "FLOW_CAPTCHA_FAILED",
      result?.error || "Extension ไม่สามารถเตรียม Flow ได้",
      { status: 502, stage, retryable: true },
    );
  }
  return result;
}

async function executeExtension(extensionCommand, action, data, timeoutMs, stage) {
  try {
    return requireExtensionResult(
      await extensionCommand(action, data, timeoutMs),
      stage,
    );
  } catch (error) {
    if (error instanceof CharacterFlowError) throw error;
    const disconnected = /not connected|disconnected/i.test(
      error instanceof Error ? error.message : String(error),
    );
    throw new CharacterFlowError(
      disconnected ? "EXTENSION_NOT_CONNECTED" : "FLOW_CAPTCHA_FAILED",
      disconnected
        ? "Extension ยังไม่เชื่อมต่อ"
        : "Extension ไม่สามารถเตรียม reCAPTCHA สำหรับ Flow ได้",
      {
        status: disconnected ? 503 : 502,
        stage,
        retryable: true,
      },
    );
  }
}

export function publicCharacterFlowError(error) {
  if (error instanceof CharacterFlowError) {
    return {
      status: error.status,
      body: {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          stage: error.stage,
          retryable: error.retryable,
        },
      },
    };
  }
  return {
    status: 500,
    body: {
      ok: false,
      error: {
        code: "CHARACTER_GENERATION_FAILED",
        message: "สร้างตัวละครไม่สำเร็จ",
        stage: "unknown",
        retryable: false,
      },
    },
  };
}

export async function runCharacterGenerate(input, {
  extensionCommand,
  refreshFlowSession,
  extensionInstallId = "",
  mediaDir,
  mediaBaseUrl,
  fetchImpl = fetch,
} = {}) {
  const { prompt, referenceBytes } = validateGenerateInput(input);
  if (typeof extensionCommand !== "function") {
    throw new CharacterFlowError(
      "EXTENSION_NOT_CONNECTED",
      "Extension ยังไม่เชื่อมต่อ",
      { status: 503, stage: "extension.connect", retryable: true },
    );
  }

  const jobId = `character-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  let selected;
  try {
    selected = await selectFlowAccount({ fetchImpl, extensionInstallId });
  } catch (error) {
    const authRecovery = error instanceof CharacterFlowError
      && ["FLOW_ACCOUNT_UNAVAILABLE", "FLOW_LOGIN_REQUIRED", "FLOW_AUTH_EXPIRED"].includes(error.code);
    if (!authRecovery || typeof refreshFlowSession !== "function") throw error;
    await refreshFlowSession();
    selected = await selectFlowAccount({ fetchImpl, extensionInstallId });
  }
  const projectId = await ensureCharacterProject(selected, fetchImpl);
  const referenceMediaId = referenceBytes
    ? await uploadReference({
      account: selected.account,
      projectId,
      bytes: referenceBytes,
      fetchImpl,
    })
    : null;

  await executeExtension(
    extensionCommand,
    "ensureFlowTab",
    // The room, so the tab is parked where grecaptcha actually loads - the home page carries none.
    { provider: "google_flow", projectId },
    90_000,
    "extension.ensureTab",
  );

  async function mintCaptcha() {
    const result = await executeExtension(
      extensionCommand,
      "mintCaptcha",
      {
        provider: "google_flow",
        siteKey: FLOW_SITE_KEY,
        captchaAction: FLOW_CAPTCHA_ACTION,
        projectId,
      },
      150_000,
      "captcha.mint",
    );
    if (!asNonEmptyString(result.token)) {
      throw new CharacterFlowError(
        "FLOW_CAPTCHA_FAILED",
        "Extension ไม่ส่ง reCAPTCHA Token กลับมา",
        { status: 502, stage: "captcha.mint", retryable: true },
      );
    }
    return result.token;
  }

  // Flow generation fails intermittently for reasons that a plain resend usually clears —
  // 403 recaptcha rejection, a batchGenerateImages response that's missing fifeUrl/mediaId
  // (the image finishes rendering a beat later, still visible in Flow's own tab), or a raw
  // network blip (e.g. ECONNRESET). Resend automatically up to MAX_GENERATE_ATTEMPTS times
  // before surfacing "ลอง Generate ใหม่" for the user to retry manually.
  const MAX_GENERATE_ATTEMPTS = 3;
  let generated;
  for (let attempt = 1; attempt <= MAX_GENERATE_ATTEMPTS; attempt += 1) {
    try {
      generated = await generateImage({
        account: selected.account,
        projectId,
        prompt,
        recaptchaToken: await mintCaptcha(),
        referenceMediaId,
        fetchImpl,
      });
      break;
    } catch (error) {
      if (attempt === MAX_GENERATE_ATTEMPTS) throw error;
      const recaptchaRejected = error instanceof CharacterFlowError
        && error.code === "FLOW_GENERATION_REJECTED"
        && error.status === 403;
      if (recaptchaRejected) {
        await executeExtension(
          extensionCommand,
          "refreshCaptcha",
          { provider: "google_flow" },
          45_000,
          "captcha.refresh",
        );
      } else {
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
    }
  }

  const outputUrl = await downloadImage({
    fifeUrl: generated.fifeUrl,
    mediaId: generated.mediaId,
    mediaDir,
    mediaBaseUrl,
    fetchImpl,
  });
  return {
    jobId,
    status: "completed",
    provider: "google-flow",
    aspectRatio: "3:4",
    outputUrl,
    mediaId: generated.mediaId,
    width: generated.width,
    height: generated.height,
  };
}

export const __testing = Object.freeze({
  FLOW_ASPECT,
  FLOW_MODEL,
  generationPayload,
  validateGenerateInput,
  validateFlowContentUrl,
  verifiedImageExtension,
  unwrapGenerationPayload,
  cookieHeaderFromCapture,
  deriveFlowSession,
  accountStorePath,
});
