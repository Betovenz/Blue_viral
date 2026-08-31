import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeTikTokHashtags, randomTikTokPostCopy } from "../lib/data/tiktok-copy-randomizer.mjs";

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
    read("extension/src/content/tiktok-publisher.js"),
  ]);
  assert.match(client, /randomTikTokPostCopy/);
  assert.match(client, /startEditingJob/);
  assert.match(client, /saveEditingJob/);
  assert.match(client, /<Pencil \/>/);
  assert.match(client, /job\.hashtags\.map/);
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
  assert.match(server, /filter\(Boolean\)\.slice\(0, 5\)/);
  assert.match(publisher, /tags\.length >= 5/);
});
