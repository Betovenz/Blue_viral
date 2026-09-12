# Google Flow Story Generator — Build Spec

A self-contained specification for building an app that generates **storyboard images and
image-to-video clips** through Google Flow, driven from a local desktop app.

Written to be handed to Claude as the starting brief for a fresh project. Everything here was
derived from a working implementation and verified by live measurement; every "Measured" number is
a real result, not an estimate.

---

## 1. What you are building

For each story project:

```
create room → image 1 → video 1 → image 2 → video 2 → … → merge
                 ↑          ↑
          storyboard   image-to-video (the image is the first frame)
```

**Measured**: 10 projects × (4 images + 3 videos) in parallel = 64 artifacts in **5 min 39 s**
(~5.3 s per artifact). A single image ~35–45 s, a single 8 s video ~45–75 s.

### Scope boundary

The app does **not** automate Flow's web UI. It calls Flow's **REST API directly**. A browser is
needed for exactly two things:

1. **Minting reCAPTCHA Enterprise tokens** (§3) — impossible outside a real Flow page
2. **Harvesting session cookies** (§8)

Everything else is plain HTTP from your own process.

---

## 2. Architecture

Three processes. The split is not optional — §3 explains why.

```
┌────────────────┐   HTTP    ┌────────────────┐   WebSocket   ┌──────────────────┐
│   App / UI     │◄─────────►│   Bridge       │◄─────────────►│ Chrome Extension │
│                │           │  (local Node)  │               │  (MV3, unpacked) │
└────────────────┘           └───────┬────────┘               └────────┬─────────┘
                                     │ HTTPS (REST)                    │ executeScript
                                     ▼                                 ▼
                             ┌────────────────┐               ┌──────────────────┐
                             │  Flow REST API │               │ flow.google.com  │
                             └────────────────┘               │   (a real tab)   │
                                                              └──────────────────┘
```

| Process | Responsibility |
|---|---|
| **App** | Story data, prompts, scene order, queue, UI |
| **Bridge** | Owns the pipeline. Calls the Flow REST API. Asks the Extension for tokens/cookies. Listens on `127.0.0.1:22222` |
| **Extension** | Lives in the user's Chrome, signed in to Google. Mints reCAPTCHA tokens, reads cookies, manages the Flow tab |

**Why a separate Bridge instead of doing HTTP from the extension?** Node gives you the filesystem,
ffmpeg, long-running jobs and a stable process identity. An MV3 service worker is torn down after
~30 s idle and cannot be trusted to hold a run.

---

## 3. reCAPTCHA Enterprise — READ THIS FIRST

**This is the hardest part of the system.** Nearly every failure mode traces back here. Budget
most of your debugging time for it.

### 3.1 The constraint

Flow's generation endpoints require a **fresh reCAPTCHA Enterprise token on every submit**.

```
site key : 6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV
actions  : IMAGE_GENERATION   (image submits)
           VIDEO_GENERATION   (video submits)
```

A token can only be produced by `grecaptcha.enterprise.execute()` **running inside a real,
signed-in Flow page**. You cannot:

- generate one server-side — the score depends on browser and behavioural signals
- inject the reCAPTCHA script yourself — the Flow page enforces **Trusted Types + CSP** (both
  verified live); the injection is blocked outright
- reuse a token — each is single-assessment and short-lived

That is the entire reason a browser extension exists in this design.

### 3.2 grecaptcha is only on a PROJECT page

**The most expensive lesson in this project.**

`https://flow.google.com/` (the home page) does **not** load grecaptcha. Only a project/room page
does — the page that actually has generation UI:

```
https://flow.google.com/project/<projectId>     ← grecaptcha lives here
https://flow.google.com/                        ← no grecaptcha; minting always fails
https://flow.google.com/about                   ← marketing page, signed-out redirect target
```

**Measured**: two full mint attempts on the home page, ~2 minutes including a reload, both refused
with `grecaptcha.enterprise not ready`. Park the tab on a project page before minting.

**Any room works.** A token is bound to *site key + action + domain*, not to the room in the URL —
a token minted while sitting on room A is valid for a generation submitted into room B. Do **not**
navigate the tab per job (§6.2).

### 3.3 grecaptcha loads lazily

Even on a project page, `grecaptcha.enterprise` is not there the instant the page reports
`complete`. Wait for it:

```js
async function mintRecaptchaInPage(siteKey, captchaAction) {
  try {
    // Flow loads reCAPTCHA lazily, so on a freshly opened tab grecaptcha is not there yet.
    // Bailing on the first look reports "not ready" for a page that was a second away from
    // having it. Injecting the script ourselves is not an option: the page enforces Trusted
    // Types and its CSP blocks the recaptcha script, so waiting is the only route.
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
    return { token: null, error: error instanceof Error ? error.message : String(error) };
  }
}
```

