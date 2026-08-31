const DEFAULT_MOOD = "ดราม่า";

const MOOD_PROFILES = {
  "ดราม่า": {
    narrative: "เศร้าลึกและจริงจังจนคนดูเกือบมีน้ำตา ผ่านความเสียสละ การจากลา ความผิดหวัง หรือโอกาสที่หลุดมืออย่างสมจริง โดยไม่ฉวยใช้ความทุกข์ และเหลือความหมายเล็กๆ ที่จริงใจ",
    visual: "grounded cinematic drama, restrained contrast, realistic workplace detail",
    lighting: "motivated side light with natural shadow detail",
    palette: "neutral-to-cool colors with controlled warm skin tones",
    camera: "deliberate push-in or steady observational framing",
    motion: "measured realistic movement with purposeful pauses",
    performance: "sincere grief held just beneath the surface, trembling restraint, moist eyes and an honest nearly tearful release",
  },
  "ตลกอบอุ่น": {
    narrative: "อารมณ์ขันเป็นมิตรจากสถานการณ์ทำงานจริง อบอุ่น และไม่ล้อเลียนอาชีพ",
    visual: "warm human-centered workplace comedy, natural candid detail",
    lighting: "soft warm natural light",
    palette: "inviting warm colors with realistic skin tones",
    camera: "gentle handheld observation with a friendly medium framing",
    motion: "relaxed natural timing with one subtle comedic reaction",
    performance: "approachable, kind and lightly playful",
  },
  "ขำขันเบาสมอง": {
    narrative: "สนุก กระชับ ผ่อนคลาย ใช้จังหวะและสีหน้าธรรมชาติ โดยไม่ทำให้อาชีพดูไร้สาระ",
    visual: "bright realistic short-form comedy with clean energetic composition",
    lighting: "high-key natural daylight",
    palette: "fresh lively colors without artificial oversaturation",
    camera: "quick but stable reframing or a subtle responsive pan",
    motion: "lively readable action with safe realistic timing",
    performance: "cheerful, expressive and conversational",
  },
  "ซึ้งกินใจ": {
    narrative: "อ่อนโยนแต่เศร้าสะเทือนใจจนเกือบมีน้ำตา เน้นความผูกพัน การเสียสละ และสิ่งที่ต้องจากลา ก่อนจบด้วยคุณค่ามนุษย์เล็กๆ ที่จริงใจ",
    visual: "intimate emotional realism with meaningful workplace details",
    lighting: "soft diffused light with gentle highlights",
    palette: "soft natural colors and warm skin tones",
    camera: "slow intimate push-in with close observational framing",
    motion: "subtle breathing, eye movement and careful natural gestures",
    performance: "tender, vulnerable and nearly tearful, with restrained emotion that feels lived-in rather than performed",
  },
  "สร้างแรงบันดาลใจ": {
    narrative: "สร้างพลังใจ เห็นการฝ่าฟันอย่างสมจริง และพาไปสู่ความหวังที่จับต้องได้",
    visual: "uplifting cinematic realism with confident workplace composition",
    lighting: "hopeful directional natural light with a gentle rim highlight",
    palette: "balanced natural color with optimistic warm accents",
    camera: "confident slow rise, tracking move or purposeful push-in",
    motion: "decisive safe work actions that build forward momentum",
    performance: "determined, encouraging and authentic",
  },
  "ระทึกขวัญ": {
    narrative: "เร่งความน่าติดตามจากเวลา การตัดสินใจ และความรับผิดชอบ โดยไม่ใช้ความรุนแรงหรืออันตรายเกินจริง",
    visual: "tense realistic workplace suspense with clear spatial continuity",
    lighting: "controlled low-key practical light while keeping the face readable",
    palette: "restrained cool tones with realistic warning-color accents",
    camera: "controlled tracking or urgent push-in without chaotic shaking",
    motion: "focused time-sensitive action that remains physically safe",
    performance: "alert, composed and professionally decisive",
  },
  "โรแมนติก": {
    narrative: "ละมุนและจริงใจ เน้นความห่วงใย การสนับสนุน และความสัมพันธ์ที่เหมาะสมกับบริบทการทำงาน",
    visual: "soft romantic realism with respectful workplace interaction",
    lighting: "gentle golden natural light",
    palette: "soft warm neutrals with natural skin tones",
    camera: "graceful slow lateral move or intimate steady framing",
    motion: "subtle considerate gestures and calm natural movement",
    performance: "warm, respectful and emotionally honest",
  },
};

