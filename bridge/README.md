# Blue Viral Local Bridge

The launcher `start-blue-viral.bat` starts both the web app and Local Bridge. If the default port is occupied, the Bridge and web clients discover the first compatible Blue Viral service on ports 22222–22322.

The Bridge keeps the shared loopback health/discovery endpoint, WebSocket Extension transport, provider status/commands, local media serving, and the approved direct Flow API Dashboard runner.

## Shared endpoints

- `GET /api/health`
- `GET /api/extension/status`
- `POST /api/extension/command`
- `POST /api/flow/generate` (`mediaType: image | video`)
- `POST /api/runner/start`
- `POST /api/runner/stop`
- `GET /media/<filename>`

Dashboard Run preflights the exact video contract and Direct API session before it claims one queue item through the app API. For every scene the runner builds separate still-image and fixed-duration video prompts, uses the bound Labs session, mints a fresh media-specific captcha, and invokes the external `LabsGenerateClient` bridge. Image URL/mediaId/projectId are persisted before video starts. Video URL/mediaId/workflowId/model/duration are then persisted. Multiple complete clips are merged in scene order with the external media-core ffmpeg library, normalized to H.264/AAC, supplied silence when an input has no audio, and duration-validated before completion; a missing clip fails the job and no final result is created.

The main generation Queue supports Google Flow and Grok. Google Flow keeps the shared Character → Storyboard → Reference-to-Video contract; Grok uses the imported Imagine Image → Video 10-second flow in the selected Extension profile, then stores and merges local scene clips through the same result pipeline.

## Extension browser-profile wake and tab lifecycle

When a user starts an operation that needs the Main Extension and the selected
Extension profile is offline, does not answer, or reports that no browser
window is available, the Bridge resolves the saved Extension install ID to its
Chrome/Edge user-data directory and profile directory. It starts that exact
browser profile at the allowlisted provider URL, waits for the same install ID
to reconnect, and retries the command once. Passive Sidebar polling does not
launch a browser.

Tabs opened only to obtain temporary state are closed after the command
succeeds. This includes TikTok profile scans and successful TikTok post/schedule
operations when the Extension created the upload tab. Existing user tabs are
never closed. Flow, Grok, and TikTok prepare/login tabs remain open because they
need an ongoing session or user interaction. Browser/profile filesystem paths
remain private Bridge state and are not included in public status payloads.

## Sidebar Flow account status contract

`GET /api/flow/account-status` is a localhost-only, web-origin-checked endpoint for the shared Sidebar. Its success envelope is:

```json
{
  "ok": true,
  "data": {
    "provider": "google_flow",
    "connected": true,
    "authenticated": true,
    "sessionState": "authenticated",
    "accountIdentifier": "user@example.com",
    "remainingCredits": 900,
    "checkedAt": "2026-08-04T12:00:00.000Z"
  }
}
```

`sessionState` is one of `authenticated`, `needs_login`, `offline`, or `unavailable`. `accountIdentifier` and `remainingCredits` are `null` when unavailable. The endpoint never returns an access token, cookie, session, captcha, signed URL, Extension install ID, or raw profile/account object. Credit lookup uses the selected bound Google Flow account and the external Flow runtime's constants; it is cached for 60 seconds and concurrent checks are coalesced per bound profile. Main Queue, direct Flow and Character generation completion invalidate the cache so the next Sidebar refresh performs a fresh lookup. Frontend polling at 15–30 seconds is appropriate; `checkedAt` identifies when the credit provider was actually checked.

`abra_r2v_10s` is the new-project 10-second default. The runner requires the persisted Storyboard `mediaId`; the adapter maps it to `referenceImages[].mediaId` with `IMAGE_USAGE_TYPE_ASSET` and calls `video:batchAsyncGenerateVideoReferenceImages`. It never uses a T2V/Start Image endpoint or prompt-only fallback for Abra. Legacy `veo_3_1_r2v_lite` remains selectable at 8 seconds.

## Character voice logs

Each library Character has a standalone versioned JavaScript data log at `%LOCALAPPDATA%\Blue Viral\characters\<Character-ID>.js` (or `BLUE_VIRAL_CHARACTER_LOG_DIR`). Saving a Character atomically overwrites only that Character's file. At execution time the Project runner reads this file first and uses its resolved voice gender/type in every scene Video Prompt; the database value is the compatibility fallback when a log is unavailable.

