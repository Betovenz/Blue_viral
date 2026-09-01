import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  normalizeTikTokHashtags,
  normalizeTikTokPostCopy,
  randomTikTokPostCopy,
} from "../lib/data/tiktok-copy-randomizer.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("career motivation copy is created at enqueue time with five unique hashtags", () => {
  const copy = randomTikTokPostCopy({
    career: "นักดับเพลิง",
    suggestedHashtags: ["กำลังใจ", "กำลังใจ", "แรงบันดาลใจ", "อาชีพ", "พลังบวก", "เกินห้า"],
  }, () => 0);
  assert.match(copy.caption, /นักดับเพลิง/);
  assert.equal(copy.hashtags.length, 5);
  assert.equal(copy.hashtags[0], "นักดับเพลิง");
  assert.equal(new Set(copy.hashtags.map((tag) => tag.toLocaleLowerCase())).size, 5);
});

test("hashtag normalization strips hashes, removes duplicates, and never exceeds five", () => {
  assert.deepEqual(
    normalizeTikTokHashtags("#อาชีพ #กำลังใจ #อาชีพ #แรงบันดาลใจ #พลังบวก #สู้ต่อไป #เกิน"),
    ["อาชีพ", "กำลังใจ", "แรงบันดาลใจ", "พลังบวก", "สู้ต่อไป"],
  );
});

test("TikTok Queue cards own editable caption and hashtag copy with no default fields", async () => {
  const [client, css, server, publisher] = await Promise.all([
    read("app/tiktok-web/tiktok-web-client.tsx"),
    read("app/tiktok-web/tiktok-web.module.css"),
    read("bridge/server.mjs"),
    read("Support Extension/src/content/tiktok-publisher.js"),
  ]);
  assert.match(client, /randomTikTokPostCopy/);
  assert.match(client, /startEditingJob/);
  assert.match(client, /saveEditingJob/);
  assert.match(client, /<Pencil \/>/);
  assert.match(client, /job\.hashtags\.map/);
  // One editable field. Hashtags are typed inside the Caption and split back out on save by
  // the same composer the Bridge uses, so an edit cannot get past the five-tag cap.
  assert.match(client, /normalizeTikTokPostCopy\(edited, \[\], 5\)/);
  assert.doesNotMatch(client, /editingCopy\.hashtags/);
  assert.match(client, /useState<CaptionMode>\("ai"\)/);
  assert.match(client, /settings\.captionMode === "ai" \|\| settings\.captionMode === "random"/);
  assert.match(client, /settings\.autoThink \? "ai" : "random"/);
  assert.match(client, /\/api\/content-assistant\/tiktok-copy/);
  assert.match(client, /hashtags\.length === 5/);
  assert.doesNotMatch(client, /ปิดตะกร้า|ตะกร้าปิดถาวร|lockedSetting|ShieldCheck/);
  assert.match(client, /basketDisabled:\s*true/);
  assert.match(client, /AI คิด Caption/);
  assert.match(client, /สุ่มจากระบบ/);
  assert.doesNotMatch(client, /Default caption|สูงสุด 30 แท็ก|setDefaultCaption|setHashtags/);
  assert.match(css, /\.jobEditor/);
  assert.match(css, /\.jobHashtags/);
  assert.match(css, /\.captionModeSwitch/);
  assert.match(css, /\.activeCaptionMode/);
  assert.match(server, /normalizeTikTokPostCopy\(input\.caption, input\.hashtags, 5\)/);
  assert.match(publisher, /tags\.length >= 5/);
});

