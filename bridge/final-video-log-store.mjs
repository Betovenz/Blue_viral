import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const FINAL_VIDEO_LOG_DIRNAME = "log finals";
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v"]);

function safeText(value, limit = 500) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function logDirectory(mediaDir) {
  return path.join(path.resolve(mediaDir), FINAL_VIDEO_LOG_DIRNAME);
}

function finalDirectory(mediaDir) {
  return path.join(path.resolve(mediaDir), "final");
}

function isInside(directory, filename) {
  const relative = path.relative(path.resolve(directory), path.resolve(filename));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function idFor(filename, queueItemId = "") {
  const identity = `${safeText(queueItemId, 120)}\0${String(filename).toLowerCase()}`;
  return `final_log_${crypto.createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
}

function atomicWrite(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filename);
}

function readRecord(filename) {
  try {
    const value = JSON.parse(fs.readFileSync(filename, "utf8"));
    return value && value.version === 1 && typeof value.id === "string" ? value : null;
  } catch {
    return null;
  }
}

function findRecords(mediaDir) {
  const directory = logDirectory(mediaDir);
  fs.mkdirSync(directory, { recursive: true });
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => ({ filename: path.join(directory, entry.name), record: readRecord(path.join(directory, entry.name)) }))
    .filter((entry) => entry.record);
}

export function recordFinalVideoLog(mediaDir, input = {}) {
  const directory = finalDirectory(mediaDir);
  const localFile = path.resolve(safeText(input.localFile, 2_000));
  if (!isInside(directory, localFile)) throw new Error("Final video log path must be inside Generated Media/final");
  const extension = path.extname(localFile).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(extension)) throw new Error("Final video log requires a supported video file");
  const stat = fs.statSync(localFile);
  if (!stat.isFile() || stat.size <= 0) throw new Error("Final video log requires a non-empty video file");

  const filename = path.basename(localFile);
  const queueItemId = safeText(input.queueItemId, 120);
  const id = idFor(filename, queueItemId);
  const target = path.join(logDirectory(mediaDir), `${id}.json`);
  const prior = readRecord(target) || {};
  const now = new Date().toISOString();
  const durationSeconds = Number(input.durationSeconds);
  const sceneCount = Number(input.sceneCount);
  const record = {
    version: 1,
    id,
    queueItemId,
    projectId: safeText(input.projectId, 120),
    projectTitle: safeText(input.projectTitle, 300) || path.basename(filename, extension),
    provider: input.provider === "grok" ? "grok" : "google-flow",
    status: "completed",
    filename,
    sizeBytes: stat.size,
    durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null,
    sceneCount: Number.isInteger(sceneCount) && sceneCount > 0 ? sceneCount : 1,
    videoModel: safeText(input.videoModel, 100) || null,
    // The gender the clip was written for. Recorded so "กระจายงาน" can pair a clip with a
    // device tagged for the same gender; "" means unknown and pairs with anything. Records
    // written before this field existed simply have "" and stay usable.
    gender: input.gender === "male" || input.gender === "female" ? input.gender : "",
    createdAt: prior.createdAt || safeText(input.createdAt, 80) || stat.birthtime.toISOString(),
    updatedAt: now,
    deletedAt: null,
    metadata: {
      ...(prior.metadata && typeof prior.metadata === "object" ? prior.metadata : {}),
      ...(input.metadata && typeof input.metadata === "object" ? input.metadata : {}),
      finalVideoLog: true,
      filename,
      recoveredFromFolder: Boolean(input.recoveredFromFolder),
    },
  };
  atomicWrite(target, record);
  return record;
}

export function promoteSceneVideoToFinal(mediaDir, mediaBaseUrl, queueItemId, sceneVideo) {
  const source = path.resolve(safeText(sceneVideo?.localFile, 2_000));
  const storyboardDir = path.join(path.resolve(mediaDir), "storyboard");
  const targetDir = finalDirectory(mediaDir);
  if (!isInside(storyboardDir, source) && !isInside(targetDir, source)) {
    throw new Error("Single-scene Final source must be inside Generated Media/storyboard or final");
  }
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size <= 0) throw new Error("Single-scene Final source is empty");
  const extension = path.extname(source).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(extension)) throw new Error("Single-scene Final requires a supported video file");
  if (isInside(targetDir, source) && /-final-\d+\.(?:mp4|webm|mov|m4v)$/i.test(path.basename(source))) {
    return { ...sceneVideo, localFile: source, localUrl: `${safeText(mediaBaseUrl).replace(/\/$/, "")}/media/final/${encodeURIComponent(path.basename(source))}` };
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const safeQueue = safeText(queueItemId, 120).replace(/[^A-Za-z0-9_-]/g, "-") || "queue";
  let filename = `${safeQueue}-final-${Date.now()}${extension}`;
  let destination = path.join(targetDir, filename);
  while (fs.existsSync(destination)) {
    filename = `${safeQueue}-final-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension}`;
    destination = path.join(targetDir, filename);
  }
  const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
  fs.renameSync(temporary, destination);
  return {
    ...sceneVideo,
    localFile: destination,
    localUrl: `${safeText(mediaBaseUrl).replace(/\/$/, "")}/media/final/${encodeURIComponent(filename)}`,
    filename: `final/${filename}`,
  };
}

export function migrateGeneratedMediaLayout(mediaDir) {
  const root = path.resolve(mediaDir);
  const sourceDir = path.join(root, "final");
  const storyboardDir = path.join(root, "storyboard");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(storyboardDir, { recursive: true });
  fs.mkdirSync(logDirectory(root), { recursive: true });
  const logs = findRecords(root);
  let movedStoryboardVideos = 0;
  let promotedLoggedFinals = 0;

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/-scene-\d+-.*\.(?:mp4|webm|mov|m4v)$/i.test(entry.name)) continue;
    const source = path.join(sourceDir, entry.name);
    const attachedLogs = logs.filter(({ record }) => !record.deletedAt && String(record.filename || "").toLowerCase() === entry.name.toLowerCase());
    for (const attached of attachedLogs) {
      const promoted = promoteSceneVideoToFinal(root, "", attached.record.queueItemId, { localFile: source });
      recordFinalVideoLog(root, {
        ...attached.record,
        localFile: promoted.localFile,
        projectTitle: attached.record.projectTitle,
        metadata: { ...(attached.record.metadata || {}), migratedFrom: entry.name },
      });
      const now = new Date().toISOString();
      atomicWrite(attached.filename, { ...attached.record, deletedAt: now, updatedAt: now, migratedTo: path.basename(promoted.localFile) });
      promotedLoggedFinals += 1;
    }

    let destination = path.join(storyboardDir, entry.name);
    if (fs.existsSync(destination)) {
      if (fs.statSync(destination).size === fs.statSync(source).size) {
        fs.rmSync(source);
        movedStoryboardVideos += 1;
        continue;
      }
      const parsed = path.parse(destination);
      destination = path.join(parsed.dir, `${parsed.name}-legacy-${Date.now()}${parsed.ext}`);
    }
    fs.renameSync(source, destination);
    movedStoryboardVideos += 1;
  }
  return { movedStoryboardVideos, promotedLoggedFinals };
}

export function reconcileFinalVideoLogs(mediaDir) {
  const directory = finalDirectory(mediaDir);
  fs.mkdirSync(logDirectory(mediaDir), { recursive: true });
  if (!fs.existsSync(directory)) return { created: 0, total: findRecords(mediaDir).length };
  const existingFilenames = new Set(findRecords(mediaDir).map(({ record }) => String(record.filename || "").toLowerCase()));
  let created = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/-final-\d+\.(?:mp4|webm|mov|m4v)$/i.test(entry.name)) continue;
    if (existingFilenames.has(entry.name.toLowerCase())) continue;
    const queueItemId = entry.name.match(/^(que_[A-Za-z0-9]+)-final-/i)?.[1] || "";
    recordFinalVideoLog(mediaDir, {
      localFile: path.join(directory, entry.name),
      queueItemId,
      projectTitle: path.basename(entry.name, path.extname(entry.name)),
      recoveredFromFolder: true,
    });
    created += 1;
  }
  return { created, total: findRecords(mediaDir).length };
}

export function listFinalVideoLogs(mediaDir, mediaBaseUrl) {
  const baseUrl = safeText(mediaBaseUrl, 500).replace(/\/$/, "");
  return findRecords(mediaDir)
    .map(({ record }) => {
      if (record.deletedAt) return null;
      const filename = path.basename(String(record.filename || ""));
      const localFile = path.join(finalDirectory(mediaDir), filename);
      if (!filename || !fs.existsSync(localFile) || !fs.statSync(localFile).isFile()) return null;
      return {
        id: record.id,
        queueItemId: record.queueItemId || null,
        projectId: record.projectId || record.queueItemId || record.id,
        projectTitle: record.projectTitle || path.basename(filename, path.extname(filename)),
        provider: record.provider === "grok" ? "grok" : "google-flow",
        status: "completed",
        outputUrl: `${baseUrl}/media/final/${encodeURIComponent(filename)}`,
        durationSeconds: record.durationSeconds ?? null,
        videoModel: record.videoModel ?? null,
        gender: record.gender === "male" || record.gender === "female" ? record.gender : "",
        sceneCount: record.sceneCount || 1,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        metadata: { ...(record.metadata || {}), filename, finalVideoLog: true },
      };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function deleteFinalVideoLogs(mediaDir, selector = {}) {
  const id = safeText(selector.id, 120);
  const queueItemId = safeText(selector.queueItemId, 120);
  let deleted = 0;
  for (const entry of findRecords(mediaDir)) {
    if ((id && entry.record.id === id) || (queueItemId && entry.record.queueItemId === queueItemId)) {
      atomicWrite(entry.filename, { ...entry.record, deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      deleted += 1;
    }
  }
  return { deleted };
}