function clean(value, fallback = "") {
  const output = String(value ?? "").trim();
  return output || fallback;
}

export function resolveCareerMoodProfile(cinematicMood, customMood = "") {
  const selected = clean(cinematicMood, DEFAULT_MOOD);
  if (selected === "อื่นๆ") {
    const custom = clean(customMood, "สมจริง อบอุ่น และให้กำลังใจ");
    return {
      key: "อื่นๆ",
      label: custom,
      narrative: `ยึดอารมณ์ที่ผู้ใช้กำหนด: ${custom} โดยคงความสมจริงและเคารพอาชีพ`,
      visual: `photorealistic cinematic treatment expressing this requested mood: ${custom}`,
      lighting: `natural motivated lighting selected to support this mood: ${custom}`,
      palette: "coherent realistic colors with natural Thai skin tones",
      camera: "a purposeful stable camera direction that supports the requested emotion",
      motion: "natural physically plausible movement paced to the requested emotion",
      performance: `authentic performance expressing this requested mood: ${custom}`,
    };
  }
  const profile = MOOD_PROFILES[selected] || MOOD_PROFILES[DEFAULT_MOOD];
  return { key: MOOD_PROFILES[selected] ? selected : DEFAULT_MOOD, label: MOOD_PROFILES[selected] ? selected : DEFAULT_MOOD, ...profile };
}

export function resolveCareerSceneRole(sceneNumber, sceneCount) {
  const number = Math.max(1, Number(sceneNumber) || 1);
  const count = Math.max(1, Number(sceneCount) || 1);
  if (count === 1) return "HOOK + COMPLETE ARC — stop the viewer, show one authentic work moment, then end with encouragement";
  if (number === 1) return "HOOK — immediately show a relatable profession-specific challenge that makes viewers stop scrolling";
  if (number >= count) return "RESOLUTION — show earned progress and close with sincere encouragement, never a sales CTA";
  const progress = number / count;
  if (progress <= 0.5) return "CHALLENGE — reveal effort, responsibility or a practical obstacle without exaggeration";
  return "PROGRESS — show a safe professional response, human value and forward momentum";
}

export function buildCareerCentralPrompt(input = {}) {
  const mood = resolveCareerMoodProfile(input.cinematicMood, input.customMood);
  const career = clean(input.career, "อาชีพที่เลือก");
  const storyType = clean(input.storyType, "ภารกิจในหนึ่งวัน");
  const requirements = clean(input.storyRequirements ?? input.tone, "สมจริง ให้กำลังใจ และไม่กล่าวอ้างเกินจริง");
  const summary = clean(input.summary, "ให้แต่ละฉากเล่าเรื่องต่อเนื่องและเข้าใจได้ด้วยตัวเอง");
  const sceneCount = Math.min(10, Math.max(1, Number(input.sceneCount) || 1));
  const durationSeconds = [4, 6, 8, 10].includes(Number(input.durationSeconds)) ? Number(input.durationSeconds) : 8;
  const media = input.media === "image" || input.media === "video" ? input.media : "both";
  const lines = [
    "CAREER VIRAL STORY — CENTRAL PROMPT",
    `Occupation: ${career}`,
    `Story format: ${storyType}`,
    `Story requirements: ${requirements}`,
    `Story summary/topic: ${summary}`,
    `Selected cinematic mood: ${mood.label}`,
    `Mood narrative direction: ${mood.narrative}`,
    `Visual direction: ${mood.visual}; lighting: ${mood.lighting}; color: ${mood.palette}.`,
  ];
  if (media !== "image") lines.push(`Performance and movement: ${mood.performance}; ${mood.motion}; camera: ${mood.camera}.`);
  lines.push(media === "image"
    ? `Structure: ${sceneCount} storyboard scene(s), vertical 9:16 portrait composition.`
    : `Structure: ${sceneCount} scene(s), ${durationSeconds} seconds per scene, vertical 9:16 short-form video.`);
  lines.push("Audience: Thai working adults. Be sincere, occupation-specific, encouraging and respectful; no stereotypes, unsupported claims, product selling, basket, follow request or clickbait.");
  return lines.join("\n");
}