Injected with `chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: … })`.
**`world: "MAIN"` is mandatory** — `grecaptcha` does not exist in the isolated content-script world.

### 3.4 Retry by WAITING, never by reloading

```js
if (attempt === 0) {
  // WAIT, do not reload. Reloading resets the page's grecaptcha context, so a reload here makes
  // the retry strictly worse than the first attempt - and on a shared tab it also pulls the page
  // out from under every other job minting at the same time.
  await wait(2_000);
}
```

A reference implementation that handles 10 parallel jobs without trouble states the same rule in
its own source: *"don't reload it — that resets grecaptcha"*.

### 3.5 A 403 reCAPTCHA rejection is SAFE to resubmit

Flow answers a rejected token with:

```json
{ "error": { "code": 403, "message": "reCAPTCHA evaluation failed" } }
```

The assessment runs **before any generation starts** — nothing was created, no credit spent. This
is the one 403 that stays safe to resubmit even after the HTTP call went out. Order your error
handling so it is checked **before** any "an attempt already started, resubmit is blocked" guard,
or the recovery you wrote will be unreachable.

```js
function isRecaptchaRejection(message = "") {
  const value = String(message || "");
  return /recaptcha\s+(?:evaluation|assessment)\s+failed/i.test(value)
    || (/\b403\b/.test(value) && /recaptcha/i.test(value));
}
```

Keep it **narrow**. A bare 403 can also mean a revoked session or a blocked project, where a
resubmit could double-bill.

**Measured**: 2 of 10 parallel video submits came back this way. With the branch ordered wrongly,
both were escalated into a whole-step retry instead of a cheap refresh-and-resubmit. Fixed
ordering → **10/10**.

### 3.6 Refreshing a poisoned grecaptcha context

If tokens keep getting rejected, bounce the tab to force a fresh grecaptcha init, then land back on
a project page:

```js
await chrome.tabs.update(tabId, { url: "https://flow.google.com/?reload=1" });
await waitForTabComplete(tabId, 30_000);
await chrome.tabs.update(tabId, { url: flowProjectUrl(projectId) });
await waitForTabComplete(tabId, 30_000);
```

Serialize this one — concurrent refreshes would issue overlapping navigations on a shared tab.

### 3.7 Score matters

Prefer the user's **real, most recently used** Flow tab. A cold background tab scores low and
triggers "unusual activity". If you must open your own tab, let it sit idle ~15 s before minting
from it; a warm tab scores better than one minted the instant it reports `complete`.

---

## 4. Bridge ↔ Extension protocol

WebSocket, `ws://127.0.0.1:<port>/ws/extension`. JSON frames, capped at 64 KB.

```js
export const PROTOCOL_VERSION = 4;
export const DEFAULT_PORT = 22222;
export const PORT_SCAN_SPAN = 100;   // extension scans 22222..22322

export const MSG = Object.freeze({
  EXT_HELLO: "ext.hello",     // extension → bridge, on every connect
  EXT_STATUS: "ext.status",   // extension → bridge, provider login states
  EXT_RESULT: "ext.result",   // extension → bridge, command result
  EXT_ERROR: "ext.error",     // extension → bridge, command failure
  COMMAND: "ext.command",     // bridge → extension
  EXT_PING: "ext.ping",       // bridge → extension liveness
  EXT_PONG: "ext.pong",
});

export const ACTION = Object.freeze({
  PING: "ping",
  STATUS: "status",
  ENSURE_FLOW_TAB: "ensureFlowTab",   // + { projectId } → park the tab on that room
  HARVEST_SESSION: "harvestSession",  // → session cookies
  MINT_CAPTCHA: "mintCaptcha",        // + { siteKey, captchaAction, projectId } → { token }
  REFRESH_CAPTCHA: "refreshCaptcha",  // + { projectId }
  ROOM_CREATE: "roomCreate",          // + { title } → { projectId }
});
```

Validate every inbound frame: known type, known action, job id matching
`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`, size under the cap.

### 4.1 Handshake and identity

`ext.hello` carries a **stable `installId`** (a UUID minted once into `chrome.storage.local`), a
profile label, the manifest version, the protocol version and the exact capability list.

```js
async function extensionInstallId() {
  const stored = await chrome.storage.local.get("installId");
  if (typeof stored.installId === "string" && /^[A-Za-z0-9-]{16,128}$/.test(stored.installId)) {
    return stored.installId;
  }
  const installId = crypto.randomUUID();
  await chrome.storage.local.set({ installId });
  return installId;
}
```

