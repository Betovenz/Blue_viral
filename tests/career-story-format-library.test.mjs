import assert from "node:assert/strict";
import test from "node:test";
import {
  CAREER_STORY_FORMAT_LIBRARY,
  careerStoryFormatPool,
  pickCareerStoryFormat,
} from "../lib/data/career-story-format-library.js";

const MOODS = [
  "ดราม่า",
  "ตลกอบอุ่น",
  "ขำขันเบาสมอง",
  "ซึ้งกินใจ",
  "สร้างแรงบันดาลใจ",
  "ระทึกขวัญ",
  "โรแมนติก",
];

test("career story format library contains more than 2,000 unique formats per mood", () => {
  assert.deepEqual(Object.keys(CAREER_STORY_FORMAT_LIBRARY), MOODS);
  for (const mood of MOODS) {
    const pool = careerStoryFormatPool(mood);
    assert.equal(pool.length, 2_250, mood);
    assert.equal(new Set(pool).size, 2_250, `${mood} must not contain duplicates`);
    assert.ok(pool.every((format) => format.length >= 80 && format.length <= 260), mood);
  }
});

test("story format picker follows the selected mood and avoids the current format", () => {
  const drama = pickCareerStoryFormat("ดราม่า", () => 0);
  const uplifting = pickCareerStoryFormat("สร้างแรงบันดาลใจ", () => 0);
  const nextDrama = pickCareerStoryFormat("ดราม่า", () => 0, [drama]);
  assert.notEqual(drama, uplifting);
  assert.notEqual(nextDrama, drama);
  assert.equal(careerStoryFormatPool("อื่นๆ"), careerStoryFormatPool("สร้างแรงบันดาลใจ"));
  assert.match(drama, /น้ำตา|เจ็บปวด|จากไป|หลุดมือ/);
  assert.match(pickCareerStoryFormat("ซึ้งกินใจ", () => 0), /น้ำตา|จากลา|ความทรงจำ|ครั้งสุดท้าย/);
});
