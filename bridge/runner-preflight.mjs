const REFRESHABLE_CODES = new Set([
  "FLOW_ACCOUNT_UNAVAILABLE",
  "FLOW_LOGIN_REQUIRED",
  "FLOW_SESSION_UNAVAILABLE",
  "FLOW_SESSION_NOT_READY",
]);

export class RunnerPreflightError extends Error {
  constructor(message = "Google Flow session and numeric credit balance are required before Run.", code = "FLOW_SESSION_NOT_READY", action = "reconnect_flow") {
    super(message);
    this.name = "RunnerPreflightError";
    this.code = code;
    this.action = action;
  }
}

function safeFailure(error) {
  if (error?.code && !REFRESHABLE_CODES.has(error.code)) return error;
  return new RunnerPreflightError();
}

export async function ensureRunnerSessionReady({
  installId,
  status,
  select,
  refresh,
  probe,
  credits,
  requireCredits = true,
} = {}) {
  if (!installId || typeof status !== "function" || typeof select !== "function"
    || typeof refresh !== "function" || typeof probe !== "function" || typeof credits !== "function") {
    throw new RunnerPreflightError();
  }
  let refreshed = false;
  let current = await status();
  if (current?.authenticated !== true) {
    try {
      await refresh();
      refreshed = true;
    } catch (error) {
      throw safeFailure(error);
    }
  }

  const verify = async () => {
    const account = await select();
    if (!account?.installId || account.installId !== installId) throw new RunnerPreflightError();
    const readiness = await probe(account);
    if (readiness?.authenticated !== true) throw new RunnerPreflightError();
    return account;
  };

  let account;
  try {
    account = await verify();
  } catch (error) {
    if (refreshed) throw safeFailure(error);
    try {
      await refresh();
      refreshed = true;
      account = await verify();
    } catch (refreshError) {
      throw safeFailure(refreshError);
    }
  }

  current = await status();
  if (current?.authenticated !== true) throw new RunnerPreflightError();
  let creditStatus;
  try {
    creditStatus = await credits(account);
  } catch (error) {
    if (error?.code === "FLOW_PROFILE_MISMATCH") {
      throw new RunnerPreflightError("Selected Google Flow profile no longer matches the generation account.", "FLOW_PROFILE_MISMATCH", "select_flow_account");
    }
    if (!requireCredits) creditStatus = null;
    else if (error?.code === "FLOW_CREDIT_EMPTY") {
      throw new RunnerPreflightError("Selected Google Flow account has no remaining credits.", "FLOW_CREDIT_EMPTY", "review_flow_credits");
    } else {
      throw new RunnerPreflightError("Google Flow did not return a numeric credit balance. Re-connect Flow and retry.", "FLOW_CREDIT_UNAVAILABLE", "reconnect_flow");
    }
  }
  if (requireCredits && (creditStatus?.authenticated !== true || !Number.isInteger(creditStatus?.remainingCredits) || creditStatus.remainingCredits <= 0)) {
    const empty = creditStatus?.remainingCredits === 0;
    throw new RunnerPreflightError(
      empty ? "Selected Google Flow account has no remaining credits." : "Google Flow did not return a numeric credit balance. Re-connect Flow and retry.",
      empty ? "FLOW_CREDIT_EMPTY" : "FLOW_CREDIT_UNAVAILABLE",
      empty ? "review_flow_credits" : "reconnect_flow",
    );
  }
  return {
    ready: true,
    authenticated: true,
    refreshed,
    account,
    flow: current,
    creditStatus,
  };
}
