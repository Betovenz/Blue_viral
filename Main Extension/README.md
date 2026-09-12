# Blue Viral Main Extension

A standalone Chrome Manifest V3 extension that connects Blue Viral's local runner to Google Flow. It supports connection discovery, liveness checks, privacy-preserving session correlation, provider-tab opening, fresh reCAPTCHA minting, and correlated job/status messages. It does not generate media through the Flow UI.

## Load unpacked

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the `Blue Viral Beta/Main Extension` directory (the directory containing `manifest.json`).
5. Pin **Blue Viral Main Extension** if you want its connection and provider status visible from the toolbar.

Reload the extension from `chrome://extensions` after changing its source.

## Local discovery contract

The extension follows the reference project's discovery shape without copying its sensitive browser-session features:

- Scan `127.0.0.1` ports `22222` through `22322`.
- Request `GET /api/health` with credentials omitted.
- Accept only a JSON response that identifies Blue Viral and protocol version 3:

```json
{
  "service": "blue-viral",
  "protocolVersion": 2,
  "status": "ok"
}
```

- Connect to `ws://127.0.0.1:<discovered-port>/ws/extension`.
- Remember only the discovered port and non-sensitive UI status in `chrome.storage.local`.

The service should validate the WebSocket `Origin` header against the installed extension origin. The extension also validates protocol version, message type, job ID, action, provider, JSON shape, and message size before acting.

## Envelope protocol

Every message is a JSON envelope:

```json
{
  "v": 2,
  "type": "ext.command",
  "jobId": "job-2026-0001",
  "data": {
    "action": "status"
  }
}
```

`jobId` may be `null`, or a 1–128 character identifier containing letters, digits, `.`, `_`, `:`, or `-`. Messages larger than 64 KiB are discarded.

### Extension to pipeline

- `ext.hello`: sent after every socket open/reconnect with stable `installId`, profile label, version, protocol, and the exact Main capabilities.
- `ext.ping` / `ext.pong`: correlated liveness frames only; they are protocol messages and are not advertised capabilities.

## Required installed build

The source build is Extension **0.17.9**, protocol **4**. The Bridge accepts any build from
**0.15.3** up to the source version, so a Chrome that is a few builds behind still connects; a
version below the floor, or above the source version, is refused.

Every accepted build must advertise these baseline capabilities:

`ping,status,ensureFlowTab,harvestLabs,mintCaptcha,refreshCaptcha,connectProvider,generateGrok,scanTikTokProfile,publishTikTok`

Newer capabilities (`flowRoomCreate`, `flowWebTokens`) are optional: a supported older build that
predates them still connects, and `/api/extension/status` lists them under
`missingOptionalCapabilities` so it is clear which features that build cannot run.

After updating source, open `chrome://extensions`, enable Developer mode, and click **Reload** on **Blue Viral Main Extension**. Confirm `/api/extension/status` reports compatibility `ok: true` and no missing/unexpected/duplicate capabilities before pressing Run. Main supports both Google Flow and TikTok; the optional `Support Extension` package supports TikTok only in another Chrome/profile.

The MV3 worker uses a 0.5-minute alarm plus bidirectional correlated heartbeat frames. The Bridge pings every 15 seconds with a 10-second pong deadline, but never drops a socket that has a command in flight, and otherwise needs three consecutive missed pongs (~45 seconds) before terminating it; it then waits up to 45 seconds for the same `installId` to reconnect before a media/captcha stage fails. Close diagnostics contain only timestamps, numeric close code, reason category, and reconnect count.
- `ext.status`: non-terminal status correlated by `jobId`.
- `ext.result`: terminal successful result correlated by `jobId`.
- `ext.error`: terminal validation or command error correlated by `jobId` where possible.

### Pipeline to extension

- `ext.ping`: liveness request; replies with `ext.result`.
- `ext.command` with one of these allowlisted actions:
  - `ping`
  - `status`
  - `ensureFlowTab`, with `data.provider: "google_flow"`
  - `mintCaptcha` and `refreshCaptcha`
  - `harvestLabs` for the authenticated Flow profile

Example Flow-tab command:

```json
{
  "v": 4,
  "type": "ext.command",
  "jobId": "job-2026-0002",
  "data": {
    "action": "ensureFlowTab",
    "provider": "google_flow"
  }
}
```

The advertised capability set is exactly `ping,status,ensureFlowTab,harvestLabs,mintCaptcha,refreshCaptcha,connectProvider,generateGrok,scanTikTokProfile,publishTikTok`. Missing, unexpected, duplicate, or malformed capabilities fail preflight before a queue claim. Google Flow jobs are dispatched only to `extensionRole: main`. TikTok account scanning and publishing can be dispatched to Main or TikTok Sub according to the locked account `installId`, with Main preferred when both expose the same TikTok account.

Provider status has this shape:

```json
{
  "tabOpen": true,
  "loginState": "signed_in"
}
```

`loginState` is limited to `signed_in`, `signed_out`, or `unknown`. TikTok login state is inferred from the presence of session cookies without returning their values. Account scans may read the public handle, nickname, and avatar already rendered in TikTok; credential fields, cookie values, access tokens, and request headers are never returned to the app.

## Permission and security boundaries

The manifest uses `alarms`, `cookies`, `scripting`, `storage`, `tabs`, and `webRequest`, plus narrow host access for localhost, Google Flow, Grok, and TikTok. `webRequest` is limited to observing Grok's own signed generation header in the logged-in tab; secrets are never logged or sent to the frontend. It has no `downloads`, `nativeMessaging`, or broad all-sites permission.

This extension contains no token/header sniffer, `x-statsig-id` interception, cookie harvesting, generation-response interception, credential logging, or native host launcher.

For direct Character Generate, the Bridge may call only `ensureFlowTab`,
`mintCaptcha`, and `refreshCaptcha`. The extension reuses the most
recent labs.google Flow tab or opens one background tab, executes
`grecaptcha.enterprise.execute` in that page's MAIN world, and returns only the
fresh token to the localhost Bridge. After a Flow "unusual activity" response,
`refreshCaptcha` performs the same `/fx` → `/fx/tools/flow` context refresh
used by the reference implementation. It never fills the prompt, attaches a
reference, clicks Generate, or reads the generated image response.

The localhost service is a trust boundary. Keep the health identity check and server-side WebSocket origin validation in place; do not weaken discovery to accept any HTTP service that happens to occupy a scanned port.
