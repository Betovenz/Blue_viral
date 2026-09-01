function text(value, max = 2_200) {
  return String(value || "").trim().slice(0, max);
}

export function autoplayTikTokCareer(result = {}) {
  const career = text(result.projectCareer, 300);
  const summary = text(result.projectSummary, 500);
  if (!career || !/^Auto\s*Play\s*สร้างเรื่องราวอาชีพ/u.test(summary)) return "";
  return career;
}

export function tikTokResultDisplayTitle(result = {}) {
  return autoplayTikTokCareer(result) || text(result.projectTitle, 300) || "Final video";
}

export function tikTokResultSuggestedCaption(result = {}) {
  const autoplayCareer = autoplayTikTokCareer(result);
  if (autoplayCareer) return autoplayCareer;
  return text(result.projectSummary) || text(result.projectTitle);
}