⚠️ **Trap**: `installId` survives a Reload but is re-minted if the extension is *removed and
re-added* (storage is cleared). Anything that pins an installId across a long run must handle it
disappearing.

### 4.2 Version compatibility — use a RANGE, not equality

Both sides check versions, and both must agree.

- Bridge advertises on `GET /api/health`:
  `{ extensionVersion: "<current>", extensionVersionMinimum: "<floor>" }`
- Extension, during port discovery, accepts a bridge only if its own manifest version sits inside
  that range; it falls back to exact equality when the bridge advertises no floor (an older bridge
  genuinely expects one version, and connecting on a guess would fail later at the capability gate).

```js
function compatibleHealth(payload) {
  if (!isRecord(payload)) return false;
  const service = String(payload.service || "").toLowerCase();
  const version = payload.protocolVersion ?? payload.protocol_version;
  const expected = String(payload.extensionVersion || "");
  if (service !== "my-app" || Number(version) !== PROTOCOL_VERSION) return false;

  const own = chrome.runtime.getManifest().version;
  const minimum = String(payload.extensionVersionMinimum || "");
  if (minimum && /^\d+(?:\.\d+)*$/.test(own)
    && /^\d+(?:\.\d+)*$/.test(minimum) && /^\d+(?:\.\d+)*$/.test(expected)) {
    return compareVersions(own, minimum) >= 0 && compareVersions(own, expected) <= 0;
  }
  return expected === own;
}
```

⚠️ **Trap**: with exact matching on both sides, **every version bump silently disconnects the
browser** until the user reloads the extension by hand — and the symptom reads as "Extension
Offline", not "version mismatch". Fixing only the server side is not enough: the extension does its
own check during port discovery, so it never even finds the port.

**Bump the extension version on EVERY edit to extension source.** The version on
`chrome://extensions` is the only way to tell which build Chrome actually has loaded. Two different
builds sharing one version will cost you hours.

### 4.3 Heartbeat

Ping every 15 s; terminate the socket if no pong within 10 s. Keep the interval well above the
worst-case duration of any single command, and never let one command's failure terminate a socket
that other in-flight commands are using.

---

## 5. Flow tab management

One shared Flow tab for the whole app.

```js
function isFlowTabUrl(url) {
  const value = String(url || "");
  if (value.includes("accounts.google.com")) return false;
  return value.startsWith("https://flow.google.com/");
}
```

### 5.1 Deduplicate tab CREATION, not minting

N parallel jobs will all find "no Flow tab" at the same instant and each open one. Share a single
in-flight create promise:

```js
let flowTabId = null;
let flowTabCreating = null;

async function ensureFlowTab({ projectId = "" } = {}) {
  if (Number.isInteger(flowTabId)) {
    try {
      const current = await chrome.tabs.get(flowTabId);
      if (isFlowTabUrl(current?.url)) {
        await reviveIfDead(flowTabId);
        await parkOnProject(flowTabId, projectId);
        return { tabId: flowTabId, reused: true };
      }
    } catch { /* closed */ }
    flowTabId = null;
  }

  const existing = await findMostRecentFlowTab();
  if (existing) {
    flowTabId = existing.id;
    await reviveIfDead(existing.id);
    await parkOnProject(existing.id, projectId);
    return { tabId: existing.id, reused: true };
  }

  // Capture the promise into a local: .finally() clears the shared slot as soon as it settles,
  // so reading the variable again after the await can find null.
  let creating = flowTabCreating;
  if (!creating) {
    creating = (async () => {
      const tab = await chrome.tabs.create({
        url: flowProjectUrl(projectId) || FLOW_HOME,
        active: false,
      });
      await waitForTabComplete(tab.id);
      await wait(FLOW_TAB_WARMUP_MS);   // 15 s: a warm tab mints a better score
      flowTabId = tab.id;
      return { tabId: tab.id, reused: false };
    })().finally(() => { flowTabCreating = null; });
    flowTabCreating = creating;
  }
  const created = await creating;
  await parkOnProject(created.tabId, projectId);
  return created;
}
```

### 5.2 A tab in the tab strip is not necessarily RUNNING

Chrome's **memory saver discards** inactive tabs. The tab keeps its id and URL, so every URL check
says "good Flow tab" while the page behind it is gone — no app, no session, no grecaptcha. Scripts
injected into that shell mint nothing, and the run stalls until somebody clicks the tab (clicking is
what makes Chrome reload a discarded tab).

```js
async function reviveIfDead(tabId) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { return false; }
  let dead = tab.discarded === true || tab.frozen === true;
  if (!dead) {
    try {
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId }, world: "MAIN", func: () => document.readyState,
      });
      dead = probe?.result !== "interactive" && probe?.result !== "complete";
    } catch {
      dead = true;   // cannot even inject — treat as dead rather than mint against it
    }
  }
  if (!dead) return false;
  await chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
  await waitForReloadComplete(tabId, 45_000);
  await wait(FLOW_TAB_WARMUP_MS);
  return true;
}
```