export function buildCareerMoodDialogue({ sceneNumber = 1, sceneCount = 1, career = "", cinematicMood = DEFAULT_MOOD, customMood = "", durationSeconds = 8 } = {}) {
  const profession = clean(career, "ของเรา");
  const mood = resolveCareerMoodProfile(cinematicMood, customMood);
  const isOpening = Number(sceneNumber) <= 1;
  const isClosing = Number(sceneNumber) >= Math.max(1, Number(sceneCount) || 1);
  if (Number(durationSeconds) <= 4) return `ทุกความตั้งใจในงาน${profession}มีความหมาย`;
  const lines = {
    "ดราม่า": isClosing ? `บางสิ่งอาจย้อนคืนมาไม่ได้ แต่ความตั้งใจในงาน${profession}วันนี้จะยังอยู่ในใจเสมอ` : `ไม่มีใครเห็นว่างาน${profession}ต้องกลั้นน้ำตาไว้กี่ครั้ง เพื่อทำหน้าที่ตรงหน้าให้ดีที่สุด`,
    "ตลกอบอุ่น": isOpening ? `งาน${profession}มีเรื่องให้เหนื่อย แต่ก็มีรอยยิ้มเล็กๆ ให้เราไปต่อ` : `ยิ้มให้วันที่วุ่นวาย แล้วค่อยๆ ทำงาน${profession}ให้ดีที่สุด`,
    "ขำขันเบาสมอง": isOpening ? `วันทำงาน${profession}อาจวุ่นนิดหน่อย แต่ใจเรายังไหวอยู่` : `ค่อยๆ แก้ทีละเรื่อง งาน${profession}วันนี้ก็ผ่านไปได้ด้วยดี`,
    "ซึ้งกินใจ": isClosing ? `แม้คำขอบคุณจะมาช้าเกินไป แต่ความดีของคนทำงาน${profession}ไม่เคยหายไปจากความทรงจำ` : `เบื้องหลังงาน${profession}คือคนธรรมดาที่เก็บความคิดถึงไว้ แล้วทำเพื่อคนอื่นจนสุดหัวใจ`,
    "สร้างแรงบันดาลใจ": isClosing ? `ทุกก้าวในงาน${profession}วันนี้ กำลังพาเราเข้าใกล้อนาคตที่ภูมิใจ` : `เริ่มจากหน้าที่ตรงหน้า แล้วให้งาน${profession}พิสูจน์พลังของความตั้งใจ`,
    "ระทึกขวัญ": isClosing ? `เมื่อเราตั้งสติและทำหน้าที่ งาน${profession}ที่กดดันก็ผ่านไปได้` : `ทุกวินาทีของงาน${profession}ต้องมีสติ เพราะการตัดสินใจที่ดีสร้างความมั่นใจ`,
    "โรแมนติก": isClosing ? `กำลังใจเล็กๆ ทำให้ทุกวันของงาน${profession}อบอุ่นและมีความหมาย` : `ท่ามกลางงาน${profession}ที่วุ่นวาย ความห่วงใยยังเป็นพลังให้เราเสมอ`,
    "อื่นๆ": `ทุกความตั้งใจในงาน${profession}มีคุณค่า และพาเราเดินหน้าต่ออย่างมั่นใจ`,
  };
  return lines[mood.key] || lines["อื่นๆ"];
}
