// Default text pools for the on-device TikTok flows. Shared by the /tiktok-adb page (which lets
// the operator edit them per device) and the Bridge's Auto React runner (which has no browser
// localStorage to read a per-device copy from, so it posts with these unless the Auto React
// settings carry an override). Same lines as BKode_tiktok_ADB's DEFAULT_CAPTIONS /
// DEFAULT_SEARCHES / DEFAULT_COMMENTS.

// Large rotation pool (200+ lines) per explicit user request — the Post caption picks up to
// FIVE random lines from this pool per post (see bridge/adb-automation/flows/post-flow.mjs),
// so a big pool means captions vary post to post instead of repeating the same few hashtags.
export const DEFAULT_F1_HASHTAG_LINES = [
  "#fyp", "#ข้อคิดชีวิต", "#แรงบันดาลใจ",
  "#foryou", "#foryoupage", "#fypage", "#fypシ", "#viral", "#viralvideo", "#trending", "#trend2026",
  "#explore", "#ExplorePage", "#reels", "#shorts", "#shortvideo", "#tiktok", "#tiktokthailand",
  "#tiktokviral", "#tiktoktrend", "#ยอดวิว", "#ดันขึ้นฟีด", "#ขึ้นฟีดหน่อย", "#คนดูใจดี", "#แชร์ต่อ",
  "#ข้อคิด", "#คิดบวก", "#กำลังใจ", "#ให้กำลังใจ", "#สู้ต่อไป", "#ไม่ยอมแพ้", "#พลังบวก", "#แรงใจ",
  "#มีความหวัง", "#เริ่มต้นใหม่", "#ชีวิตต้องสู้", "#สอนใจ", "#แง่คิดดีๆ", "#คำคมชีวิต", "#คำคมโดนใจ",
  "#ปลุกพลังใจ", "#ฮีลใจ", "#อบอุ่นหัวใจ", "#ประทับใจ", "#อิ่มใจ", "#ซึ้งใจ", "#น้ำตาไหล", "#สะเทือนใจ",
  "#เรื่องจริงสร้างแรงบันดาลใจ", "#แรงบันดาลใจในชีวิต", "#บทเรียนชีวิต", "#มุมมองชีวิต", "#ชีวิตดีขึ้น",
  "#เปลี่ยนความคิด", "#คิดได้ก็เปลี่ยนได้", "#อดทน", "#ความหวัง", "#กำลังใจดีๆ", "#สังคมดีๆ", "#โลกสวย",
  "#ทำดีได้ดี", "#ความดี", "#แบ่งปัน", "#ส่งต่อความดี", "#คนดี", "#น้ำใจ",
  "#เสียสละ", "#เสียสละเพื่อผู้อื่น", "#ความเสียสละ", "#วีรบุรุษ", "#ฮีโร่ตัวจริง", "#น้ำใจงาม",
  "#ช่วยเหลือ", "#จิตอาสา", "#เรื่องราวดีๆ", "#เรื่องเล่าดีๆ",
  "#เรื่องราวชีวิต", "#เรื่องจริง", "#สร้างแรงบันดาลใจ",
  "#เรื่องราวประทับใจ", "#คลิปประทับใจ", "#คลิปซึ้งๆ", "#คลิปให้กำลังใจ", "#คลิปสอนใจ", "#คลิปสั้น",
  "#สตอรี่ชีวิต", "#เรื่องเล่าจากใจ", "#บันทึกชีวิต", "#ชีวิตจริงยิ่งกว่านิยาย", "#เหตุการณ์จริง",
  "#เรื่องเล่าเช้านี้", "#เรื่องนี้ต้องดู", "#ดูจบต้องแชร์", "#อย่าเพิ่งเลื่อนผ่าน",
  "#ไทยแลนด์", "#คนไทย", "#เทรนด์ไทย", "#ทำคลิป", "#ครีเอเตอร์ไทย", "#คอนเทนต์ไทย", "#ดูให้จบ",
  "#กดไลค์", "#กดแชร์", "#ติดตามด้วยนะ", "#ฝากติดตาม", "#เพจดีๆ", "#เนื้อหาดีๆ", "#สาระดีๆ",
  "#ความรู้รอบตัว", "#เกร็ดความรู้", "#แง่คิดดีๆในชีวิต", "#ข้อคิดดีๆ", "#คำคม", "#คำคมสร้างแรงบันดาลใจ",
  "#ประโยคเด็ด", "#คำสอน", "#ธรรมะ", "#สติ", "#ปล่อยวาง", "#ใช้ชีวิต", "#ความสุข", "#มองโลกในแง่ดี",
  "#เข้าใจชีวิต", "#ทุกวันคือโอกาสใหม่",
  "#dailymotivation", "#motivation", "#inspiration", "#lifelesson", "#positivevibes", "#goodvibes",
  "#mentalhealth", "#selflove", "#neverstop", "#keepgoing", "#staystrong", "#bekind", "#kindness",
  "#humanity", "#realstory", "#truestory", "#emotional", "#heartwarming", "#mustwatch",
  "#watchtilend", "#spreadlove",
  "#ข้อคิดสั้นๆ", "#แรงบันดาลใจวันนี้", "#กำลังใจวันนี้", "#สู้ๆนะ", "#อย่าท้อ", "#ไม่มีอะไรได้มาง่ายๆ",
  "#ความพยายาม", "#ล้มแล้วลุก", "#เริ่มใหม่ได้เสมอ", "#ทุกอย่างมีเหตุผล", "#ชีวิตคือการเรียนรู้",
  "#โตขึ้นเข้าใจมากขึ้น", "#คนเราต้องสู้", "#ไม่ยอมแพ้ชีวิต", "#แค่ลองดู", "#เชื่อในตัวเอง",
  "#ทำวันนี้ให้ดีที่สุด", "#วันนี้ดีกว่าเมื่อวาน", "#พรุ่งนี้ต้องดีกว่านี้", "#ทุกก้าวมีความหมาย",
  "#ชีวิตมีค่า", "#คุณค่าในตัวเอง", "#รักตัวเอง", "#ดูแลใจตัวเอง", "#ใจดีกับตัวเอง", "#ทุกคนมีเรื่องราว",
  "#เบื้องหลังรอยยิ้ม", "#ไม่มีใครสมบูรณ์แบบ", "#เข้มแข็ง", "#อดทนไว้นะ", "#สู้เพื่อฝัน",
  // Per explicit user feedback: no hashtag may name a specific profession or narrow topic
  // (the old catalog had a whole vet/pet cluster, plus job-themed tags like "#อาชีพสุจริต") —
  // every line here has to stay usable for ANY video, not just one kind of story.
  "#อบอุ่นใจ", "#ทำให้ยิ้ม", "#พลังใจ", "#เรื่องเล่าวันนี้", "#ชีวิตต้องมีหวัง", "#สังคมน่าอยู่",
  "#โลกนี้ยังมีคนดี", "#แชร์ให้กำลังใจ", "#คลิปดีๆบอกต่อ", "#เห็นแล้วอบอุ่นใจ", "#สะกิดใจ", "#ปันยิ้ม",
  "#แรงบันดาลใจดีๆ", "#เพื่อสังคม", "#ทุกชีวิตมีค่า", "#มองบวก", "#ใจฟู", "#น่าประทับใจ",
  "#แรงใจให้กัน", "#คนไทยใจดี", "#ความรู้สึกดีๆ", "#ทุกวันมีความหมาย", "#viral2026", "#tiktokthai",
  "#reelsthailand",
];
export const DEFAULT_F2_SEARCH_LINES = ["เพื่อนช่วยเพื่อน", "ติดตามมาติดตามกลับ"];
export const DEFAULT_POST_COMMENT_LINES = [
  "ฝากเอ็นดูเค้าด้วยน๊า", "แวะมาหาเค้าบ้างน๊า", "ขอฝากตัวด้วยค่าา", "ฝากมุมเล็กๆของเค้าด้วยน๊า",
  "เค้ายังมือใหม่อยู่เลย", "แวะมาทักเค้าได้น๊า", "ขอพื้นที่นิดนึงน๊าา", "ฝากเค้าไว้ในอ้อมใจด้วยค่า",
  "มาส่งกำลังใจให้ทุกคนค่า", "ขอฝากผลงานเล็กๆด้วยน๊า",
];

// The preview the text boxes show: a fresh random sample of `count` lines. The box is a preview
// only - while it still holds the default sample, the run draws from the FULL pool per post.
export function sampleLines(lines, count) {
  const shuffled = [...lines].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, shuffled.length));
}
