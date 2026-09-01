# AutoGT Pro → Blue Viral Direct Flow Mapping

Reference root (read-only): `C:\Users\Blue\Documents\AutoGT Pro`

Target root: `C:\Users\Blue\Documents\Blue Viral Beta`

This mapping records the owner-approved architecture. It deliberately excludes Flow UI generation automation: no New Project click, prompt typing, media attachment click, Generate click, or result scraping.

## File mapping

| AutoGT Pro source | Blue Viral target | Contract carried forward |
| --- | --- | --- |
| `Main Extension/src/background.js` | `Main Extension/src/background.js` | Stable `installId`, profile label, reconnecting hello/status, Labs/Google session harvest, Flow tab ensure/open, fresh image/video reCAPTCHA mint/refresh |
| `Main Extension/src/lib/protocol.js` | `Main Extension/src/lib/protocol.js` | Exact versioned command envelope and capability list |
| `server.js` extension socket registry | `bridge/extension-registry.mjs`, `bridge/server.mjs` | Socket selected by exact `installId`; installed version/protocol/capabilities must match before a queue item is claimed |
| `runtime/extension-profiles.json` | `%LOCALAPPDATA%\Blue Viral\extension-profiles.json` | Safe profile metadata only; no token, cookie, session, captcha, prompt, or signed URL |
| account/session handling in `server.js` | `bridge/character-flow.mjs` | Per-profile Labs + Google cookie capture is DPAPI-protected at rest; access token exists only at runtime; reconnect is bound to the same `installId` |
| `lib/media-core/flow_backend_bridge.py` | `bridge/flow-engine.mjs` adapter call | Direct API order: access token → create project → optional upload → image generation → video generation/poll; media identifiers are returned to the runner |
| `lib/media-core/media-core.js/.wasm` | `bridge/flow-engine.mjs` merge adapter | Merge only when every scene clip exists; no synthetic/fake completion |
| AutoGT job execution order | `bridge/project-runner.mjs`, `lib/data/queue.ts`, `lib/data/execution.ts` | One claimed item; runtime character bootstrap; split still/video prompts; 9:16 storyboard; fixed model duration; persisted Flow UUID/media/workflow/output; truthful terminal states |

## Protocol v3

Extension source/build version: `0.9.2`

Required capabilities:

- `ping`
- `status`
- `ensureFlowTab`
- `harvestLabs`
- `mintCaptcha`
- `refreshCaptcha`

Bridge commands use `{ v: 3, type: "ext.command", jobId, data: { action, ... } }`. The Extension hello includes the same protocol version, source/build version, role, stable install/profile identity, and capability list. The registry requires exact set equality and rejects missing, unexpected, duplicate, malformed, or legacy-alias capabilities. Every incompatible build fails `/api/runner/preflight` before `/api/queue/run` claims an item; `/api/extension/status` exposes only safe mismatch diagnostics.

`ext.ping` and `ext.pong` are correlated protocol liveness frames, not capabilities. The MV3 alarm runs every 0.5 minute; the Bridge sends a heartbeat every 15 seconds and requires a pong within 10 seconds. Reconnect re-sends the exact hello identity/capability contract. Main queue execution pins the selected `installId` and waits up to 45 seconds for that same profile before a captcha/media stage, while Stop/Cancel aborts the wait.

## Account/session lifecycle

1. Extension ensures or opens Labs Flow in its own Chrome profile.
2. `harvestLabs` returns only the allowlisted Labs session cookie rows and allowlisted Google SSO cookie rows to localhost.
3. Backend derives the Labs access token, then immediately protects captured session JSON with Windows DPAPI before persistence.
4. Stored accounts are keyed/bound by stable Extension `installId`; the runner selects the exact connected profile only.
5. A 401/expired session reconnects and re-harvests the same profile. A captcha rejection refreshes the page context and mints a fresh token once.
6. Secrets never enter profile metadata, API status payloads, console logs, Result metadata, or public errors.

