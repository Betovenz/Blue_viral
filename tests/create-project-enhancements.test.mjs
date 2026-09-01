import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CINEMATIC_MOODS, buildCentralPromptPreview, buildMoodStoryRequirements, normalizeCinematicMood, normalizeSceneCount, resizeSceneInputs } from "../lib/data/create-project-settings.mjs";
import { flowAccountPresentation, normalizeFlowAccountStatus } from "../lib/client/flow-account-status.mjs";
import { grokAccountPresentation, normalizeGrokAccountStatus } from "../lib/client/grok-account-status.mjs";
import { VIDEO_MODEL_DURATIONS } from "../lib/pipeline/video-models.js";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("scene count defaults to one, increases with blanks, and derives model duration", () => {
  assert.equal(normalizeSceneCount(undefined), 1);
  assert.equal(normalizeSceneCount(0), 1);
  assert.equal(normalizeSceneCount(11), 1);
  const increased = resizeSceneInputs(["ฉากเปิด"], 3);
  assert.deepEqual(increased.sceneInputs, ["ฉากเปิด", "", ""]);
  assert.equal(increased.requiresConfirmation, false);
  assert.equal(increased.sceneInputs.length * VIDEO_MODEL_DURATIONS.abra_r2v_10s, 30);
  assert.equal(increased.sceneInputs.length * VIDEO_MODEL_DURATIONS.veo_3_1_i2v_lite, 24);
});

test("decreasing scene count protects non-empty prompts but allows blank truncation", () => {
  const protectedResize = resizeSceneInputs(["หนึ่ง", "สอง", ""], 1);
  assert.equal(protectedResize.requiresConfirmation, true);
  assert.deepEqual(protectedResize.sceneInputs, ["หนึ่ง"]);
  assert.equal(resizeSceneInputs(["หนึ่ง", "", ""], 1).requiresConfirmation, false);
});

test("mood defaults to Drama and central preview preserves explicit requirements", () => {
  assert.equal(normalizeCinematicMood("unknown"), "ดราม่า");
  const drama = buildCentralPromptPreview("ตัวเอกต้องช่วยผู้ประสบภัย", "ดราม่า", "");
  assert.match(drama, /ตัวเอกต้องช่วยผู้ประสบภัย/);
  assert.match(drama, /อารมณ์ภาพยนตร์: ดราม่า/);
  const custom = buildCentralPromptPreview("ห้ามเปลี่ยนตอนจบ", "อื่นๆ", "นีโอนัวร์สงบนิ่ง");
  assert.match(custom, /ห้ามเปลี่ยนตอนจบ/);
  assert.match(custom, /อารมณ์ภาพยนตร์: นีโอนัวร์สงบนิ่ง/);
});

test("mood selection replaces the editable central requirements text", () => {
  const drama = buildMoodStoryRequirements("ดราม่า");
  const uplifting = buildMoodStoryRequirements("สร้างแรงบันดาลใจ");
  const custom = buildMoodStoryRequirements("อื่นๆ", "สารคดีสงบนิ่งยามค่ำคืน");
  assert.match(drama, /เกือบมีน้ำตา/);
  assert.match(uplifting, /สร้างพลังใจ/);
  assert.match(custom, /สารคดีสงบนิ่งยามค่ำคืน/);
  assert.notEqual(drama, uplifting);
  assert.ok(!CINEMATIC_MOODS.includes("ระทึกขวัญ"));
});