Two signals, because neither alone covers both cases: the flags catch memory saver, the injection
probe catches a crashed or blanked renderer that still flies the right URL.

### 5.3 Collapsing stale tabs

Recovery paths leave orphan Flow tabs behind. Provide a sweep that keeps the **most recently used**
one:

```js
async function collapseFlowTabsToNewest() {
  const tabs = (await chrome.tabs.query({}))
    .filter((t) => Number.isInteger(t.id) && typeof t.url === "string" && isFlowTabUrl(t.url));
  if (tabs.length === 0) return { found: 0, closed: 0, keptTabId: null };
  const [keep, ...stale] = [...tabs]
    .sort((l, r) => Number(r.lastAccessed || 0) - Number(l.lastAccessed || 0));
  const results = await Promise.all(
    stale.map((t) => chrome.tabs.remove(t.id).then(() => true).catch(() => false)));
  flowTabId = keep.id;   // re-point, or the next mint chases a tab that just disappeared
  return { found: tabs.length, closed: results.filter(Boolean).length, keptTabId: keep.id };
}
```

"Most recently used" beats "the one we opened": the operator's own tab is the one they are looking
at. Expose it as a popup button so a human can verify tab-closing actually works.

---

## 6. Concurrency — the throughput rules

### 6.1 Do NOT serialize minting

The instinct is to put a global lock around every tab/captcha command. **This is the single biggest
throughput mistake.**

`grecaptcha.enterprise.execute` is just a script call against an already-loaded page. Concurrent
mints against one shared tab are fine. Only navigation needs a lock:

```js
// Only refreshCaptcha is serialized: it NAVIGATES the shared tab, so two at once would corrupt
// its state. ensureFlowTab and mintCaptcha run in parallel.
const SERIAL_ACTIONS = new Set(["refreshCaptcha"]);
```

**Measured** — `ensureFlowTab` + `mintCaptcha` serialized, 19 concurrent jobs:

| | serialized | parallel |
|---|---|---|
| image submit (started→accepted) | 316–347 s | ~38 s |
| result download (accepted→completed) | 1–2 s | 1–2 s |
| 10 parallel images | **0/10 failed** | **10/10 in 54.7 s** |

Note the download row: **unchanged**. All the damage was queue waiting — easy to misread as "the
provider got slow".

### 6.2 Do NOT navigate the tab per job

Parking the shared tab on *each job's own room* costs a full navigation plus the tab warm-up on
every generation. With many jobs and one tab, it thrashes.

**Measured**: fleet progress collapsed to ~1 step per minute; 9 of 19 jobs had not moved at all
after 13 minutes. `325 s ÷ 19 jobs ≈ 17 s/job` ≈ the 15 s warm-up each job paid while everyone else
waited.

Park **only if the tab is not already on some project page**:

```js
if (isOnAnyFlowProject(current?.url)) return false;   // any room will do — see §3.2
```

### 6.3 One shared failure must not kill every job

Recovery paths that are coalesced (one shared wake/refresh for all waiters) will fail *all* waiters
at once. Re-check before believing a shared recovery's verdict:

```js
try {
  selected = await sharedRecovery(...);
} catch (error) {
  if (options.signal?.aborted) throw error;
  selected = resolveExtension(installId);   // often back by the time recovery gives up
  if (!selected) throw error;
}
```

**Measured**: 10/10 image jobs died together at 105.7 s on one shared recovery failure, while the
same job run alone succeeded in 46.3 s.

### 6.4 Running N projects at once (this is the target shape)

**Each project owns its own room. Within a project the steps are strictly sequential; across
projects everything runs in parallel.** N is a configuration value, not a constant — 10 is only
where this was measured.

```
project 1 : room ─ img1 ─ vid1 ─ img2 ─ vid2 ─ img3 ─ vid3 ─ img4   ┐
project 2 : room ─ img1 ─ vid1 ─ img2 ─ vid2 ─ img3 ─ vid3 ─ img4   │  all N at the same time
   …                                                                 │
project N : room ─ img1 ─ vid1 ─ img2 ─ vid2 ─ img3 ─ vid3 ─ img4   ┘
```

Sequential inside a project is forced by the data, not by a lock: video *n* needs the `mediaId` of
image *n*, which does not exist until that image finishes.

