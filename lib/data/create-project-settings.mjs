import { buildCareerCentralPrompt } from "../pipeline/career-prompt-guidance.mjs";

export const CINEMATIC_MOODS = [
  "ดราม่า",
  "ตลกอบอุ่น",
  "ขำขันเบาสมอง",
  "ซึ้งกินใจ",
  "สร้างแรงบันดาลใจ",
  "โรแมนติก",
  "อื่นๆ",
];

const MOOD_GUIDANCE = {
  "ดราม่า": "เล่าความสูญเสีย ความเสียสละ หรือโอกาสที่หลุดมืออย่างสมจริง เศร้าลึกจนคนดูเกือบมีน้ำตา และเหลือความหมายเล็กๆ ที่จริงใจ",
  "ตลกอบอุ่น": "อารมณ์ขันเป็นมิตร บรรยากาศอบอุ่น และตัวละครเข้าถึงง่าย",
  "ขำขันเบาสมอง": "จังหวะกระชับ สนุก ผ่อนคลาย และสีหน้าท่าทางชัดเจน",
  "ซึ้งกินใจ": "เล่าความผูกพันและการจากลาหรือความเสียสละอย่างอ่อนโยน ซึ้งเศร้าจนเกือบมีน้ำตา โดยไม่บีบคั้นหรือฉวยใช้ความทุกข์",
  "สร้างแรงบันดาลใจ": "สร้างพลังใจ แสดงการฝ่าฟัน และจบด้วยความหวัง",
  "โรแมนติก": "อบอุ่น ละมุน เน้นความสัมพันธ์และช่วงเวลาที่จริงใจ",
  "อื่นๆ": "ยึดอารมณ์ที่ผู้ใช้ระบุเป็นหลัก",
};

const PROJECT_TITLE_THEMES = [
  "ภารกิจนักดับเพลิง",
  "วันธรรมดาของพยาบาล",
  "เส้นทางนักบิน",
  "หลังบ้านร้านอาหาร",
  "ห้องเรียนของครู",
  "เวรดึกตำรวจ",
  "สนามของนักกีฬา",
  "ห้องผ่าตัดของหมอ",
  "ท้องทะเลของชาวประมง",
  "สตูดิโอของช่างภาพ",
  "ไร่นาของเกษตรกร",
  "ห้องแล็บนักวิทยาศาสตร์",
];

export function randomProjectTitle(random = Math.random) {
  const theme = PROJECT_TITLE_THEMES[Math.floor(random() * PROJECT_TITLE_THEMES.length)];
  const episode = String(Math.floor(random() * 12) + 1).padStart(2, "0");
  return `${theme} EP.${episode}`;
}

export function buildMoodStoryRequirements(cinematicMood, customMood = "") {
  const mood = normalizeCinematicMood(cinematicMood);
  if (mood === "อื่นๆ") {
    const selected = String(customMood).trim();
    return selected
      ? `เล่าเรื่องอาชีพด้วยอารมณ์ ${selected} โดยคงความสมจริง ให้กำลังใจ และไม่กล่าวอ้างเกินจริง`
      : "ระบุอารมณ์ที่ต้องการ โดยคงความสมจริง ให้กำลังใจ และไม่กล่าวอ้างเกินจริง";
  }
  return `${MOOD_GUIDANCE[mood]} เล่าเรื่องอาชีพอย่างสมจริง ให้กำลังใจ เคารพคุณค่าของอาชีพ และไม่กล่าวอ้างเกินจริง`;
}

export function normalizeSceneCount(value, fallback = 1) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= 10
    ? numeric
    : Math.min(10, Math.max(1, Number(fallback) || 1));
}

export function resizeSceneInputs(inputs, requestedCount) {
  const current = Array.isArray(inputs) ? inputs.map((value) => String(value)) : [];
  const sceneCount = normalizeSceneCount(requestedCount);
  const removed = current.slice(sceneCount);
  return {
    sceneCount,
    requiresConfirmation: removed.some((value) => value.trim().length > 0),
    removedCount: removed.length,
    sceneInputs: current.slice(0, sceneCount).concat(Array(Math.max(0, sceneCount - current.length)).fill("")),
  };
}

export function normalizeCinematicMood(value) {
  return CINEMATIC_MOODS.includes(value) ? value : "ดราม่า";
}

export function buildCentralPromptPreview(storyRequirements, cinematicMood, customMood = "") {
  if (storyRequirements && typeof storyRequirements === "object") {
    return buildCareerCentralPrompt(storyRequirements);
  }
  const requirements = typeof storyRequirements === "string" ? storyRequirements.trim() : "";
  const mood = normalizeCinematicMood(cinematicMood);
  const selectedMood = mood === "อื่นๆ" && String(customMood).trim()
    ? String(customMood).trim()
    : mood;
  return [
    requirements || "ยังไม่ได้ระบุข้อกำหนดเรื่องเพิ่มเติม",
    `อารมณ์ภาพยนตร์: ${selectedMood}`,
    `แนวทางภาพ: ${MOOD_GUIDANCE[mood]}`,
  ].join("\n");
}