test("Create Project UI supports defaults, custom mood, and valid blank scenes", async () => {
  const source = await read("app/create-project/create-project-client.tsx");
  assert.match(source, /id="scene-count"/);
  assert.match(source, /ตั้งเป็นค่าเริ่มต้น/);
  assert.match(source, /\/api\/preferences\/create-project/);
  assert.match(source, /message: "การลดจำนวนฉากจะลบบทพูด/);
  assert.match(source, /<ConfirmModal/);
  assert.match(source, /id="cinematic-mood"/);
  assert.match(source, /form\.cinematicMood === "อื่นๆ"/);
  assert.match(source, /buildMoodStoryRequirements/);
  assert.doesNotMatch(source, /Prompt กลางจริง · เปลี่ยนตามอาชีพ/);
  assert.doesNotMatch(source, /ดูตัวอย่างบท \(แก้ไขได้\)/);
  assert.match(source, /pickCareerStoryFormat/);
  assert.match(source, /storyFormatLibraryVersion === 1/);
  assert.match(source, /สุ่มรูปแบบเนื้อเรื่องใหม่/);
  assert.match(source, /<textarea id="cp-story-type"/);
  assert.match(source, /บทพูดภาษาไทยสำหรับฉากนี้/);
  assert.match(source, /สุ่มบทพูดใหม่/);
  assert.doesNotMatch(source, /form\.sceneInputs\.some\(\(scene\) => !scene\.trim\(\)\)/);
  assert.match(source, /id="grok-image-provider"/);
  assert.match(source, /Google Flow — ฟรี/);
  assert.match(source, /Google Flow สร้างภาพฟรีด้วยโมเดล NARWHAL/);
  assert.doesNotMatch(source, /Grok Mode ใช้ Imagine Image → Video ความยาว 10 วินาทีต่อฉาก/);
  assert.match(source, /videoPromptMode: "local-template"/);
  assert.match(source, /ระบบ — ไม่ใช้ API/);
  assert.match(source, /API ช่วยคิด/);
  assert.match(source, /API จะช่วยวางบท รูปแบบเนื้อเรื่อง Storyboard และ Prompt วิดีโอ/);
  assert.match(source, /ภาพตัวละครและ Storyboard ฟรีด้วย NARWHAL/);
  assert.match(source, /buildLockedCharacterDescription/);
  assert.match(source, /characterPromptPreview/);
  assert.match(source, /Prompt \/ อธิบายตัวละคร/);
  assert.match(source, /aria-live="polite"/);
  assert.match(source, /buildProjectScenePrompts/);
  assert.match(source, /resolveCareerSceneBriefs/);
  assert.match(source, /ดู Prompt จริงของฉาก/);
  assert.match(source, /Prompt สร้าง Storyboard/);
  assert.match(source, /Prompt สร้างวิดีโอ/);
});

test("project, draft, queue, and preferences persist scene and mood settings", async () => {
  const [projects, queue, route, schema, preference, migration] = await Promise.all([
    read("lib/data/projects.ts"), read("lib/data/queue.ts"), read("app/api/projects/route.ts"),
    read("db/schema.ts"), read("lib/data/preferences.ts"), read("drizzle/0002_workable_morg.sql"),
  ]);
  assert.match(projects, /scene_count, cinematic_mood, custom_mood/);
  assert.match(projects, /JSON\.stringify\(setup\)/);
  assert.match(projects, /sceneCount must be an integer from 1 to 10/);
  assert.match(queue, /schemaVersion: 6/);
  assert.match(queue, /sceneCount,[\s\S]*cinematicMood,[\s\S]*customMood/);
  assert.match(route, /cinematicMood/);
  assert.match(route, /customMood/);
  assert.match(projects, /grokImageProvider/);
  assert.match(queue, /grokImageProvider/);
  assert.match(projects, /videoPromptMode: input\.videoPromptMode === "api-assisted" \? "api-assisted" : "local-template"/);
  assert.match(queue, /characterPromptMode: "local-template"/);
  assert.match(queue, /storyboardPromptMode: "local-template"/);
  assert.match(queue, /videoPromptMode/);
  assert.match(schema, /appPreferences/);
  assert.match(preference, /ON CONFLICT\(key\) DO UPDATE/);
  assert.match(migration, /CREATE TABLE `app_preferences`/);
  assert.match(migration, /ADD `scene_count` integer DEFAULT 1 NOT NULL/);
  assert.doesNotMatch(migration, /DROP TABLE|__new_projects/);
});

test("Sidebar presents checking, connected, offline, expired, no-credit and long-email safely", () => {
  assert.deepEqual(flowAccountPresentation(normalizeFlowAccountStatus(null, "checking")), {
    tone: "connecting", connection: "Connecting", account: "กำลังตรวจสอบ Flow", credits: "เครดิต —", canConnect: false,
  });
  const connected = normalizeFlowAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: "bound-generation-account@example.com", remainingCredits: 321 });
  assert.equal(flowAccountPresentation(connected).connection, "Connected");
  assert.equal(flowAccountPresentation(connected).account, "bound-generation-account@example.com");
  assert.equal(flowAccountPresentation(connected).credits, "เครดิต 321");
  const noCredit = normalizeFlowAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: "owner@example.com", remainingCredits: null });
  assert.equal(flowAccountPresentation(noCredit).credits, "เครดิต —");
  const authenticatedWithoutCreditMetadata = normalizeFlowAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: null, remainingCredits: null });
  assert.equal(flowAccountPresentation(authenticatedWithoutCreditMetadata).connection, "Connected");
  assert.equal(flowAccountPresentation(authenticatedWithoutCreditMetadata).account, "เชื่อมต่อ Flow แล้ว");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: false, sessionState: "offline" })).account, "ยังไม่ได้เชื่อม Flow");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: true, sessionState: "needs_login" })).connection, "Login required");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: true, sessionState: "expired" })).connection, "Session expired");
  assert.equal(flowAccountPresentation(normalizeFlowAccountStatus({ connected: false, sessionState: "unsupported" })).connection, "Unsupported");
  const longEmail = `${"long".repeat(80)}@example.com`;
  assert.equal(normalizeFlowAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: longEmail }).accountIdentifier.length, 200);
});

test("Sidebar consumes safe provider endpoints with conservative refresh and ellipsis UI", async () => {
  const [store, grokStore, component, css] = await Promise.all([
    read("lib/client/flow-account-status-store.ts"), read("lib/client/grok-account-status-store.ts"), read("app/flow-account-sidebar-status.tsx"), read("app/sidebar-flow-status.css"),
  ]);
  assert.match(store, /\/api\/flow\/account-status/);
  assert.match(store, /30_000/);
  assert.match(store, /blue-viral:generation-completed/);
  assert.match(store, /visibilitychange/);
  assert.match(store, /\/api\/flow\/connect/);
  assert.match(component, /title=\{flow\.account\}/);
  assert.match(component, /void connectFlow\(\)/);
  assert.match(component, /Refresh Google Flow connection/);
  assert.match(grokStore, /\/api\/grok\/status/);
  assert.match(grokStore, /\/api\/grok\/connect/);
  assert.match(component, /void connectGrok\(\)/);
  assert.match(component, /Refresh Grok connection/);
  assert.equal(grokAccountPresentation(normalizeGrokAccountStatus({ connected: true, authenticated: true, sessionState: "authenticated", accountIdentifier: "grok@example.com" })).connection, "Connected");
  assert.match(css, /text-overflow:ellipsis/);
  assert.doesNotMatch(`${store}\n${grokStore}\n${component}`, /accessToken|bearer|cookie|captcha|signedUrl|installId|rawProfile/i);
});