```js
const MAX_CONCURRENT_PROJECTS = Number(process.env.MAX_CONCURRENT_PROJECTS) || 10;

async function runProject(story) {
  const projectId = await createRoom(story.title);      // one room per project
  const artifacts = [];
  let lastImageId = null;
  for (let n = 1; n <= story.scenes + 1; n += 1) {
    const image = await generateImage({ projectId, prompt: story.look(n) });
    lastImageId = image.mediaId;
    artifacts.push(image);
    if (n > story.scenes) break;                        // 4 images / 3 videos ends on an image
    artifacts.push(await generateVideo({
      projectId,
      startImageMediaId: lastImageId,
      prompt: story.motion(n),
    }));
  }
  return artifacts;
}

// Fan out. Cap it so a huge queue does not open hundreds of rooms at once.
const results = await runWithLimit(stories, MAX_CONCURRENT_PROJECTS, runProject);
```

**Measured** — 10 projects × (4 images + 3 videos), all 10 in parallel:

```
rooms created            10/10 in 0.6 s
images                   37/40   min 24.4 / med 32.6 / max 76.5 / avg 36.8 s
videos                   27/30   min 40.7 / med 46.0 / max 94.8 / avg 49.1 s
projects completed        9/10
total wall clock         338.7 s   (5 min 39 s for 64 artifacts)
```

Per-step times stayed flat under 10× load (images ~30–40 s, videos ~45 s), which is the signal that
nothing is queueing behind a lock. The one incomplete project lost a single video to the audio
content filter (§9.3) — a provider-side dice roll, not a concurrency failure, and the retry layer in
§9.2 covers it in a real run.

#### What actually limits N

| Limit | Effect | Where |
|---|---|---|
| One shared Flow tab | fine — concurrent mints against it are safe | §6.1 |
| Room creation | see §7.5: which path you use decides whether N rooms is instant or throttled | §7.5 |
| Provider quota / credits | the real ceiling; check before fanning out | `get_credits` |
| Local CPU for merging | ffmpeg is the one genuinely serial stage | §10 |

Nothing in this design serialises generation, so raising N is a matter of quota and of how many
rooms you are willing to open — not of the architecture.

---

## 7. Flow API surface

Base: `SANDBOX_BASE` = the aisandbox generation host. Auth = bearer access token derived from the
harvested session (§8).

| Operation | Purpose |
|---|---|
| `create_project` | new room → `projectId` |
| `upload_reference` | upload a local image into a room → room-scoped `mediaId` |
| `start_image` | submit a storyboard image (needs `imageCaptcha`) |
| `poll_image` | resolve the finished image URL |
| `start_reference_video` | submit image-to-video (needs `videoCaptcha` + start image `mediaId`) |
| `poll_reference_video` | resolve the finished video URL |
| `get_credits` | remaining quota |
| `probe_session` | validate the session |

### 7.1 Image submit

```python
if not project_id or not prompt or not recaptcha_token:
    raise RuntimeError("image start requires project, prompt, and fresh captcha")

generated = await client.generate_image(
    access_token=access_token,
    recaptcha_token=recaptcha_token,
    project_id=project_id,
    prompt=prompt,
    aspect="portrait",
    model=image_model,
    seed=seed,
    reference_image_ids=reference_ids or None,
)
```

Guard on empty prompt/captcha **before** the HTTP call, so a missing prompt fails loudly instead of
silently generating something unrelated.

### 7.2 Video submit (image-to-video)

```python
request = {
    "aspectRatio": aspect_ratio,
    "textInput": {"structuredPrompt": {"parts": [{"text": prompt}]}},
    "videoModelKey": video_model,
    "seed": seed,
    "metadata": {},
    "referenceImages": [{
        "mediaId": storyboard_media_id,
        "imageUsageType": "IMAGE_USAGE_TYPE_ASSET",
    }],
}
body = {
    "mediaGenerationContext": {
        "batchId": batch_id,
        "audioFailurePreference": AUDIO_FAILURE_PREFERENCE,   # see §9.3
    },
    "clientContext": context,
    "requests": [request],
    "useV2ModelConfig": True,
}
endpoint = f"{SANDBOX_BASE}/video:batchAsyncGenerateVideoReferenceImages"
```

### 7.3 Polling

A submit returns an **accepted checkpoint** (a pending media name). Poll until a URL resolves:

```python
async def resolve_when_ready():
    deadline = loop.time() + 300
    while loop.time() < deadline:
        try:
            media_url = await client.resolve_media_url(
                cookie_header=cookie_header, media_name=media_name)
            if str(media_url or "").strip():
                return str(media_url).strip()
        except Exception as exc:
            if any(v in str(exc).lower() for v in ("unauthorized", "forbidden", " 401", " 403")):
                raise
        await asyncio.sleep(2)
    raise RuntimeError("media URL did not become ready within 300 seconds")
```