The Extension only opens/wakes the allowlisted Flow tab, returns the active Chrome-profile session, and mints captcha tokens. It never types a prompt, uploads media, clicks Flow controls, or scrapes generation results.
## Character Generate (Google Flow)

`POST /api/character/generate` is a synchronous, Characters-page-only operation.
It does not create or mutate a Dashboard project, queue item, storyboard, or video.

Request:

```json
{
  "provider": "google-flow",
  "prompt": "one adult Thai firefighter, waist-up portrait...",
  "aspectRatio": "3:4",
  "referenceImageDataUrl": null
}
```

The optional reference must be a base64 data URL for PNG, JPEG, or WEBP and must
not exceed 10 MB. The Bridge forces model `NARWHAL` and
`IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR`.

Success:

```json
{
  "ok": true,
  "data": {
    "jobId": "character-...",
    "status": "completed",
    "provider": "google-flow",
    "aspectRatio": "3:4",
    "outputUrl": "http://127.0.0.1:22222/media/character-....png",
    "mediaId": "...",
    "width": 896,
    "height": 1200
  }
}
```

When no usable Flow credential connection is configured, the only public
contract is HTTP 503:

```json
{
  "ok": false,
  "error": {
    "code": "FLOW_ACCOUNT_UNAVAILABLE",
    "message": "Flow ยังไม่ได้เชื่อมต่อ",
    "stage": "flow.connection",
    "retryable": false
  }
}
```

Account-store and credential-selection details remain internal and are never
included in user-facing messages or public logs.

The account source defaults to:

`%LOCALAPPDATA%\Blue Viral\flow-accounts.json`

and can be overridden with `BLUE_VIRAL_FLOW_ACCOUNTS_FILE`. The file is local
runtime state and must never be committed:

```json
{
  "accounts": [
    {
      "id": "flow-account-1",
      "enabled": true,
      "accessToken": "runtime-only",
      "cookie": "runtime-only",
      "mainProjectId": "optional-dashboard-project",
      "characterProjectId": "created-and-persisted-separately"
    }
  ]
}
```

The Bridge creates `characterProjectId` once per account when absent and never
uses or overwrites `mainProjectId`. Access tokens, cookies, reCAPTCHA tokens,
base64 images, full prompts, and signed URL queries are excluded from public
errors and logs.

For this operation the Extension action allowlist is exactly:

- `ensureFlowTab`
- `mintCaptcha`
- `refreshCaptcha`

The Extension does not enter prompts, attach references, click Generate, read
generation responses, or access the account credential file.

The Extension manifest contains a stable public key, so its expected ID is:

`abebkgfmahkkinfhbdajoonheejabmon`

The WebSocket upgrade rejects missing origins and every other extension ID. For
an intentional legacy/development build, set a comma-separated exact allowlist
in `BLUE_VIRAL_EXTENSION_IDS` before starting the Bridge. Never use a wildcard.

Because Main Extension version 0.17.9 (builds from 0.15.3 up are accepted) and Support Extension version 0.1.0 use protocol v4, role-specific capability negotiation, stable keys, and the `scripting` permission,
remove an older unpacked Blue Viral extension once, then use **Load unpacked**
on the `extension` folder again and approve the permission. Subsequent updates
can use **Reload** normally.

Main version 0.17.9 and TikTok Sub version 0.1.0 use correlated `ext.ping`/`ext.pong` liveness frames without
advertising heartbeat frames as job capabilities. The Extension alarm runs every 0.5 minute and the
Bridge probes every 15 seconds with a 10-second pong deadline, never terminating a socket that has a command in flight and otherwise requiring three consecutive misses. A main runner is
pinned to one `installId`; before a captcha/media stage it waits at most 45
seconds for that same profile to reconnect. Safe status diagnostics contain
only timestamps, reconnect count, numeric close code, and close category.

Generated image downloads are limited to HTTPS on the exact
`flow-content.google` host. Redirects are handled manually and revalidated at
every hop. The Bridge rejects credentials in URLs, non-default ports, responses
larger than 20 MB, non-image content types, and content whose PNG/JPEG/WEBP
signature does not match its declared type.
