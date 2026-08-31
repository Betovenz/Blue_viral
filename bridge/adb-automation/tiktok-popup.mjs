// Dismisses the blocking popups that appear mid-flow. Two kinds, and the earlier version only
// half-handled one of them:
//
//   1. Android's RUNTIME PERMISSION dialog. The previous code required the button's package to
//      be TikTok's — but this dialog belongs to the system permission UI, whose package differs
//      by brand (com.android.packageinstaller, com.samsung.android.packageinstaller,
//      com.google.android.permissioncontroller...). That test could never match, so the dialog
//      was never dismissed and simply blocked the run. It also only knew the label "ไม่อนุญาต",
//      while the live device showed "ปฏิเสธ".
//   2. TikTok's own in-app single-button popups.
//
// Buttons are matched by their visible label — no coordinates, no resource-ids — so this works
// across screen sizes and brands.
//
// Which button gets pressed depends on what is being asked for: the Post flow reads the device
// gallery, so a photos/media/files request must be ALLOWED or upload cannot work at all
// (verified live: denying it leaves the picker unreachable). Anything else — camera, mic,
// contacts, location — is not needed by any flow here and is denied.

import { dumpXml, extractNodes } from "./ui-xml.mjs";
import { tap } from "./device-gestures.mjs";

const ALLOW_TEXTS = ["อนุญาตเสมอ", "อนุญาตขณะใช้แอป", "อนุญาต", "Allow", "ALLOW", "While using the app", "Only this time"];
const DENY_TEXTS = ["ไม่อนุญาต", "ปฏิเสธ", "Deny", "DENY", "Don't allow", "Don’t allow"];
// Words that mark a request for gallery/storage access — the one permission the Post flow
// genuinely needs.
const STORAGE_HINTS = ["รูปภาพ", "สื่อ", "ไฟล์", "ที่จัดเก็บ", "photo", "media", "file", "storage", "gallery"];

function labelled(nodes, labels) {
  return nodes.find((node) => (
    node.boundsRect && node.enabled
    && labels.includes((node.text || "").trim())
  )) || null;
}

function tapCenter(deviceId, node) {
  const b = node.boundsRect;
  return tap(deviceId, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
}

export async function dismissTikTokPopupIfPresent(deviceId) {
  let nodes;
  try {
    nodes = extractNodes(await dumpXml(deviceId));
  } catch {
    return false;
  }

  const allowButton = labelled(nodes, ALLOW_TEXTS);
  const denyButton = labelled(nodes, DENY_TEXTS);
  if (!allowButton && !denyButton) return false;

  // Both buttons present = a real permission dialog; decide from what it is asking for.
  if (allowButton && denyButton) {
    const message = nodes.map((node) => node.text || "").join(" ").toLowerCase();
    const needsStorage = STORAGE_HINTS.some((hint) => message.includes(hint.toLowerCase()));
    await tapCenter(deviceId, needsStorage ? allowButton : denyButton);
    return true;
  }

  // Single-button in-app popup — dismiss it.
  await tapCenter(deviceId, denyButton || allowButton);
  return true;
}
