const CAPTION_TEMPLATES = Object.freeze([
  ({ career }) => `ทุกก้าวของ${career}มีความหมาย เหนื่อยได้ แต่อย่าลืมว่าคุณมาไกลแค่ไหนแล้ว ✨`,
  ({ career }) => `เบื้องหลัง${career}ที่เราเห็น คือความตั้งใจที่ไม่เคยยอมแพ้ เป็นกำลังใจให้ทุกคนที่กำลังสู้กับเส้นทางของตัวเอง`,
  ({ career }) => `ไม่มีความสำเร็จไหนเกิดขึ้นในวันเดียว สำหรับ${career}วันนี้อาจเป็นเพียงก้าวเล็ก ๆ แต่กำลังพาเราเข้าใกล้เป้าหมาย`,
  ({ career }) => `วันที่เหนื่อยไม่ได้แปลว่าเราไม่เก่ง เส้นทางของ${career}สอนให้รู้ว่าแค่ยังเดินต่อ เราก็ชนะใจตัวเองแล้ว`,
  ({ career }) => `ทุกอาชีพมีเรื่องราว และทุกความพยายามมีคุณค่า ขอส่งกำลังใจให้${career}และทุกคนที่กำลังทำหน้าที่ของตัวเองให้ดีที่สุด`,
  ({ career }) => `จงภูมิใจในสิ่งที่ทำ เพราะงานของ${career}อาจเป็นแรงบันดาลใจให้ใครบางคนลุกขึ้นสู้อีกครั้ง`,
  ({ career }) => `เริ่มจากความตั้งใจ ทำต่อด้วยความอดทน และเติบโตจากทุกบทเรียน นี่คืออีกหนึ่งเรื่องราวของ${career}ที่น่าภูมิใจ`,
  ({ career }) => `วันนี้ยังไม่ต้องสมบูรณ์แบบ แค่ทำหน้าที่ของ${career}ให้ดีกว่าเมื่อวานอีกนิดก็เก่งมากแล้ว`,
]);

const MOTIVATION_HASHTAGS = Object.freeze([
  "เรื่องราวอาชีพ",
  "กำลังใจ",
  "แรงบันดาลใจ",
  "สู้ต่อไป",
  "พลังบวก",
  "ความพยายาม",
  "ชีวิตการทำงาน",
  "อย่ายอมแพ้",
  "ภูมิใจในอาชีพ",
]);

function cleanTag(value) {
  return String(value || "").replace(/^#+/, "").trim().replace(/[^\p{L}\p{M}\p{N}_]+/gu, "").slice(0, 80);
}

export function normalizeTikTokHashtags(value, limit = 5) {
  const values = Array.isArray(value) ? value : String(value || "").split(/[\s,]+/);
  const seen = new Set();
  const output = [];
  for (const item of values) {
    const tag = cleanTag(item);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    output.push(tag);
    if (output.length >= Math.max(0, Math.min(5, Number(limit) || 5))) break;
  }
  return output;
}

export function normalizeTikTokPostCopy(caption, hashtags, limit = 5) {
  const originalCaption = String(caption || "").trim();
  const embeddedHashtags = originalCaption.match(/#[^\s#]+/gu) || [];
  // The dedicated Queue field is authoritative. Tags embedded in an older saved
  // caption are only fallbacks and must never be appended as a second set.
  const normalizedHashtags = normalizeTikTokHashtags([
    ...(Array.isArray(hashtags) ? hashtags : String(hashtags || "").split(/[\s,]+/)),
    ...embeddedHashtags,
  ], limit);
  const body = originalCaption
    .replace(/#[^\s#]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const hashtagText = normalizedHashtags.map((tag) => `#${tag}`).join(" ");
  const bodyLimit = Math.max(0, 2_200 - hashtagText.length - (body && hashtagText ? 1 : 0));
  const normalizedCaption = body.slice(0, bodyLimit).trim();
  return {
    caption: normalizedCaption,
    hashtags: normalizedHashtags,
    submittedCaption: [normalizedCaption, hashtagText].filter(Boolean).join(" "),
  };
}

function shuffled(values, random) {
  const output = [...values];
  for (let index = output.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.max(0, Math.min(0.999999, Number(random()) || 0)) * (index + 1));
    [output[index], output[target]] = [output[target], output[index]];
  }
  return output;
}

export function randomTikTokPostCopy(input = {}, random = Math.random) {
  const rawCareer = String(input.career || "").trim();
  const career = rawCareer || "คนทำงานทุกอาชีพ";
  const templateIndex = Math.floor(Math.max(0, Math.min(0.999999, Number(random()) || 0)) * CAPTION_TEMPLATES.length);
  const caption = CAPTION_TEMPLATES[templateIndex]({ career }).slice(0, 2_200);
  const careerTag = cleanTag(rawCareer);
  const candidates = [
    ...(careerTag ? [careerTag] : []),
    ...normalizeTikTokHashtags(input.suggestedHashtags || [], 5),
    ...shuffled(MOTIVATION_HASHTAGS, random),
  ];
  return {
    caption,
    hashtags: normalizeTikTokHashtags(candidates, 5),
  };
}