test("post copy removes embedded and adjacent duplicate hashtag sets before submission", () => {
  const copy = normalizeTikTokPostCopy(
    "ผู้จัดการบริการด้านโลจิสติกส์ #เก่า #ซ้ำ#เก่า #ซ้ำ",
    ["ผู้จัดการบริการด้านโลจิสติกส์", "เรื่องราวอาชีพ", "กำลังใจ", "แรงบันดาลใจ", "พลังบวก"],
  );
  assert.equal(copy.caption, "ผู้จัดการบริการด้านโลจิสติกส์");
  assert.deepEqual(copy.hashtags, [
    "ผู้จัดการบริการด้านโลจิสติกส์", "เรื่องราวอาชีพ", "กำลังใจ", "แรงบันดาลใจ", "พลังบวก",
  ]);
  assert.equal(
    copy.submittedCaption,
    "ผู้จัดการบริการด้านโลจิสติกส์ #ผู้จัดการบริการด้านโลจิสติกส์ #เรื่องราวอาชีพ #กำลังใจ #แรงบันดาลใจ #พลังบวก",
  );
  assert.equal(copy.submittedCaption.match(/#/g)?.length, 5);
});

test("TikTok publisher pastes the caption once and never retypes it", async () => {
  const fs = await import("node:fs/promises");
  const publisher = await fs.readFile(new URL("../Support Extension/src/content/tiktok-publisher.js", import.meta.url), "utf8");
  assert.match(publisher, /range\.selectNodeContents\(editor\)/);
  assert.match(publisher, /current\(\) === expected/);
  assert.match(publisher, /normalizeHashtags\(\[\.\.\.\(hashtags \|\| \[\]\), \.\.\.embeddedTags\]\)/);
  assert.match(publisher, /PAGE_LOCK_ATTRIBUTE/);
  assert.match(publisher, /hasAttribute\(PAGE_LOCK_ATTRIBUTE\)/);
  assert.match(publisher, /TikTok วางแคปชันเกินหรือเปลี่ยนข้อความ ระบบจึงหยุดก่อนโพสต์/);
  assert.doesNotMatch(publisher, /dispatchEvent\(new InputEvent\("input"/);
  assert.match(publisher, /posted:\s*true[\s\S]*submittedCaption/);
  // The caption is inserted exactly once. Clearing the box and pasting again is what re-arms
  // TikTok's DraftJS hashtag plugin for another replay of the trailing "#..." run.
  assert.equal((publisher.match(/document\.execCommand\("insertText"/g) || []).length, 1);
  // The replay is undone by deleting only the replayed characters, through a scoped Range.
  assert.match(publisher, /function removeReplayedRun\(editor, run\)/);
  assert.match(publisher, /function hashtagRun\(value\)/);
  // TikTok receives the caption the Queue card shows, hashtags included - the plugin's replay
  // is undone afterwards rather than dodged by dropping the tags.
  assert.match(publisher, /const submittedCaption = composeCaption\(input\.caption, input\.hashtags\);/);
  assert.doesNotMatch(publisher, /stripHashtags/);
  assert.match(publisher, /range\.setStart\(from\.node, from\.offset\)/);
  assert.match(publisher, /document\.execCommand\("delete"/);
  assert.doesNotMatch(publisher, /current\.includes\(value\.slice/);
});

test("Bridge logs the final five-hashtag caption before waking a browser profile", async () => {
  const source = await read("bridge/server.mjs");
  // Scope to the publish route: liveInstallId/scanTikTokAccount are also called by earlier
  // handlers, and their positions there say nothing about this flow's ordering.
  const server = source.slice(source.indexOf('url.pathname === "/api/tiktok/post-web/publish"'));
  const captionLog = server.indexOf('"queue.caption"');
  const dispatchLog = server.indexOf('"queue.dispatch"');
  const profileWake = server.indexOf("browserProfileWake.liveInstallId(");
  const accountScan = server.indexOf("scanTikTokAccount(installId");
  assert.ok(captionLog > -1);
  assert.ok(dispatchLog > captionLog);
  // The caption summary has to land in the logs before anything wakes Chrome, so a run that
  // dies during the wake or the account scan still records what it was going to post.
  assert.ok(profileWake > captionLog);
  assert.ok(accountScan > captionLog);
  assert.match(server, /Caption ที่จะโพสต์ \(\$\{captionHashtags\.length\}\/5 Hashtags\): \$\{caption\}/);
  assert.match(server, /if \(captionHashtags\.length > 5\) \{/);
});
