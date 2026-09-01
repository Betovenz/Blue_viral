import assert from "node:assert/strict";
import test from "node:test";
import {
  autoplayTikTokCareer,
  tikTokResultDisplayTitle,
  tikTokResultSuggestedCaption,
} from "../lib/data/tiktok-result-copy.mjs";

test("Auto Play Final uses only its career for TikTok title and caption", () => {
  const result = {
    projectTitle: "ซึ้งกินใจ: เจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์",
    projectCareer: "เจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์",
    projectSummary: "Auto Play สร้างเรื่องราวอาชีพเจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์แบบ 3 ฉาก",
  };
  assert.equal(autoplayTikTokCareer(result), "เจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์");
  assert.equal(tikTokResultDisplayTitle(result), "เจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์");
  assert.equal(tikTokResultSuggestedCaption(result), "เจ้าหน้าที่ปฏิบัติการด้านออกแบบผลิตภัณฑ์");
});

test("manual Final preserves its project title and summary", () => {
  const result = { projectTitle: "คืนสุดท้าย", projectCareer: "พยาบาล", projectSummary: "เรื่องราวของพยาบาลเวรดึก" };
  assert.equal(autoplayTikTokCareer(result), "");
  assert.equal(tikTokResultDisplayTitle(result), "คืนสุดท้าย");
  assert.equal(tikTokResultSuggestedCaption(result), "เรื่องราวของพยาบาลเวรดึก");
});
