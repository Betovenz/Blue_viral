const DEFAULT_EXTENSION_ID = "abebkgfmahkkinfhbdajoonheejabmon";
const DEFAULT_TIKTOK_EXTENSION_ID = "ckdfiloaoahgogjgbbafllmppafdhjco";
const DEFAULT_EXTENSION_IDS = `${DEFAULT_EXTENSION_ID},${DEFAULT_TIKTOK_EXTENSION_ID}`;
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

function configuredExtensionIds() {
  const configured = String(process.env.BLUE_VIRAL_EXTENSION_IDS || DEFAULT_EXTENSION_IDS)
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return new Set(configured.filter((value) => EXTENSION_ID_PATTERN.test(value)));
}

export function isAllowedExtensionOrigin(origin) {
  if (typeof origin !== "string" || !origin) return false;
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin.toLowerCase());
  return Boolean(match && configuredExtensionIds().has(match[1]));
}

export const __testing = Object.freeze({ DEFAULT_EXTENSION_ID, DEFAULT_TIKTOK_EXTENSION_ID });