## Main queue execution contract

1. Dashboard calls `/api/runner/preflight`.
2. Only after compatible Extension/account/session is ready does `/api/queue/run` atomically claim one queued item.
3. `/api/runner/start` prepares that item's runtime plan.
4. If the project has no Character, the runner creates a 9:16 Character image in the new Flow project, persists its media/output, then rebuilds Story/scenes.
5. Each scene generates a 9:16 storyboard image from its image-only prompt, then a fixed-duration video from a separate motion/audio prompt and fresh video captcha.
   The selected or runtime-created Character file is uploaded once into the execution's Flow project. Its returned `characterMediaId` is checkpointed with the source URL and Flow UUID, then reused as `referenceImageIds` for every storyboard scene. Video receives only that scene's storyboard `mediaId` as `startImageMediaId`.
6. Result identifiers and downloaded local URLs are persisted per scene. Retry resumes from persisted identifiers/output instead of charging completed stages again.
7. Multiple complete clips are merged in scene order through media-core/ffmpeg, normalized to H.264/AAC with faststart. A clip without audio receives synthesized silence. Every clip and the merged duration are validated before completion; any missing or invalid clip fails the queue and no fake final output is created.
8. Queue, Project, Scene, and Result move to consistent terminal status on completion, failure, or stop.

## Installed Extension steps

1. Open `chrome://extensions` in the Chrome profile signed in to the intended Google Flow account.
2. Enable Developer mode.
3. Remove or disable the legacy Blue Viral build if it uses protocol v2.
4. Choose **Load unpacked** and select `C:\Users\Blue\Documents\Blue Viral Beta\extension` (or click **Reload** if that exact folder is already installed).
5. Confirm the card shows version `0.9.2`.
6. Keep a signed-in `https://labs.google/fx/tools/flow` tab open.
7. Start the Blue Viral Bridge and confirm `/api/extension/status` reports `compatibility.ok=true`, protocol `3`, expected version `0.9.2`, and exactly the six required capabilities before pressing Dashboard Run.

## Runtime dependency limitation

The current Blue Viral adapter invokes the approved read-only AutoGT Pro `flow_backend_bridge.py` and media-core assets at runtime. This preserves the proven direct Flow implementation for the current local acceptance environment, but a standalone installer must package an approved Blue Viral-owned adapter/media-core distribution before release outside this machine.

## Video model contract and current live gate

- The current generation runner, queue claim, preflight and release gate are Google Flow only. Grok project data may remain for future product work, but Grok rows are never selected, claimed, retried or used to validate this release.
- New Google Flow projects persist `abra_t2v_10s` with 10 seconds per scene. Existing Project/Draft/Queue snapshots without model fields migrate in memory as legacy `veo_3_1_i2v_lite` with 8 seconds per scene.
- The only accepted pairs are `abra_t2v_10s` + 10 and `veo_3_1_i2v_lite` + 8. Unknown models and client duration mismatches fail before queue claim. Model and duration are part of checkpoint identity and Result metadata.
- AutoGT Pro's captured model catalog (`API/API Check-Project.txt`) identifies `abra_t2v_10s` as text-to-video: it has `videoLengthSeconds: 10` but no `VIDEO_REQUIREMENT_START_IMAGE`. The distinct `abra_i2v_10s` entry requires `VIDEO_REQUIREMENT_START_IMAGE`, but that model is not in the owner-approved allowlist.
- Because Blue Viral requires every video to consume its scene Storyboard `mediaId`, `abra_t2v_10s` is deliberately non-runnable and `/api/runner/preflight` returns `VIDEO_MODEL_STORYBOARD_INCOMPATIBLE` with action `select_veo_i2v` while leaving the Queue unclaimed. The runner never drops `startImageMediaId` or silently falls back to text-only generation.
- `veo_3_1_i2v_lite` remains the verified selectable Storyboard-to-Video path at 8 seconds.
