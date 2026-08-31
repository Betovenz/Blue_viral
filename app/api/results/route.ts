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

async function listLoggedFinals(): Promise<ResultRow[]> {
  try {
    const response = await localBridgeFetch("/api/final-video-logs", {
      cache: "no-store",
      headers: { Origin: bridgeOrigin() },
      signal: AbortSignal.timeout(3_000),
    });
    const payload = await response.json() as { ok?: boolean; data?: { results?: ResultRow[] } };
    return response.ok && payload.ok ? payload.data?.results || [] : [];
  } catch {
    return [];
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

function mergeLoggedFinals(databaseRows: ResultRow[], loggedRows: ResultRow[]) {
  const knownQueues = new Set(databaseRows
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
  return [...databaseRows, ...newestMissingByQueue.values()]
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

export async function GET() {
  try {
    const [databaseRows, loggedRows] = await Promise.all([listResults(), listLoggedFinals()]);
    return apiSuccess({ results: mergeLoggedFinals(databaseRows, loggedRows) });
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