**Persist the accepted checkpoint before polling.** If your process dies mid-poll the generation
still happened and was still billed — on restart you must re-poll, never resubmit.

### 7.4 Room creation from inside the page (alternative)

The Flow frontend is a Boq app. You can create a room with its own RPC from inside the page, which
avoids a REST auth path entirely:

```js
const data = window.WIZ_global_data || {};
const at = String(data.SNlM0e || "");   // xsrf token
const sid = String(data.FdrFJe || "");
const bl = String(data.cfb2h || "");
if (!at || !bl) return { ok: false, error: "page tokens missing" };

const inner = JSON.stringify(["projects/*", [null, [String(title)]], [null, 22]]);
const freq = JSON.stringify([[["jHPbke", inner, null, "generic"]]]);
const params = new URLSearchParams({
  rpcids: "jHPbke", "source-path": "/", bl,
  hl: document.documentElement.lang || "en",
  _reqid: String(Math.floor(Math.random() * 900000) + 100000), rt: "c",
});
if (sid) params.set("f.sid", sid);

const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
  method: "POST",
  credentials: "include",
  headers: {
    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    "X-Same-Domain": "1",
  },
  body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
});
```

**Measured**: 10 rooms created this way in **0.6–0.9 s** total.

⚠️ Parsing the response: the payload is JSON-inside-JSON with escaped quotes. A naive
`/\["wrb\.fr","jHPbke","(.*?)"/` stops at the first `\"`. Use:

```js
/\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s
```

⚠️ No reCAPTCHA is involved in room creation. Do not add one.

### 7.5 Opening N rooms at once — pick the right path

There are two ways to create a room, and **they behave completely differently under load**. This is
the step people forget to plan for when they scale up the number of parallel projects.

| | **A. In-page RPC** (§7.4) | **B. REST `create_project`** |
|---|---|---|
| Runs in | the Flow tab, via `executeScript` | your own process, over HTTPS |
| Auth | the page's own session (`at` / `f.sid` / `bl`) | harvested cookies → access token |
| Concurrency | **fine in parallel** — no lock needed | **throttle it** |
| Measured | **10 rooms in 0.6–0.9 s**, fired all at once | one at a time, 4–8 s randomized gap |
| Fails when | the tab is dead or on the wrong page (§5.2) | the session needs refreshing |

```js
// Path A — no throttle, no captcha, no lock. This is what makes "N projects at once" cheap.
const rooms = await Promise.all(
  stories.map((story) => extensionCommand("roomCreate", { title: story.title })));
```

**Why the REST path is throttled and the in-page path is not:** creating many projects in a burst
straight against the API looks like scripted abuse, so that path deliberately spaces requests
(`4–8 s` randomized, serialized through one queue). The in-page RPC is the same call the real
frontend makes from a page the user is signed into, so a burst there is ordinary behaviour.

**Recommendation: use path A for the fan-out**, and keep path B only as a fallback for when the
browser is unavailable. If you ever do open N rooms through the REST path, expect
`N × 4–8 s` before the first image is even submitted — with N = 10 that is a minute of dead time
before any work starts.

⚠️ Rooms are **isolated**. A `mediaId` from room A means nothing in room B. If a step has to move
to a fresh room (§9.2) you must re-upload the upstream artifact into the new room first and use the
new `mediaId` from then on.

---

## 8. Session and cookies

The Extension harvests cookies with `chrome.cookies.getAll` and hands them to the Bridge, which
uses them for REST calls.

```js
const COOKIE_DOMAINS = ["flow.google.com", "labs.google"];
const SESSION_COOKIE = /^(?:(?:__Secure-|__Host-)?(?:next-auth|authjs)\.session-token)(?:\.\d+)?$/;
const GOOGLE_SSO_COOKIES = new Set([
  "SID", "HSID", "SSID", "APISID", "SAPISID", "LSID",
  "__Secure-1PSID", "__Secure-3PSID",
  "__Secure-1PAPISID", "__Secure-3PAPISID",
  "__Secure-1PSIDTS", "__Secure-3PSIDTS",
]);
```

Send the session cookie(s) as the primary credential and the Google SSO set as the injection
fallback. Requires the `"cookies"` permission and host permissions for `https://*.google.com/*`.

**Store credentials encrypted at rest** (on Windows, DPAPI). Never log or return them from any API.

⚠️ Chrome treats `localhost` and `127.0.0.1` as **different origins**. Pick one and be consistent,
or browser-side storage silently splits in two.

⚠️ Report the *real* reason a harvest failed. A generic message here makes a page that simply had
not finished loading indistinguishable from a genuinely signed-out session.

---

## 9. Error handling and recovery

Order matters. Evaluate top to bottom:

