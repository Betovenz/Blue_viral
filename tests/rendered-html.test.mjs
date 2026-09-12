import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("defines the Blue Viral Dashboard shell", async () => {
  const [dashboard, layout] = await Promise.all([
    readFile(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(layout, /title:\s*"Blue Viral — Unit 1"/);
  assert.match(dashboard, /Dashboard/);
  assert.match(dashboard, /bv2-queue-panel/);
  assert.match(dashboard, /DraftsModal/);
  assert.match(dashboard, /Auto Play/);
  assert.match(dashboard, /ผลลัพธ์ล่าสุด/);
});

test("Dashboard Run is wired to direct Flow and Extension-backed Grok runners", async () => {
  const [dashboard, css, layout, queueRoute, bridge, characterFlow, protocol] = await Promise.all([
    readFile(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard-v2.css", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/queue/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../bridge/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../bridge/character-flow.mjs", import.meta.url), "utf8"),
    readFile(new URL("../Main Extension/src/lib/protocol.js", import.meta.url), "utf8"),
  ]);
  assert.match(layout, /dashboard-v2\.css/);
  assert.match(layout, /@fontsource\/noto-sans-thai/);
  assert.match(dashboard, /\/api\/autoplay/);
  assert.match(dashboard, /\/api\/queue\/run/);
  assert.match(dashboard, /\/api\/runner\/start/);
  assert.match(dashboard, /Retry All/);
  assert.match(dashboard, /\/api\/queue\/retry/);
  assert.match(dashboard, /\/api\/runner\/stop/);
  assert.match(dashboard, /retryableQueue\.length > 0/);
  assert.match(dashboard, /processingItems\.length > 0 &&/);
  assert.match(dashboard, /draggable/);
  assert.match(dashboard, /method:\s*"PATCH"/);
  assert.match(dashboard, /method:\s*"DELETE"/);
  assert.match(css, /\.bv2-status-overview/);
  assert.match(css, /\.bv2-stats-grid/);
  assert.match(css, /\.bv2-popover/);
  assert.match(queueRoute, /export async function PATCH/);
  assert.match(queueRoute, /export async function DELETE/);
  assert.match(bridge, /\/api\/runner\/(?:start|stop)/);
  assert.match(bridge, /generateFlowMedia/);
  assert.match(bridge, /grokSessionCredentials/);
  assert.match(protocol, /GENERATE_GROK/);
  assert.doesNotMatch(bridge, /runDirectFlowProject/);
  assert.doesNotMatch(protocol, /FLOW_ENSURE_PROJECT|FLOW_GENERATE_IMAGE|FLOW_GENERATE_VIDEO/);
  assert.match(bridge, /\/api\/character\/generate/);
  assert.doesNotMatch(bridge, /\/api\/character\/(?:run|jobs|logs)/);
  assert.match(characterFlow, /flowMedia:batchGenerateImages/);
  assert.match(characterFlow, /"mintCaptcha"/);
  assert.match(protocol, /MINT_CAPTCHA/);
});

test("keeps the Characters editor and direct Generate result wired into Create Project", async () => {
  const [charactersPage, charactersCss, generationClient, charactersApi, characterApi, characterData, createProject] = await Promise.all([
    readFile(new URL("../app/characters/characters-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/characters-v2.css", import.meta.url), "utf8"),
    readFile(new URL("../lib/client/character-generation.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/characters/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/characters/[id]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/data/characters.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/create-project/create-project-client.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(charactersPage, /\/api\/characters/);
  assert.match(charactersPage, />Delete</);
  assert.match(charactersPage, /สร้างตัวละครด้วย AI/);
  assert.match(charactersPage, /Generate Character/);
  assert.match(charactersPage, /สุ่มลักษณะตัวละคร/);
  assert.match(charactersPage, /type="button"[\s\S]*className="randomize-character-prompt"/);
  assert.match(charactersPage, /update\("prompt", randomCharacterAppearancePrompt/);
  // The helper copy was rewritten when the Prompt became live-bound to name/career/gender.
  // What it still has to say is the part operators act on: the random button REPLACES the
  // current Prompt, and nothing here creates an image or a Job.
  assert.match(charactersPage, /Prompt จะเปลี่ยนตามชื่อ อาชีพ และเพศแบบ Real-time/);
  assert.match(charactersPage, /ปุ่มสุ่มจะแทนที่ Prompt ปัจจุบัน · ไม่สร้างภาพหรือ Job/);
  assert.match(charactersPage, /id="character-prompt-helper" className="character-prompt-helper"/);
  assert.match(charactersPage, /aria-describedby="character-prompt-helper"/);
  assert.match(charactersCss, /character-appearance-prompt/);
  assert.match(charactersCss, /\.character-prompt-helper\{[^}]*overflow-wrap:anywhere/);
  assert.match(charactersPage, /แนบรูป Ref/);
  assert.match(charactersPage, /role="switch"/);
  assert.match(charactersPage, /aria-checked=\{form\.provider === "google-flow"\}/);
  assert.match(charactersPage, /aria-checked=\{form\.provider === "grok"\}/);
  assert.match(charactersPage, /className="generate-character-button"/);
  assert.match(charactersPage, /onClick=\{\(\) => void generateCharacter\(\)\}/);
  assert.match(charactersPage, /disabled=\{generationState === "generating" \|\| generateInvalid\}/);
  assert.match(charactersPage, /ลอง Generate ใหม่/);
  assert.match(charactersPage, /referenceAssetUrl: result\.outputUrl/);
  assert.match(charactersPage, /mediaId: result\.mediaId/);
  assert.match(charactersPage, /ไม่ส่งเข้า Dashboard/);
  assert.match(charactersCss, /\.generate-character-status/);
  assert.match(charactersCss, /aspect-ratio:3\/4/);
  assert.match(generationClient, /CHARACTER_GENERATION_ENDPOINT = "\/api\/character\/generate"/);
  assert.match(generationClient, /aspectRatio:\s*"3:4"/);
  assert.match(generationClient, /referenceImageDataUrl: request\.referenceImageDataUrl/);
  assert.match(generationClient, /\? \{ referenceImageDataUrl:/);
  assert.match(generationClient, /payload\?\.error\?\.retryable/);
  assert.match(generationClient, /outputUrl/);
  assert.doesNotMatch(charactersPage, /\/api\/character\//);
  assert.doesNotMatch(charactersPage, /\/api\/queue|\/api\/autoplay|Dashboard Queue|Queue Story/);
  assert.doesNotMatch(charactersPage, /!form\.generateWithAi && !form\.referenceAssetUrl/);
  assert.doesNotMatch(characterData, /REFERENCE_IMAGE_REQUIRED/);
  assert.match(charactersPage, /ใช้ในโปรเจกต์/);
  assert.match(charactersApi, /export async function POST/);
  assert.match(charactersApi, /mediaId/);
  assert.match(characterApi, /export async function PATCH/);
  assert.match(characterApi, /export async function DELETE/);
  assert.match(characterApi, /mediaId/);
  assert.match(characterData, /mediaId/);
  assert.match(createProject, /characterId/);
  assert.doesNotMatch(charactersPage, /Full character clearly visible/);
  assert.doesNotMatch(charactersPage, /fifeUrl/);
});

test("shows one live Extension status source at the bottom of every Sidebar", async () => {
  const [ui, statusView, statusStore, dashboard, css, sidebarCss] = await Promise.all([
    readFile(new URL("../app/ui.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/extension-sidebar-status.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/client/extension-status.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../app/sidebar-flow-status.css", import.meta.url), "utf8"),
  ]);
  assert.match(ui, /<ExtensionSidebarStatus \/>/);
  assert.match(ui, /<img className=\{`grok-logo/);
  assert.match(ui, /src="\/assets\/grok-logo\.png"/);
  assert.doesNotMatch(ui, /import Image from "next\/image"/);
  assert.match(statusView, /Extension Connected/);
  assert.match(statusView, /Extension Offline/);
  assert.match(statusView, /Checking Extension/);
  assert.match(statusView, /aria-live="polite"/);
  assert.match(statusStore, /state: "loading"/);
  assert.match(statusStore, /connected: false/);
  assert.match(statusStore, /\/api\/extension\/status/);
  assert.match(statusStore, /listeners\.size === 1/);
  assert.match(statusStore, /clearInterval\(timer\)/);
  assert.match(dashboard, /useExtensionBridgeStatus\(\)/);
  assert.doesNotMatch(dashboard, /bridgeApi<\{ connected: boolean; runners\?: Runner\[\] \}>\("\/api\/extension\/status"\)/);
  assert.match(sidebarCss, /\.sidebar-status-stack\{[^}]*margin-top:auto/);
  assert.match(css, /@media\(max-height:780px\)/);
  assert.match(css, /\.sidebar-extension-copy strong,.sidebar-extension-copy small\{[^}]*text-overflow:ellipsis/);
});

test("keeps missing Flow connection copy exact and hides account-store wording", async () => {
  const [charactersPage, generationClient] = await Promise.all([
    readFile(new URL("../app/characters/characters-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/client/character-generation.ts", import.meta.url), "utf8"),
  ]);
  assert.match(
    generationClient,
    /FLOW_ACCOUNT_UNAVAILABLE:\s*"Flow ยังไม่ได้เชื่อมต่อ"/,
  );
  assert.match(
    charactersPage,
    /reason\.code === "FLOW_ACCOUNT_UNAVAILABLE"[\s\S]*\?\s*"Flow ยังไม่ได้เชื่อมต่อ"/,
  );
  assert.doesNotMatch(
    `${charactersPage}\n${generationClient}`,
    /บัญชี Character Flow|Character Flow account|เลือกบัญชี Character Flow|account[-_ ]store/i,
  );
});

test("shows an exact retryable Google Flow login error without internal details", async () => {
  const [charactersPage, generationClient] = await Promise.all([
    readFile(new URL("../app/characters/characters-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/client/character-generation.ts", import.meta.url), "utf8"),
  ]);
  assert.match(
    generationClient,
    /FLOW_LOGIN_REQUIRED:\s*"กรุณาเข้าสู่ระบบ Google Flow"/,
  );
  assert.match(
    charactersPage,
    /reason\.code === "FLOW_LOGIN_REQUIRED" \|\| reason\.retryable/,
  );
  assert.match(
    charactersPage,
    /reason\.code === "FLOW_LOGIN_REQUIRED"[\s\S]*\?\s*"กรุณาเข้าสู่ระบบ Google Flow"/,
  );
  assert.match(charactersPage, /ลอง Generate ใหม่/);
  assert.doesNotMatch(
    `${charactersPage}\n${generationClient}`,
    /Access Token|Session Cookie|account[-_ ]store|เลือกบัญชี/i,
  );
});
