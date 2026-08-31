import fs from "node:fs";
import path from "node:path";
import { validateVideoFile } from "./flow-engine.mjs";

const MAX_VIDEO_BYTES = 300 * 1024 * 1024;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

function requiredText(value, label) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function approvedMediaUrl(value) {
  const url = new URL(requiredText(value, "Grok media URL"));
  if (url.protocol !== "https:" || !/(^|\.)assets\.grok\.com$/i.test(url.hostname)) {
    throw new Error("Grok returned an unapproved media host");
  }
  return url;
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Grok media response had no body");
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) throw new Error("Grok video exceeded the local size limit");
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function downloadGrokVideo(mediaUrl, input, context) {
  const url = approvedMediaUrl(mediaUrl);
  const credentials = await context.grokSessionProvider(context.extensionInstallId);
  const response = await fetch(url, {
    redirect: "error",
    headers: { Cookie: credentials.cookieHeader },
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(180_000)]),
  });
  if (!response.ok) throw new Error(`Grok video download failed (HTTP ${response.status})`);
  const bytes = await readLimited(response, MAX_VIDEO_BYTES);
  const filename = `${String(input.jobId || "grok").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100)}-${Date.now()}.mp4`;
  const categoryDir = path.join(context.mediaDir, "storyboard");
  fs.mkdirSync(categoryDir, { recursive: true });
  const localFile = path.join(categoryDir, filename);
  fs.writeFileSync(localFile, bytes);
  const durationSeconds = validateVideoFile(localFile, 10, "Grok video");
  return {
    localFile,
    localUrl: `${context.mediaBaseUrl}/media/storyboard/${encodeURIComponent(filename)}`,
    durationSeconds,
  };
}

export async function generateGrokMedia(input, context) {
  const imagePrompt = requiredText(input.imagePrompt, "Grok image prompt");
  const videoPrompt = requiredText(input.videoPrompt, "Grok video prompt");
  let sourceImageDataUrl = "";
  if (input.sourceImageFile) {
    const stat = fs.statSync(input.sourceImageFile);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) throw new Error("Grok source image is invalid or too large");
    const extension = path.extname(input.sourceImageFile).toLowerCase();
    const mime = extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
    sourceImageDataUrl = `data:${mime};base64,${fs.readFileSync(input.sourceImageFile).toString("base64")}`;
  }
  const result = await context.extensionCommand(
    "generateGrok",
    { imagePrompt, videoPrompt, sourceImageDataUrl, aspect: "9:16", durationSeconds: 10, resolution: "720p" },
    7 * 60 * 1000,
    context.extensionInstallId,
    { signal: context.signal, reconnectGraceMs: 45_000 },
  );
  if (!result?.ok || !result.videoUrl) throw new Error(result?.error || "Grok generation returned no video");
  const local = await downloadGrokVideo(result.videoUrl, input, context);
  return {
    ...local,
    mediaId: requiredText(result.videoId || result.postId, "Grok video id"),
    workflowId: requiredText(result.postId || result.videoId, "Grok post id"),
    videoModel: "grok_imagine_10s",
    videoGenerationMode: "GROK_IMAGE_TO_VIDEO",
    referenceImageIds: result.imagePostId ? [String(result.imagePostId)] : [],
    providerMediaUrl: result.videoUrl,
  };
}