| # | Condition | Action |
|---|---|---|
| 1 | validation failed **before** any HTTP submit | safe retry |
| 2 | accepted checkpoint + definitive `MEDIA_GENERATION_STATUS_FAILED` | clear checkpoint, **new seed** (video), resubmit |
| 3 | accepted checkpoint, anything else | **never resubmit** — reconcile by polling |
| 4 | reCAPTCHA rejection (§3.5) | refresh captcha, resubmit |
| 5 | an attempt started, outcome unknown | do not resubmit — surface it |
| 6 | 401 / session | refresh session, retry |
| 7 | 429 | back off, retry |

### 9.1 Rotate the seed on a definitive failure

A definitive failure means Flow evaluated *this exact request* and refused it. Resubmitting an
identical prompt + start image + seed reproduces the refusal every time.

```js
if (mediaType === "video") resubmitSeed = Math.floor(Math.random() * 1_000_000);
```

Keep the **image** seed stable (it is what makes a storyboard reproducible); a video's identity
comes from its start image, so its seed is free to move.

### 9.2 Room-level fallback

Retry in the same room N times, then open a **fresh room**, re-upload the upstream artifact into it
(rooms are isolated — a `mediaId` from room A is meaningless in room B) and continue from there.

```
retry in room     : 9
fresh rooms       : 10        ← cap it. Uncapped, a hopeless step runs forever.
gap between rooms : 4–8 s randomized
```

### 9.3 Audio generation filter

Video failures can carry:

```
MEDIA_GENERATION_STATUS_FAILED — failureReasons=AUDIO_GENERATION_FILTERED
```

Google's content filter rejected the **audio it generated**, not your prompt. Flow states it does
not bill for it. It is probabilistic — **measured at ~3%** (1 in 30 videos) and unrelated to prompt
content: a benign "slow push in, highlight travelling down" was rejected while "light rain begins,
ripples on the ground" passed.

The request controls what Flow does when audio fails:

```python
"audioFailurePreference": "BLOCK_SILENCED_VIDEOS"   # fail the whole clip
```

Make this **configurable**. If your merge step synthesises silence for a clip with no audio track
(§10), accepting silent clips is a valid trade.

⚠️ The enum value for "accept silent videos" is not published anywhere. Capture Flow's own request
with that setting enabled before changing it — an invalid enum fails every video request.

### 9.4 Make errors say WHY

```js
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  sendError(jobId, `Session could not be harvested: ${detail}`);
}
```

A bare `catch {}` that reports one generic sentence will hide a real bug for days. It hid a
`ReferenceError: reviveFlowTabIfNeeded is not defined` across two shipped builds here.

---

## 10. The storyboard pipeline

Per scene: **image → video**, where the image is the video's first frame.

```
character/reference image ──► storyboard image (scene N) ──► scene video N
                                        │
                                        └─ mediaId feeds startImageMediaId
```

Merging clips with ffmpeg — normalise everything and synthesise silence for clips with no audio
track:

```js
`[${i}:v:0]trim=start=0:duration=${d},setpts=PTS-STARTPTS,` +
`scale=720:1280:force_original_aspect_ratio=decrease,` +
`pad=720:1280:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p[v${i}]`,

streamInfo[i].hasAudio
  ? `[${i}:a:0]atrim=start=0:duration=${d},asetpts=PTS-STARTPTS,` +
    `aresample=async=1:first_pts=0,` +
    `aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${i}]`
  : `anullsrc=channel_layout=stereo:sample_rate=44100,` +
    `atrim=duration=${d},asetpts=PTS-STARTPTS[a${i}]`,
```

Verify the output really is H.264/AAC and really has the expected duration before declaring
success — a truncated or audio-less merge otherwise passes silently.

---

## 11. Security requirements

- **Origin allowlist** on every Bridge route; reject unknown origins with 403.
- **Action allowlist** for extension commands; never dispatch an arbitrary action name.
- **Constrain identifiers** that reach a filesystem path or an object key:
  `/^[A-Za-z0-9_.:-]{1,128}$/`.
- **Media route**: serve only files under your media directory, block traversal, and support HTTP
  `Range` (206) — without it `<video>` will not seek or paint a frame.
- **Never** log tokens, cookies or access tokens; redact them in error paths too.
- Extension host permissions: only the domains you actually need.

---

## 12. Persist state OUTSIDE the browser

Anything the user configures must live in app data, not `localStorage`.

`localStorage` is keyed by **origin**: a different port, `localhost` vs `127.0.0.1`, or a repackaged
build gives you an empty store — and if entries are keyed by device/account id, the same things
reappear as brand-new unconfigured ones every time.

Keep reads synchronous for the UI by hydrating an in-memory cache once per page load, writing
through to the server in the background, and migrating any legacy browser copy on first run. The
server file wins on conflict, so a stale browser copy can never overwrite newer config.

