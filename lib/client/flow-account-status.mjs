const EMPTY_STATUS = {
  state: "checking",
  connected: false,
  authenticated: false,
  sessionState: "unavailable",
  accountIdentifier: null,
  remainingCredits: null,
  subscriptionCredits: null,
  userPaygateTier: null,
  sku: null,
  serviceTier: null,
  checkedAt: null,
  freshness: "unavailable",
};

export function normalizeFlowAccountStatus(value, state = "ready") {
  if (state === "checking") return { ...EMPTY_STATUS };
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const allowedSessions = new Set(["authenticated", "needs_login", "login_required", "expired", "offline", "unsupported", "unavailable"]);
  const sessionState = allowedSessions.has(source.sessionState) ? source.sessionState : "unavailable";
  const connected = source.connected === true;
  const authenticated = connected && source.authenticated === true && sessionState === "authenticated";
  const identifier = authenticated && typeof source.accountIdentifier === "string"
    ? source.accountIdentifier.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200)
    : "";
  const credits = Number(source.remainingCredits);
  const subscriptionCredits = Number(source.subscriptionCredits);
  const safeTierCode = (value) => {
    const text = typeof value === "string" ? value.trim().toUpperCase() : "";
    return /^[A-Z0-9_]{1,100}$/.test(text) ? text : null;
  };
  return {
    state: "ready",
    connected,
    authenticated,
    sessionState,
    accountIdentifier: identifier || null,
    remainingCredits: source.remainingCredits !== null && source.remainingCredits !== "" && Number.isInteger(credits) && credits >= 0 ? credits : null,
    subscriptionCredits: source.subscriptionCredits !== null && source.subscriptionCredits !== "" && Number.isInteger(subscriptionCredits) && subscriptionCredits >= 0 ? subscriptionCredits : null,
    userPaygateTier: authenticated ? safeTierCode(source.userPaygateTier) : null,
    sku: authenticated ? safeTierCode(source.sku) : null,
    serviceTier: authenticated ? safeTierCode(source.serviceTier) : null,
    checkedAt: typeof source.checkedAt === "string" ? source.checkedAt : null,
    freshness: ["live", "cached", "unavailable"].includes(source.freshness) ? source.freshness : "unavailable",
  };
}

export function flowAccountPresentation(status) {
  if (!status || status.state === "checking") {
    return { tone: "connecting", connection: "Connecting", account: "กำลังตรวจสอบ Flow", credits: "เครดิต —", canConnect: false };
  }
  if (status.sessionState === "unsupported") {
    return { tone: "unsupported", connection: "Unsupported", account: "เวอร์ชันนี้ยังไม่รองรับ", credits: "เครดิต —", canConnect: false };
  }
  if (status.sessionState === "expired") {
    return { tone: "expired", connection: "Session expired", account: "Flow ต้องเชื่อมใหม่", credits: "เครดิต —", canConnect: true };
  }
  if (status.sessionState === "needs_login" || status.sessionState === "login_required") {
    return { tone: "login-required", connection: "Login required", account: "กรุณาเข้าสู่ระบบ Flow", credits: "เครดิต —", canConnect: true };
  }
  if (!status.connected || !status.authenticated) {
    return { tone: "offline", connection: "Offline", account: "ยังไม่ได้เชื่อม Flow", credits: "เครดิต —", canConnect: true };
  }
  return {
    tone: "connected",
    connection: "Connected",
    account: status.accountIdentifier || "เชื่อมต่อ Flow แล้ว",
    credits: status.remainingCredits === null ? "เครดิต —" : `เครดิต ${status.remainingCredits}`,
    canConnect: false,
  };
}
