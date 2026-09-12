// Only refreshCaptcha is serialized. It NAVIGATES the shared Flow tab, so two concurrent
// refreshes would issue overlapping navigations on the same tab and corrupt its state.
//
// ensureFlowTab and mintCaptcha used to be in here too, and that was the throughput ceiling:
// every generation had to wait for every other one before it could even ask for a token, so
// N concurrent jobs cost N x (tab work + mint) in series. Minting does not need the lock -
// grecaptcha.enterprise.execute is just a script call against a page that is already loaded,
// and concurrent mints against one shared tab are exactly how the reference implementation
// (Aotutik/build_no_login) runs 10 parallel jobs without trouble. Tab CREATION is still
// deduped inside the Extension by an in-flight promise, which is the part that actually needs
// protecting - not the mint.
const DEFAULT_SERIAL_ACTIONS = new Set(["refreshCaptcha"]);

export function createSerializedFlowExtensionCommand(dispatch, { serialActions = DEFAULT_SERIAL_ACTIONS } = {}) {
  if (typeof dispatch !== "function") throw new Error("Extension command dispatch is required");
  const tails = new Map();
  return async function serializedFlowExtensionCommand(action, data = {}, timeoutMs = 10_000, installId = "", options = {}) {
    if (!serialActions.has(action)) return dispatch(action, data, timeoutMs, installId, options);
    const key = installId || "active-flow-profile";
    const prior = tails.get(key) || Promise.resolve();
    let release;
    const done = new Promise((resolve) => { release = resolve; });
    const tail = prior.catch(() => undefined).then(() => done);
    tails.set(key, tail);
    let abort;
    try {
      if (options.signal?.aborted) throw new Error("Queue runner stopped");
      await Promise.race([
        prior.catch(() => undefined),
        options.signal ? new Promise((_, reject) => {
          abort = () => reject(new Error("Queue runner stopped"));
          options.signal.addEventListener("abort", abort, { once: true });
        }) : new Promise(() => {}),
      ]);
      if (options.signal?.aborted) throw new Error("Queue runner stopped");
      return await dispatch(action, data, timeoutMs, installId, options);
    } finally {
      if (abort) options.signal?.removeEventListener("abort", abort);
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

export const SERIAL_FLOW_EXTENSION_ACTIONS = Object.freeze([...DEFAULT_SERIAL_ACTIONS]);