---

## 13. Build order

1. **Bridge skeleton** — health endpoint with `extensionVersion` + `extensionVersionMinimum`, WS
   server, origin allowlist
2. **Extension skeleton** — port discovery with the range check, `ext.hello`, heartbeat, popup
   showing connection state
3. **Cookie harvest** → prove you can read the session
4. **Room creation** → prove auth end-to-end (fast, no captcha, a good first milestone)
5. **reCAPTCHA minting** — §3. Expect this to take the longest. Verify a token is produced on a
   **project page** before writing any generation code
6. **Single image generation** → verify the returned image actually matches a distinctive prompt
7. **Single video generation** from that image
8. **N rooms at once** — fan out room creation through the in-page RPC (§7.5) and confirm N rooms
   come back in about a second. Cheap, captcha-free, and it proves the fan-out before generation is
   involved
9. **N projects in parallel** (§6.4) — each project its own room, sequential inside, parallel
   across. Now enforce §6: no lock on minting, no per-job navigation. Make N a config value
10. **Recovery** — the §9 table, in that order
11. **Merge + verification**

### Verification bar

Do not trust "it returned 200". At each milestone:

- **Image**: generate with a distinctive prompt (*"a single red apple on a white plate, plain grey
  background, no text"*) and **look at the file**. That is the only real proof the prompt was
  transmitted and used.
- **Parallel**: run 10 concurrent jobs; record successes and min/median/max per artifact. A
  suspiciously *uniform* duration across all jobs is the signature of a serialized bottleneck, not
  of a slow provider.
- **Split your timings** into submit vs. download. It tells you instantly which half is at fault.
- **Log per-step events** with timestamps (`started` / `accepted` / `completed`) so you can do that
  split later without re-instrumenting.

---

## 14. Trap checklist

| Trap | Symptom | § |
|---|---|---|
| Minting on the Flow home page | `grecaptcha.enterprise not ready`, forever | 3.2 |
| Reloading the tab to retry a mint | retry is worse than the first attempt | 3.4 |
| 403-recaptcha caught by a "resubmit blocked" guard first | recovery code unreachable | 3.5 |
| Serializing `mintCaptcha` | ~10× slowdown, uniform durations | 6.1 |
| Navigating the shared tab per job | fleet progress ~1 step/min | 6.2 |
| Chrome discarding the Flow tab | run stalls until a human clicks the tab | 5.2 |
| Exact version equality on both sides | "Extension Offline" after every bump | 4.2 |
| Same version on two different builds | verified fixes appear not to work | 4.2 |
| One shared recovery failing all waiters | every parallel job dies at the same second | 6.3 |
| Resubmitting an identical failed request | burns every retry and every fallback room | 9.1 |
| `catch {}` with a generic message | a real bug hides for days | 9.4 |
| `localStorage` for user config | settings vanish on a port/version change | 12 |
| Missing HTTP Range support | `<video>` will not seek or show a frame | 11 |
| Fanning out rooms through the throttled REST path | `N × 4–8 s` of dead time before any work starts | 7.5 |
| Reusing a `mediaId` across rooms | the reference silently does not exist | 7.5 |

---

## 15. Reference values

```
protocol version        4
bridge port             22222 (scan 22222–22322)
recaptcha site key      6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV
recaptcha actions       IMAGE_GENERATION | VIDEO_GENERATION
flow app                https://flow.google.com/
flow project page       https://flow.google.com/project/<projectId>
flow marketing page     https://flow.google.com/about   (signed-out redirect; never mint here)
room-create rpc         jHPbke via /_/AiSandboxAngularFrontend/data/batchexecute
video endpoint          <SANDBOX_BASE>/video:batchAsyncGenerateVideoReferenceImages

tab warm-up             15 s
tab reload wait         45 s
grecaptcha wait         20 s
recaptcha execute       15 s
poll interval           2 s
poll deadline           300 s
mint command timeout    150 s
ensureFlowTab timeout   90 s
heartbeat               15 s interval / 10 s timeout
retries per step        9 in-room, then 10 fresh rooms
room creation gap       4–8 s randomized (REST path only; the in-page RPC needs none)
parallel projects       configurable; measured at 10, nothing in the design caps it
```

### Measured baselines to compare against

```
single image                   35–46 s
single 8 s video               45–75 s
10 parallel images             54.7 s total (avg 39.8 s each)
10 parallel image+video        149 s total
10 projects x (4 img + 3 vid)  338.7 s total for 64 artifacts (~5.3 s each)
10 rooms created               0.6–0.9 s (in-page RPC, all fired at once)
result download after accept   1–2 s
audio-filter rejection rate    ~3% of videos
```
