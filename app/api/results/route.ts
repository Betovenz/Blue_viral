import { apiError, apiSuccess } from "@/app/api/_shared/http";
import { deletePostedResults, deleteResult, listResults, markResultPosted } from "@/lib/data/execution";
import { DataError } from "@/lib/data/errors";
import { localBridgeFetch } from "@/lib/client/local-bridge";

type ResultRow = Record<string, unknown> & {
  id?: string;
  queueItemId?: string | null;
  createdAt?: string;
};

function bridgeOrigin() {
  return String(process.env.BLUE_VIRAL_APP_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");
}

async function listLoggedFinals(): Promise<{ rows: ResultRow[]; reachable: boolean }> {
  try {
    const response = await localBridgeFetch("/api/final-video-logs", {
      cache: "no-store",
      headers: { Origin: bridgeOrigin() },
      signal: AbortSignal.timeout(3_000),
    });
    const payload = await response.json() as { ok?: boolean; data?: { results?: ResultRow[] } };
    if (!response.ok || !payload.ok) return { rows: [], reachable: false };
    return { rows: payload.data?.results || [], reachable: true };
  } catch {
    // Down, not empty. The caller must be able to tell those apart before it filters anything out.
    return { rows: [], reachable: false };
  }
}

async function hideLoggedFinal(selector: { id?: string; queueItemId?: string | null }) {
  const params = new URLSearchParams();
  if (selector.id) params.set("id", selector.id);
  if (selector.queueItemId) params.set("queueItemId", selector.queueItemId);
  if (![...params].length) return;
  try {
    await localBridgeFetch(`/api/final-video-logs?${params}`, {
      method: "DELETE",
      headers: { Origin: bridgeOrigin() },
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // The database remains authoritative for normal rows. A stopped Bridge
    // must not make deleting an otherwise valid Result fail.
  }
}

function mediaFilename(row: ResultRow) {
  const direct = (row.metadata as { filename?: unknown } | undefined)?.filename;
  if (typeof direct === "string" && direct) return direct.split("/").pop() || "";
  const url = typeof row.outputUrl === "string" ? row.outputUrl : "";
  if (!url) return "";
  try {
    return decodeURIComponent(url.split("?")[0].split("/").pop() || "");
  } catch {
    return url.split("?")[0].split("/").pop() || "";
  }
}

// Results must show what is ON THIS MACHINE. The Bridge's "log finals" folder is the record of
// the videos this install actually holds, so it decides what survives here.
//
// The database outlives the media: it carries rows from earlier runs and from other machines
// whose files were cleaned up or were never copied across. Measured on this install - 82 result
// rows, but only 25 of their files still existed, while the folder held 30 finished videos. The
// page rendered every row regardless, so most cards were black frames that could never play, and
// the count on the header did not match the folder at all.
//
// So: a database row is kept only when the Bridge reports a file for it, and every logged final
// the database does not already cover is added. A Bridge that cannot be reached returns no list
// at all - then nothing is filtered, because "the Bridge is down" must not read as "you have no
// videos".
function mergeLoggedFinals(databaseRows: ResultRow[], loggedRows: ResultRow[], bridgeReachable: boolean) {
  const onDisk = new Set(loggedRows.map(mediaFilename).filter(Boolean));
  const liveRows = bridgeReachable && onDisk.size > 0
    ? databaseRows.filter((row) => onDisk.has(mediaFilename(row)))
    : databaseRows;

  const knownQueues = new Set(liveRows
    .map((row) => row.queueItemId)
    .filter((value): value is string => typeof value === "string" && value.length > 0));
  const newestMissingByQueue = new Map<string, ResultRow>();
  for (const row of loggedRows) {
    const queueItemId = typeof row.queueItemId === "string" ? row.queueItemId : "";
    const key = queueItemId || String(row.id || "");
    if (!key || (queueItemId && knownQueues.has(queueItemId))) continue;
    const current = newestMissingByQueue.get(key);
    if (!current || String(row.createdAt || "") > String(current.createdAt || "")) newestMissingByQueue.set(key, row);
  }
  return [...liveRows, ...newestMissingByQueue.values()]
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

export async function GET() {
  try {
    // The database is not allowed to take the folder down with it. On a machine where D1 has not
    // been migrated yet - a fresh install, a moved Portable - listResults() throws, and this whole
    // endpoint used to fail with it, so a Results page that had 30 perfectly good videos sitting
    // in "Generated Media\log finals" rendered as empty. The folder is local truth and must
    // still be served when the database cannot be read.
    const [databaseSettled, logged] = await Promise.all([
      listResults().then((rows) => ({ rows, ok: true })).catch(() => ({ rows: [] as ResultRow[], ok: false })),
      listLoggedFinals(),
    ]);
    if (!databaseSettled.ok && !logged.reachable) {
      // Neither source answered - that is a real failure, not an empty library.
      throw new DataError(503, "RESULTS_UNAVAILABLE", "อ่านผลลัพธ์ไม่ได้: ทั้งฐานข้อมูลและ Bridge ไม่ตอบสนอง");
    }
    return apiSuccess({ results: mergeLoggedFinals(databaseSettled.rows, logged.rows, logged.reachable) });
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new DataError(400, "VALIDATION_ERROR", "id is required");
    return apiSuccess({ result: await markResultPosted(id) });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("posted") === "1") {
      const deleted = await deletePostedResults();
      await Promise.all(deleted.deletedQueueItemIds.map((queueItemId) => hideLoggedFinal({ queueItemId })));
      return apiSuccess(deleted);
    }
    const id = url.searchParams.get("id");
    if (!id) throw new DataError(400, "VALIDATION_ERROR", "id is required");
    if (id.startsWith("final_log_")) {
      await hideLoggedFinal({ id });
      return apiSuccess({ deleted: { id, queueItemId: null } });
    }
    const deleted = await deleteResult(id);
    await hideLoggedFinal({ queueItemId: deleted.queueItemId });
    return apiSuccess({ deleted });
  } catch (error) {
    return apiError(error);
  }
}
