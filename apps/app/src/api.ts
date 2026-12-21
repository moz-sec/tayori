import { OpenAPIHono } from "@hono/zod-openapi";
import { swaggerUI } from "@hono/swagger-ui";
import {
  CLEF_THRESHOLD_SQL,
  MAX_INTEREST_LENGTH,
  ARTICLE_SCOPES,
  AUTO_SUMMARY_MODES,
  CURRENT_SCORE_SQL,
  RECOMMENDED_SQL,
  SUMMARY_QUEUE_RESERVATION,
  type AutoSummaryMode,
  DEFAULT_RETENTION_DAYS,
  MAX_AI_NEURONS_PER_DAY,
  MAX_QUEUE_OPERATIONS_PER_DAY,
  SUMMARY_MODEL,
  SUMMARY_NEURON_RESERVATION,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_QUEUED_TIMEOUT_SECONDS,
  normalizeFeedUrl,
} from "@tayori/shared";
import type { QueueMessage } from "@tayori/shared";
import { classifyD1QuotaError, secondsUntilNextUtcDay } from "@tayori/shared/d1-errors";
import { dispatchFetchJob } from "@tayori/shared/fetch-jobs";
import { loadCollectionSchedule } from "@tayori/shared/collection-schedule";
import { collectionSettingsApi } from "./collection-settings-api";
import { canPublishUrl } from "./public-url";
import { authenticate } from "./auth";
import { registerApiOperations } from "./api-docs";
import { apiErrorCategory } from "./api-error-category";

type AppEnv = {
  Bindings: Env;
  Variables: { principal: string };
};

type FolderRow = {
  id: string;
  parent_id: string | null;
  name: string;
  sort_order: number;
  created_at: number;
  unread_count?: number;
};

type SourceRow = {
  id: string;
  folder_id: string | null;
  title: string;
  title_is_custom: number;
  scoring_enabled: number;
  auto_summary: AutoSummaryMode;
  is_public: number;
  site_url: string | null;
  normalized_url: string;
  status: "active" | "archived";
  interval_minutes: number;
  next_fetch_at: number;
  retry_not_before: number | null;
  generation: number;
  last_checked_at: number | null;
  last_success_at: number | null;
  last_error_code: string | null;
  consecutive_failures: number;
  unread_count?: number;
};

type ArticleRow = {
  id: string;
  source_id: string;
  source_title: string;
  title: string;
  url: string;
  author: string | null;
  summary_text: string | null;
  published_at: number | null;
  first_seen_at: number;
  expires_at: number;
  read_at: number | null;
  starred: number;
  read_later: number;
  version: number;
  clef_score: number | null;
  summary_status: SummaryRow["status"] | null;
};

type SummaryRow = {
  status: "queued" | "running" | "done" | "failed";
  summary: string | null;
  model: string | null;
  prompt_version: number | null;
  source_kind: "full" | "partial" | null;
  content_hash: string | null;
  error_code: string | null;
  requested_at: number;
  completed_at: number | null;
  lease_until: number | null;
  article_hash: string | null;
};

class ApiError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413 | 415 | 429 | 503,
    readonly code: string,
  ) {
    super(code);
  }
}

export const api = new OpenAPIHono<AppEnv>().basePath("/api/v1");

// Every API route, including Swagger UI and the OpenAPI document, requires a valid Access JWT.
api.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const auth = await authenticate(c.req.raw, c.env);
  if (!auth.ok) {
    return c.json({ error: { code: auth.code } }, auth.status);
  }
  c.set("principal", auth.principal);

  if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
    const origin = c.req.header("Origin");
    if (!origin || origin !== new URL(c.req.url).origin) {
      return c.json({ error: { code: "ORIGIN_NOT_ALLOWED" } }, 403);
    }
    if (
      c.req.method !== "DELETE" &&
      !c.req.header("Content-Type")?.toLowerCase().startsWith("application/json")
    ) {
      return c.json({ error: { code: "JSON_REQUIRED" } }, 415);
    }
  }
  await next();
});

api.onError((error, c) => {
  const quota = classifyD1QuotaError(error);
  if (quota) {
    console.error({ event: "d1_quota_exceeded", code: quota });
    if (quota === "D1_DAILY_READ_LIMIT" || quota === "D1_DAILY_WRITE_LIMIT")
      c.header("Retry-After", String(secondsUntilNextUtcDay(Date.now())));
    return c.json({ error: { code: quota } }, 503);
  }
  if (error instanceof ApiError) {
    return c.json({ error: { code: error.code } }, error.status);
  }
  const requestId = crypto.randomUUID();
  console.error({ event: "api_error", requestId, category: apiErrorCategory(error) });
  return c.json({ error: { code: "INTERNAL_ERROR", requestId } }, 500);
});

api.get("/health", (c) => c.json({ data: { status: "ok" } }));

api.get("/me", (c) =>
  c.json({ data: { email: c.get("principal"), retentionDays: DEFAULT_RETENTION_DAYS } }),
);

api.route("/settings", collectionSettingsApi);

const readInterestsSql = `SELECT COALESCE((SELECT value FROM app_state WHERE key='interests'), '') AS interests,
  ${CLEF_THRESHOLD_SQL} AS thresholdPercent`;

api.get("/settings/interests", async (c) => {
  return c.json({ data: await c.env.DB.prepare(readInterestsSql).first() });
});

api.put("/settings/interests", async (c) => {
  const body = await readJson(c.req.raw);
  if (typeof body.interests !== "string" || body.interests.length > MAX_INTEREST_LENGTH)
    throw new ApiError(400, "INVALID_INTERESTS");
  const threshold = body.thresholdPercent;
  const save = (key: string, value: string) =>
    c.env.DB.prepare(
      "INSERT INTO app_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(key, value);
  const statements = [save("interests", body.interests.trim())];
  if (threshold !== undefined) {
    if (
      typeof threshold !== "number" ||
      !Number.isInteger(threshold) ||
      threshold < 0 ||
      threshold > 100
    )
      throw new ApiError(400, "INVALID_THRESHOLD");
    statements.push(save("clef_threshold", String(threshold)));
  }
  const result = await c.env.DB.batch([...statements, c.env.DB.prepare(readInterestsSql)]);
  return c.json({ data: result.at(-1)!.results[0] });
});

api.get("/folders", async (c) => {
  const now = unixNow();
  const { results } = await c.env.DB.prepare(
    `SELECT f.id, f.parent_id, f.name, f.sort_order, f.created_at,
       (SELECT COUNT(*) FROM articles a JOIN item_keys k ON k.id = a.id
        JOIN sources s ON s.id = k.source_id
        WHERE s.folder_id IN (WITH RECURSIVE descendants(id) AS (
          SELECT f.id UNION ALL SELECT child.id FROM folders child JOIN descendants d ON child.parent_id=d.id
        ) SELECT id FROM descendants)
        AND a.read_at IS NULL AND (a.expires_at > ? OR a.starred = 1 OR a.read_later = 1)) AS unread_count
     FROM folders f ORDER BY f.sort_order, lower(f.name), f.id`,
  )
    .bind(now)
    .all<FolderRow>();
  return c.json({
    data: (results ?? []).map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      sortOrder: row.sort_order,
      unreadCount: row.unread_count ?? 0,
    })),
  });
});

api.post("/folders", async (c) => {
  const body = await readJson(c.req.raw);
  const name = readName(body.name);
  const parentId = nullableId(body.parentId);
  if (parentId) await requireRow(c.env.DB, "SELECT id FROM folders WHERE id = ?", parentId);
  const existing = await c.env.DB.prepare(
    "SELECT id FROM folders WHERE COALESCE(parent_id, '') = COALESCE(?, '') AND lower(name) = lower(?) LIMIT 1",
  )
    .bind(parentId, name)
    .first<{ id: string }>();
  if (existing) throw new ApiError(409, "FOLDER_ALREADY_EXISTS");
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO folders(id, parent_id, name) VALUES (?, ?, ?)")
    .bind(id, parentId, name)
    .run();
  return c.json({ data: { id, parentId, name, sortOrder: 0 } }, 201);
});

api.patch("/folders/:id", async (c) => {
  const body = await readJson(c.req.raw);
  const id = c.req.param("id");
  const current = await requireRow(
    c.env.DB,
    "SELECT id, parent_id, name, sort_order FROM folders WHERE id = ?",
    id,
  );
  const row = current as { id: string; parent_id: string | null; name: string; sort_order: number };
  const name = body.name === undefined ? row.name : readName(body.name);
  const parentId = body.parentId === undefined ? row.parent_id : nullableId(body.parentId);
  const sortOrder =
    body.sortOrder === undefined ? row.sort_order : readInteger(body.sortOrder, 0, 100_000);
  if (parentId) {
    await requireRow(c.env.DB, "SELECT id FROM folders WHERE id = ?", parentId);
    const cycle = await c.env.DB.prepare(
      `WITH RECURSIVE descendants(id) AS (
         SELECT id FROM folders WHERE parent_id = ?
         UNION ALL SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
       ) SELECT id FROM descendants WHERE id = ? LIMIT 1`,
    )
      .bind(id, parentId)
      .first<{ id: string }>();
    if (parentId === id || cycle) throw new ApiError(409, "FOLDER_CYCLE");
  }
  const conflict = await c.env.DB.prepare(
    "SELECT id FROM folders WHERE id != ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND lower(name) = lower(?) LIMIT 1",
  )
    .bind(id, parentId, name)
    .first<{ id: string }>();
  if (conflict) throw new ApiError(409, "FOLDER_ALREADY_EXISTS");
  await c.env.DB.prepare("UPDATE folders SET parent_id = ?, name = ?, sort_order = ? WHERE id = ?")
    .bind(parentId, name, sortOrder, id)
    .run();
  return c.json({ data: { id, parentId, name, sortOrder } });
});

api.post("/folders/:id/move", async (c) => {
  const body = await readJson(c.req.raw);
  if (body.direction !== "up" && body.direction !== "down")
    throw new ApiError(400, "INVALID_FOLDER_DIRECTION");
  const id = c.req.param("id");
  // Materialize current sibling ranks before updating any row. A single statement prevents partial swaps.
  const { results } = await c.env.DB.prepare(
    `WITH siblings AS MATERIALIZED (
       SELECT id, row_number() OVER (ORDER BY sort_order, lower(name), id) - 1 AS position
       FROM folders WHERE parent_id IS (SELECT parent_id FROM folders WHERE id = ?)
     ), moving AS (
       SELECT position AS old_position,
         min(max(position + ?, 0), (SELECT COUNT(*) - 1 FROM siblings)) AS new_position
       FROM siblings WHERE id = ?
     )
     UPDATE folders SET sort_order = (
       SELECT CASE WHEN position = old_position THEN new_position
         WHEN position = new_position THEN old_position ELSE position END
       FROM siblings CROSS JOIN moving WHERE siblings.id = folders.id
     ) WHERE id IN (SELECT id FROM siblings) AND EXISTS (SELECT 1 FROM moving)
     RETURNING id`,
  )
    .bind(id, body.direction === "up" ? -1 : 1, id)
    .all<{ id: string }>();
  if (!results?.some((row) => row.id === id)) throw new ApiError(404, "FOLDER_NOT_FOUND");
  return c.body(null, 204);
});

api.delete("/folders/:id", async (c) => {
  const id = c.req.param("id");
  const folder = await c.env.DB.prepare("SELECT parent_id FROM folders WHERE id = ?")
    .bind(id)
    .first<{ parent_id: string | null }>();
  if (!folder) throw new ApiError(404, "FOLDER_NOT_FOUND");
  const parentId = folder.parent_id;
  try {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE folders SET parent_id = ? WHERE parent_id = ?").bind(parentId, id),
      c.env.DB.prepare("UPDATE sources SET folder_id = ? WHERE folder_id = ?").bind(parentId, id),
      c.env.DB.prepare("DELETE FROM folders WHERE id = ?").bind(id),
    ]);
  } catch (error) {
    // A failed D1 batch rolls back every move and the deletion together.
    if (
      error instanceof Error &&
      /UNIQUE constraint failed: index ['"]folders_unique_sibling_name['"]/.test(error.message)
    ) {
      throw new ApiError(409, "FOLDER_DELETE_NAME_CONFLICT");
    }
    throw error;
  }
  return c.body(null, 204);
});

api.get("/sources", async (c) => {
  const { results } = await c.env.DB.prepare(
    `WITH unread AS (
       SELECT k.source_id, COUNT(*) AS unread_count
       FROM articles a JOIN item_keys k ON k.id = a.id
       WHERE a.read_at IS NULL AND (a.expires_at > ? OR a.starred = 1 OR a.read_later = 1)
       GROUP BY k.source_id
     )
     SELECT s.id, s.generation, s.scoring_enabled, s.auto_summary, s.is_public, s.folder_id, s.title, s.site_url, s.normalized_url, s.status, s.interval_minutes,
       s.next_fetch_at, s.last_checked_at, s.last_success_at, s.last_error_code, s.consecutive_failures,
       COALESCE(u.unread_count, 0) AS unread_count
     FROM sources s LEFT JOIN unread u ON u.source_id = s.id
     ORDER BY s.status, lower(s.title), s.id`,
  )
    .bind(unixNow())
    .all<SourceRow>();
  return c.json({
    data: (results ?? []).map((row) => ({ ...sourceDto(row), unreadCount: row.unread_count ?? 0 })),
  });
});

api.post("/sources", async (c) => {
  const body = await readJson(c.req.raw);
  const created = await createSource(c.env.DB, body);
  await enqueueInitialFetch(c.env.DB, c.env.JOBS, created.id, created.generation);
  return c.json({ data: sourceDto(created) }, 201);
});

api.post("/sources/import", async (c) => {
  const body = await readJson(c.req.raw);
  if (!Array.isArray(body.sources) || body.sources.length < 1 || body.sources.length > 5) {
    throw new ApiError(400, "IMPORT_BATCH_LIMIT");
  }
  const results: Array<{
    status: "added" | "existing" | "error";
    source?: ReturnType<typeof sourceDto>;
    code?: string;
  }> = [];
  for (let index = 0; index < body.sources.length; index++) {
    try {
      results.push(await importSource(c.env.DB, c.env.JOBS, body.sources[index]));
    } catch (error) {
      const quota = classifyD1QuotaError(error);
      if (quota) {
        console.error({ event: "d1_quota_exceeded", code: quota });
        for (let pending = index; pending < body.sources.length; pending++)
          results.push({ status: "error", code: quota });
        break;
      }
      if (!(error instanceof ApiError)) throw error;
      results.push({ status: "error", code: error.code });
    }
  }
  return c.json({ data: results });
});

/** Applies subscription edits atomically and rejects schedule or generation races. */
api.patch("/sources/:id", async (c) => {
  const id = c.req.param("id");
  const body = await readJson(c.req.raw);
  const current = await c.env.DB.prepare("SELECT * FROM sources WHERE id = ?")
    .bind(id)
    .first<SourceRow>();
  if (!current) throw new ApiError(404, "SOURCE_NOT_FOUND");
  // URL edits must carry the generation seen when editing began, not a fresh server-side read.
  if (body.url !== undefined && body.expectedGeneration === undefined) {
    throw new ApiError(400, "EXPECTED_SOURCE_GENERATION_REQUIRED");
  }
  const expectedGeneration =
    body.expectedGeneration === undefined
      ? current.generation
      : readInteger(body.expectedGeneration, 1, 2_147_483_647);
  if (expectedGeneration !== current.generation) throw new ApiError(409, "SOURCE_VERSION_CONFLICT");
  const folderId = body.folderId === undefined ? current.folder_id : nullableId(body.folderId);
  if (folderId) await requireRow(c.env.DB, "SELECT id FROM folders WHERE id = ?", folderId);
  if (body.status !== undefined) throw new ApiError(400, "INVALID_SOURCE_STATUS");
  if (current.status === "archived") throw new ApiError(400, "USE_ARCHIVE_ENDPOINT");
  const title = body.title === undefined ? current.title : readName(body.title);
  const { scoringEnabled, autoSummary } = readAiSettings(body, current);
  const titleIsCustom = body.title === undefined ? current.title_is_custom : 1;
  const url = body.url === undefined ? current.normalized_url : readFeedUrl(body.url);
  if (body.isPublic !== undefined && typeof body.isPublic !== "boolean")
    throw new ApiError(400, "INVALID_VISIBILITY");
  const isPublic = body.isPublic ?? current.is_public === 1;
  if (body.isPublic === true) {
    // A restored D1 snapshot can reuse a generation for a different feed.
    if (body.url === undefined || !canPublishUrl(url))
      throw new ApiError(400, "INVALID_PUBLIC_FEED");
    if (url !== current.normalized_url) throw new ApiError(409, "SOURCE_VERSION_CONFLICT");
  }
  if (url !== current.normalized_url) {
    const now = unixNow();
    const { storedValue } = await loadCollectionSchedule(c.env.DB);
    const nextFetchAt = now;
    // Invalidate old deliveries together with the URL change so they cannot block the next poll.
    // Existing article keys belong to the source ID and remain valid across a URL correction.
    try {
      const [updated] = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE sources SET folder_id = ?, status = ?, title = ?, title_is_custom = ?,
             scoring_enabled = ?, auto_summary = ?, normalized_url = ?, generation = generation + 1, etag = NULL, last_modified = NULL,
             site_url = NULL, last_checked_at = NULL, last_success_at = NULL,
             consecutive_failures = 0, last_error_code = NULL, last_error_at = NULL,
             retry_not_before = NULL, next_fetch_at = ? WHERE id = ? AND generation = ?
             AND COALESCE((SELECT value FROM app_state WHERE key = 'collection_schedule'), '') = ?`,
        ).bind(
          folderId,
          current.status,
          title,
          titleIsCustom,
          scoringEnabled,
          autoSummary,
          url,
          nextFetchAt,
          id,
          expectedGeneration,
          storedValue,
        ),
        c.env.DB.prepare(
          `UPDATE fetch_jobs SET status = 'failed', lease_until = NULL, completed_at = ?
           WHERE source_id = ? AND generation <= ? AND status IN ('pending', 'sent', 'running')
             AND changes() = 1`,
        ).bind(now, id, current.generation),
      ]);
      if (!updated?.meta.changes) throw new ApiError(409, "SOURCE_VERSION_CONFLICT");
    } catch (error) {
      if (isNormalizedUrlConflict(error)) throw new ApiError(409, "SOURCE_ALREADY_EXISTS");
      throw error;
    }
    await enqueueInitialFetch(c.env.DB, c.env.JOBS, id, current.generation + 1);
  } else {
    const updated = await c.env.DB.prepare(
      "UPDATE sources SET folder_id = ?, status = ?, title = ?, title_is_custom = ?, scoring_enabled = ?, auto_summary = ?, is_public = ?, generation = generation + 1 WHERE id = ? AND generation = ? AND normalized_url = ?",
    )
      .bind(
        folderId,
        current.status,
        title,
        titleIsCustom,
        scoringEnabled,
        autoSummary,
        Number(isPublic),
        id,
        expectedGeneration,
        current.normalized_url,
      )
      .run();
    if (!updated.meta.changes) throw new ApiError(409, "SOURCE_VERSION_CONFLICT");
  }
  const updated = await c.env.DB.prepare("SELECT * FROM sources WHERE id = ?")
    .bind(id)
    .first<SourceRow>();
  return c.json({ data: sourceDto(updated!) });
});

api.delete("/sources/:id", async (c) => {
  const result = await c.env.DB.prepare(
    "UPDATE sources SET status = 'archived', is_public = 0, generation = generation + 1 WHERE id = ? AND status != 'archived'",
  )
    .bind(c.req.param("id"))
    .run();
  if (!result.meta.changes) {
    const exists = await c.env.DB.prepare("SELECT id FROM sources WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!exists) throw new ApiError(404, "SOURCE_NOT_FOUND");
  }
  return c.body(null, 204);
});

api.post("/sources/:id/restore", async (c) => {
  const id = c.req.param("id");
  const now = unixNow();
  const [updated] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE sources SET status = 'active', generation = generation + 1, next_fetch_at = ?,
         retry_not_before = NULL, consecutive_failures = 0, last_error_code = NULL, last_error_at = NULL
       WHERE id = ? AND status = 'archived'`,
    ).bind(now, id),
    c.env.DB.prepare(
      `UPDATE fetch_jobs SET status = 'failed', lease_until = NULL, completed_at = ?
       WHERE source_id = ? AND status IN ('pending', 'sent', 'running') AND changes() = 1`,
    ).bind(now, id),
  ]);
  const source = await c.env.DB.prepare("SELECT * FROM sources WHERE id = ?")
    .bind(id)
    .first<SourceRow>();
  if (!source) throw new ApiError(404, "SOURCE_NOT_FOUND");
  if (updated?.meta.changes) await enqueueInitialFetch(c.env.DB, c.env.JOBS, id, source.generation);
  return c.json({ data: sourceDto(source) });
});

api.get("/subscriptions.opml", async (c) => {
  const folders =
    (
      await c.env.DB.prepare(
        "SELECT id, parent_id, name FROM folders ORDER BY sort_order, lower(name)",
      ).all<{ id: string; parent_id: string | null; name: string }>()
    ).results ?? [];
  const sources =
    (
      await c.env.DB.prepare(
        "SELECT id, folder_id, title, site_url, normalized_url FROM sources WHERE status != 'archived' ORDER BY lower(title)",
      ).all<{
        id: string;
        folder_id: string | null;
        title: string;
        site_url: string | null;
        normalized_url: string;
      }>()
    ).results ?? [];
  const renderFolder = (parentId: string | null): string => {
    const childFolders = folders.filter((folder) => folder.parent_id === parentId);
    const childSources = sources.filter((source) => source.folder_id === parentId);
    const entries = childFolders
      .map(
        (folder) =>
          `<outline text="${xmlEscape(folder.name)}" title="${xmlEscape(folder.name)}">${renderFolder(folder.id)}</outline>`,
      )
      .concat(
        childSources.map(
          (source) =>
            `<outline type="rss" text="${xmlEscape(source.title)}" title="${xmlEscape(source.title)}" xmlUrl="${xmlEscape(source.normalized_url)}"${source.site_url ? ` htmlUrl="${xmlEscape(source.site_url)}"` : ""}/>`,
        ),
      );
    return entries.join("");
  };
  const opml = `<?xml version="1.0" encoding="UTF-8"?><opml version="2.0"><head><title>Tayori subscriptions</title></head><body>${renderFolder(null)}</body></opml>`;
  return c.body(opml, 200, {
    "Content-Type": "application/xml; charset=utf-8",
    "Content-Disposition": 'attachment; filename="tayori-subscriptions.opml"',
  });
});

api.get("/articles", async (c) => {
  const scope = c.req.query("scope") ?? "all";
  if (!ARTICLE_SCOPES.some((item) => item === scope)) throw new ApiError(400, "INVALID_SCOPE");
  const sort = c.req.query("sort") ?? "newest";
  const byScore = sort === "score";
  if (byScore ? scope !== "recommended" : sort !== "newest")
    throw new ApiError(400, "INVALID_SORT");
  const sourceId = optionalId(c.req.query("sourceId"));
  const folderId = optionalId(c.req.query("folderId"));
  const limit =
    c.req.query("limit") === undefined ? 50 : readInteger(Number(c.req.query("limit")), 1, 50);
  const cursor = c.req.query("cursor") ? decodeCursor(c.req.query("cursor")!, byScore) : null;
  const where = ["(a.expires_at > ? OR a.starred = 1 OR a.read_later = 1)"];
  const values: Array<string | number | null> = [unixNow()];
  if (scope === "recommended") where.push(RECOMMENDED_SQL);
  if (scope === "unread") where.push("a.read_at IS NULL");
  if (scope === "read-later") where.push("a.read_later = 1");
  if (scope === "starred") where.push("a.starred = 1");
  if (sourceId) {
    where.push("s.id = ?");
    values.push(sourceId);
  }
  if (folderId) {
    where.push(`s.folder_id IN (WITH RECURSIVE descendants(id) AS (
      SELECT id FROM folders WHERE id = ? UNION ALL
      SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
    ) SELECT id FROM descendants)`);
    values.push(folderId);
  }
  const keys = ["COALESCE(a.published_at, a.first_seen_at)", "a.id"];
  if (byScore) keys.unshift("a.clef_score");
  if (cursor) {
    where.push(`(${keys.join(", ")}) < (${keys.map(() => "?").join(", ")})`);
    if (cursor.score !== undefined) values.push(cursor.score);
    values.push(cursor.at, cursor.id);
  }
  values.push(limit + 1);
  const result = await c.env.DB.prepare(
    `SELECT a.id, s.id AS source_id, s.title AS source_title, a.title, a.url, a.author,
       a.summary_text, a.published_at, a.first_seen_at, a.expires_at, a.read_at,
       a.starred, a.read_later,
       a.version, ${CURRENT_SCORE_SQL} AS clef_score, sm.status AS summary_status
     FROM articles a JOIN item_keys k ON k.id = a.id JOIN sources s ON s.id = k.source_id
     LEFT JOIN article_summaries sm ON sm.article_id = a.id
     WHERE ${where.join(" AND ")}
     ORDER BY ${keys.join(" DESC, ")} DESC LIMIT ?`,
  )
    .bind(...values)
    .all<ArticleRow>();
  const rows = result.results ?? [];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return c.json({
    data: page.map(articleDto),
    nextCursor: hasMore && last ? encodeCursor(last, byScore) : null,
  });
});

api.get("/articles/:id", async (c) => {
  const row = await loadArticle(c.env.DB, c.req.param("id"));
  if (!row) throw new ApiError(404, "ARTICLE_NOT_FOUND");
  return c.json({ data: articleDto(row) });
});

api.patch("/articles/:id", async (c) => {
  const id = c.req.param("id");
  const body = await readJson(c.req.raw);
  const fields: string[] = [];
  const values: Array<string | number | null> = [];
  if (body.read !== undefined) {
    if (typeof body.read !== "boolean") throw new ApiError(400, "INVALID_READ_STATE");
    fields.push("read_at = ?");
    values.push(body.read ? unixNow() : null);
  }
  if (body.starred !== undefined) {
    if (typeof body.starred !== "boolean") throw new ApiError(400, "INVALID_STAR_STATE");
    fields.push("starred = ?");
    values.push(Number(body.starred));
  }
  if (body.readLater !== undefined) {
    if (typeof body.readLater !== "boolean") throw new ApiError(400, "INVALID_SAVE_STATE");
    fields.push("read_later = ?");
    values.push(Number(body.readLater));
  }
  if (!fields.length) throw new ApiError(400, "NO_ARTICLE_CHANGES");
  const expectedVersion =
    body.expectedVersion === undefined ? null : readInteger(body.expectedVersion, 1, 2_147_483_647);
  values.push(id);
  let versionFilter = "";
  if (expectedVersion !== null) {
    versionFilter = " AND version = ?";
    values.push(expectedVersion);
  }
  const update = await c.env.DB.prepare(
    `UPDATE articles SET ${fields.join(", ")}, version = version + 1, updated_at = unixepoch()
     WHERE id = ?${versionFilter}`,
  )
    .bind(...values)
    .run();
  if (!update.meta.changes) {
    const exists = await loadArticle(c.env.DB, id);
    if (!exists) throw new ApiError(404, "ARTICLE_NOT_FOUND");
    throw new ApiError(409, "VERSION_CONFLICT");
  }
  const row = await loadArticle(c.env.DB, id);
  return c.json({ data: articleDto(row!) });
});

api.get("/articles/:id/summary", async (c) => {
  const id = c.req.param("id");
  if (!(await loadArticle(c.env.DB, id))) throw new ApiError(404, "ARTICLE_NOT_FOUND");
  const row = await loadSummary(c.env.DB, id);
  return c.json({ data: row ? summaryDto(row) : null });
});

/** Requests a summary; an in-flight request is returned as is, a finished one is regenerated. */
api.post("/articles/:id/summary", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  if (!(await loadArticle(db, id))) throw new ApiError(404, "ARTICLE_NOT_FOUND");
  const now = unixNow();
  const onlyMissing = c.req.query("onlyMissing") === "true";
  const current = await loadSummary(db, id);
  if (onlyMissing && current) return c.json({ data: summaryDto(current), skipped: true });
  if (current && summaryInFlight(current, now)) return c.json({ data: summaryDto(current) }, 200);

  const paused = await db
    .prepare("SELECT value FROM app_state WHERE key = 'ai_paused_until'")
    .first<{ value: string }>();
  if (paused && Number(paused.value) > now) {
    c.header("Retry-After", String(Number(paused.value) - now));
    throw new ApiError(429, "AI_DAILY_LIMIT");
  }

  const day = new Date(now * 1000).toISOString().slice(0, 10);
  const reserved = await db
    .prepare(
      `INSERT INTO daily_usage(day_utc, reserved_queue_ops, reserved_ai_neurons) VALUES (?, ?, ?)
       ON CONFLICT(day_utc) DO UPDATE SET
         reserved_queue_ops = daily_usage.reserved_queue_ops + excluded.reserved_queue_ops,
         reserved_ai_neurons = daily_usage.reserved_ai_neurons + excluded.reserved_ai_neurons
       WHERE daily_usage.reserved_queue_ops + excluded.reserved_queue_ops <= ?
         AND daily_usage.reserved_ai_neurons + excluded.reserved_ai_neurons <= ?
       RETURNING day_utc`,
    )
    .bind(
      day,
      SUMMARY_QUEUE_RESERVATION,
      SUMMARY_NEURON_RESERVATION,
      MAX_QUEUE_OPERATIONS_PER_DAY,
      MAX_AI_NEURONS_PER_DAY,
    )
    .first<{ day_utc: string }>();
  if (!reserved) {
    const usage = await db
      .prepare("SELECT reserved_ai_neurons FROM daily_usage WHERE day_utc = ?")
      .bind(day)
      .first<{ reserved_ai_neurons: number }>();
    c.header("Retry-After", String(secondsUntilNextUtcDay(Date.now())));
    const aiFull =
      (usage?.reserved_ai_neurons ?? 0) + SUMMARY_NEURON_RESERVATION > MAX_AI_NEURONS_PER_DAY;
    throw new ApiError(429, aiFull ? "AI_DAILY_LIMIT" : "QUEUE_DAILY_LIMIT");
  }

  // Retry concurrent failures, but regenerate only the completed result seen before reserving.
  const claimed = await db
    .prepare(
      `INSERT INTO article_summaries(article_id, status, requested_at) VALUES (?, 'queued', ?)
       ON CONFLICT(article_id) DO UPDATE SET status = 'queued', error_code = NULL, lease_until = NULL,
         requested_at = excluded.requested_at, completed_at = NULL, auto_content_hash = NULL, auto_generation = NULL
       WHERE ? = 0 AND (article_summaries.status = 'failed'
          OR (article_summaries.status = 'done' AND article_summaries.requested_at = ?)
          OR (article_summaries.status = 'running' AND article_summaries.lease_until <= ?)
          OR (article_summaries.status = 'queued' AND article_summaries.requested_at <= ?))
       RETURNING article_id`,
    )
    .bind(
      id,
      now,
      Number(onlyMissing),
      current?.status === "done" ? current.requested_at : null,
      now,
      now - SUMMARY_QUEUED_TIMEOUT_SECONDS,
    )
    .first<{ article_id: string }>();
  if (!claimed) {
    await releaseSummaryBudget(db, day).run();
    const latest = await loadSummary(db, id);
    return c.json({ data: latest ? summaryDto(latest) : null, skipped: true }, 200);
  }

  try {
    await c.env.JOBS.send({ schemaVersion: 1, type: "summarize", articleId: id, requestedAt: now });
  } catch {
    await db.batch([
      db
        .prepare(
          "UPDATE article_summaries SET status = 'failed', error_code = 'QUEUE_SEND_FAILED', completed_at = ? WHERE article_id = ?",
        )
        .bind(now, id),
      releaseSummaryBudget(db, day),
    ]);
    console.error({ event: "summary_dispatch", outcome: "failed", errorCode: "QUEUE_SEND_FAILED" });
    throw new ApiError(503, "QUEUE_SEND_FAILED");
  }
  const row = await loadSummary(db, id);
  return c.json({ data: summaryDto(row!) }, 202);
});

api.post("/articles/read", async (c) => {
  const body = await readJson(c.req.raw);
  if (
    !Array.isArray(body.articleIds) ||
    body.articleIds.length > 50 ||
    typeof body.read !== "boolean"
  ) {
    throw new ApiError(400, "INVALID_BULK_READ");
  }
  const ids = [...new Set(body.articleIds.map((id) => readId(id)))];
  const at = body.read ? unixNow() : null;
  const results = await c.env.DB.batch(
    ids.map((id) =>
      c.env.DB.prepare(
        "UPDATE articles SET read_at = ?, version = version + 1, updated_at = unixepoch() WHERE id = ?",
      ).bind(at, id),
    ),
  );
  return c.json({
    data: {
      updated: results.reduce((total, result) => total + result.meta.changes, 0),
      requested: ids.length,
    },
  });
});

api.get("/status", async (c) => {
  const [tick, failures, active, operations] = await Promise.all([
    c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'last_tick'").first<{
      value: string;
    }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sources WHERE status = 'active' AND consecutive_failures > 0",
    ).first<{ count: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM sources WHERE status = 'active'").first<{
      count: number;
    }>(),
    c.env.DB.prepare(`SELECT
      (SELECT MAX(last_success_at) FROM sources WHERE status = 'active') AS last_success,
      (SELECT MAX(consecutive_failures) FROM sources WHERE status = 'active') AS max_failures,
      (SELECT MIN(created_at) FROM fetch_jobs WHERE status IN ('pending','sent','running')) AS oldest_job,
      (SELECT reserved_queue_ops FROM daily_usage WHERE day_utc = ?) AS reserved_queue_ops`)
      .bind(new Date().toISOString().slice(0, 10))
      .first<{
        last_success: number | null;
        max_failures: number | null;
        oldest_job: number | null;
        reserved_queue_ops: number | null;
      }>(),
  ]);
  return c.json({
    data: {
      lastTickAt: tick ? new Date(Number(tick.value) * 1000).toISOString() : null,
      activeSources: active?.count ?? 0,
      failingSources: failures?.count ?? 0,
      lastSuccessAt:
        operations?.last_success == null
          ? null
          : new Date(operations.last_success * 1000).toISOString(),
      oldestPendingAt:
        operations?.oldest_job == null
          ? null
          : new Date(operations.oldest_job * 1000).toISOString(),
      maxConsecutiveFailures: operations?.max_failures ?? 0,
      queueBudgetStopped: (operations?.reserved_queue_ops ?? 0) > MAX_QUEUE_OPERATIONS_PER_DAY - 4,
    },
  });
});

registerApiOperations(api.openAPIRegistry);

api.doc("/openapi.json", {
  openapi: "3.1.0",
  info: {
    title: "Tayori API",
    version: "1.0.0",
    description:
      "Tayori の記事・購読先・フォルダ・ボードAPIです。" +
      "全エンドポイントでCloudflare Access認証が必要です。JSON時刻はISO 8601 UTCです。",
  },
  servers: [{ url: "/api/v1" }],
});

api.get("/docs", swaggerUI({ url: "/api/v1/openapi.json" }));

function readAiSettings(body: Record<string, unknown>, current?: SourceRow) {
  const enabled =
    body.scoringEnabled === undefined
      ? current
        ? Boolean(current.scoring_enabled)
        : true
      : body.scoringEnabled;
  if (typeof enabled !== "boolean" || "recommendationMode" in body)
    throw new ApiError(400, "INVALID_SCORING_ENABLED");
  const previous = current?.auto_summary ?? "recommended";
  const autoSummary =
    body.autoSummary === undefined
      ? !enabled && previous === "recommended"
        ? "off"
        : previous
      : body.autoSummary;
  if (
    !AUTO_SUMMARY_MODES.some((mode) => mode === autoSummary) ||
    (!enabled && autoSummary === "recommended")
  )
    throw new ApiError(400, "INVALID_AUTO_SUMMARY");
  return { scoringEnabled: Number(enabled), autoSummary };
}

/** Validates a new subscription and retains existing reading state through a stable source ID. */
async function createSource(db: D1Database, input: unknown): Promise<SourceRow> {
  const body = asRecord(input);
  const { scoringEnabled, autoSummary } = readAiSettings(body);
  const url = readFeedUrl(body.url);
  const folderId = body.folderId === undefined ? null : nullableId(body.folderId);
  if (folderId) await requireRow(db, "SELECT id FROM folders WHERE id = ?", folderId);
  const title =
    body.title === undefined || body.title === "" ? new URL(url).hostname : readName(body.title);
  const titleIsCustom = body.title === undefined || body.title === "" ? 0 : 1;
  const siteUrl = body.siteUrl === undefined ? null : readOptionalHttpUrl(body.siteUrl);
  const id = crypto.randomUUID();
  try {
    await db
      .prepare(
        "INSERT INTO sources(id, kind, normalized_url, folder_id, title, title_is_custom, site_url, status, interval_minutes, next_fetch_at, scoring_enabled, auto_summary) VALUES (?, 'rss', ?, ?, ?, ?, ?, 'active', 60, unixepoch(), ?, ?)",
      )
      .bind(id, url, folderId, title, titleIsCustom, siteUrl, scoringEnabled, autoSummary)
      .run();
  } catch (error) {
    if (isNormalizedUrlConflict(error)) throw new ApiError(409, "SOURCE_ALREADY_EXISTS");
    throw error;
  }
  const result = await db.prepare("SELECT * FROM sources WHERE id = ?").bind(id).first<SourceRow>();
  return result!;
}

/** Resolves one import item, allowing quota failures from duplicate lookup to reach the batch. */
async function importSource(db: D1Database, jobs: Queue<QueueMessage>, input: unknown) {
  try {
    const created = await createSource(db, input);
    await enqueueInitialFetch(db, jobs, created.id, created.generation);
    return { status: "added" as const, source: sourceDto(created) };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "SOURCE_ALREADY_EXISTS") throw error;
    const url = normalizeFeedUrl(String(asRecord(input).url ?? ""));
    const existing = await db
      .prepare("SELECT * FROM sources WHERE normalized_url = ?")
      .bind(url)
      .first<SourceRow>();
    return { status: "existing" as const, ...(existing ? { source: sourceDto(existing) } : {}) };
  }
}

/** Uses identical URL validation and normalization for registration and correction. */
function readFeedUrl(input: unknown): string {
  if (typeof input !== "string" || input.length > 2048) throw new ApiError(400, "INVALID_FEED_URL");
  try {
    return normalizeFeedUrl(input);
  } catch {
    throw new ApiError(400, "INVALID_FEED_URL");
  }
}

/** Persists an initial fetch job before sending it so the hourly tick can recover a failed send. */
async function enqueueInitialFetch(
  db: D1Database,
  jobs: Queue<QueueMessage>,
  sourceId: string,
  generation: number,
): Promise<void> {
  const now = unixNow();
  const jobId = crypto.randomUUID();
  try {
    const inserted = await db
      .prepare(
        `INSERT INTO fetch_jobs(id, source_id, generation, status, created_at)
       SELECT ?, id, generation, 'pending', ? FROM sources
       WHERE id = ? AND status = 'active' AND generation = ?
         AND NOT EXISTS (
           SELECT 1 FROM fetch_jobs j WHERE j.source_id = sources.id
             AND j.status IN ('pending', 'sent', 'running')
         )
       ON CONFLICT DO NOTHING`,
      )
      .bind(jobId, now, sourceId, generation)
      .run();
    if (!inserted.meta.changes) return;
    await dispatchFetchJob(db, jobs, jobId, now);
  } catch (error) {
    // The source remains due for the hourly Collector tick even if initial queueing fails.
    const quota = classifyD1QuotaError(error);
    if (quota) {
      console.error({ event: "d1_quota_exceeded", code: quota });
      return;
    }
    console.error({ event: "initial_feed_fetch_enqueue_failed" });
  }
}

function isNormalizedUrlConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/UNIQUE constraint failed:\s*sources\.normalized_url/i.test(error.message)) return true;
  return isNormalizedUrlConflict(error.cause);
}

async function loadArticle(db: D1Database, id: string): Promise<ArticleRow | null> {
  return await db
    .prepare(
      `SELECT a.id, s.id AS source_id, s.title AS source_title, a.title, a.url, a.author,
       a.summary_text, a.published_at, a.first_seen_at, a.expires_at, a.read_at,
       a.starred, a.read_later,
       a.version, ${CURRENT_SCORE_SQL} AS clef_score, sm.status AS summary_status
     FROM articles a JOIN item_keys k ON k.id = a.id JOIN sources s ON s.id = k.source_id
     LEFT JOIN article_summaries sm ON sm.article_id = a.id
     WHERE a.id = ? AND (a.expires_at > ? OR a.starred = 1 OR a.read_later = 1)`,
    )
    .bind(id, unixNow())
    .first<ArticleRow>();
}

function articleDto(row: ArticleRow) {
  const saved = Boolean(row.read_later || row.starred);
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceTitle: row.source_title,
    title: row.title,
    url: row.url,
    author: row.author,
    summary: row.summary_text,
    publishedAt: row.published_at ? new Date(row.published_at * 1000).toISOString() : null,
    firstSeenAt: new Date(row.first_seen_at * 1000).toISOString(),
    expiresAt: new Date(row.expires_at * 1000).toISOString(),
    read: row.read_at !== null,
    readAt: row.read_at ? new Date(row.read_at * 1000).toISOString() : null,
    starred: Boolean(row.starred),
    readLater: Boolean(row.read_later),
    saved,
    version: row.version,
    clefScore: row.clef_score ?? null,
    summaryStatus: row.summary_status ?? null,
  };
}

function summaryDto(row: SummaryRow) {
  // A kept summary (including one whose regeneration is pending or failed) is stale
  // when the article, model or instructions changed after it was generated.
  const stale =
    row.summary !== null &&
    (row.content_hash !== row.article_hash ||
      row.model !== SUMMARY_MODEL ||
      row.prompt_version !== SUMMARY_PROMPT_VERSION);
  return {
    status: row.status,
    summary: row.summary,
    sourceKind: row.source_kind,
    errorCode: row.error_code,
    stale,
    requestedAt: new Date(row.requested_at * 1000).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at * 1000).toISOString() : null,
  };
}

async function loadSummary(db: D1Database, articleId: string): Promise<SummaryRow | null> {
  return await db
    .prepare(
      `SELECT sm.status, sm.summary, sm.model, sm.prompt_version, sm.source_kind, sm.content_hash,
         sm.error_code, sm.requested_at, sm.completed_at, sm.lease_until, a.content_hash AS article_hash
       FROM article_summaries sm JOIN articles a ON a.id = sm.article_id
       WHERE sm.article_id = ?`,
    )
    .bind(articleId)
    .first<SummaryRow>();
}

/**
 * Whether a consumer may still be working on the summary. A running one past its lease,
 * or a queued one nobody picked up in time, is lost and can be requested again
 * without waiting for the hourly tick to mark it TIMEOUT.
 */
function summaryInFlight(row: SummaryRow, now: number): boolean {
  if (row.status === "running") return row.lease_until === null || row.lease_until > now;
  if (row.status === "queued") return row.requested_at > now - SUMMARY_QUEUED_TIMEOUT_SECONDS;
  return false;
}

/** Returns Queue and AI budget taken by a summary request that will not run. */
function releaseSummaryBudget(db: D1Database, day: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE daily_usage SET reserved_queue_ops = MAX(0, reserved_queue_ops - ?),
         reserved_ai_neurons = MAX(0, reserved_ai_neurons - ?)
       WHERE day_utc = ?`,
    )
    .bind(SUMMARY_QUEUE_RESERVATION, SUMMARY_NEURON_RESERVATION, day);
}

/** Exposes the configuration generation so clients can detect edits made after opening a dialog. */
function sourceDto(row: SourceRow) {
  return {
    id: row.id,
    generation: row.generation,
    scoringEnabled: Boolean(row.scoring_enabled),
    autoSummary: row.auto_summary,
    isPublic: row.is_public === 1,
    folderId: row.folder_id,
    title: row.title,
    siteUrl: row.site_url,
    url: row.normalized_url,
    status: row.status,
    intervalMinutes: row.interval_minutes,
    nextFetchAt: new Date(row.next_fetch_at * 1000).toISOString(),
    lastCheckedAt: row.last_checked_at ? new Date(row.last_checked_at * 1000).toISOString() : null,
    lastSuccessAt: row.last_success_at ? new Date(row.last_success_at * 1000).toISOString() : null,
    errorCode: row.last_error_code,
    consecutiveFailures: row.consecutive_failures,
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > 32_768) throw new ApiError(413, "REQUEST_TOO_LARGE");
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 32_768) {
      await reader.cancel();
      throw new ApiError(413, "REQUEST_TOO_LARGE");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return asRecord(parsed);
  } catch {
    throw new ApiError(400, "INVALID_JSON");
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readName(value: unknown): string {
  if (typeof value !== "string") throw new ApiError(400, "INVALID_NAME");
  const name = value.trim();
  if (!name || [...name].length > 100) throw new ApiError(400, "INVALID_NAME");
  return name;
}

function readOptionalHttpUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new ApiError(400, "INVALID_SITE_URL");
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    throw new ApiError(400, "INVALID_SITE_URL");
  }
}

function readInteger(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ApiError(400, "INVALID_INTEGER");
  }
  return value;
}

function readId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9:_-]{1,100}$/.test(value))
    throw new ApiError(400, "INVALID_ID");
  return value;
}

function nullableId(value: unknown): string | null {
  return value === null || value === "" ? null : readId(value);
}

function optionalId(value: string | undefined): string | null {
  return value === undefined || value === "" ? null : readId(value);
}

async function requireRow(
  db: D1Database,
  sql: string,
  value: string,
  notFoundCode = "NOT_FOUND",
): Promise<unknown> {
  const row = await db.prepare(sql).bind(value).first();
  if (!row) throw new ApiError(404, notFoundCode);
  return row;
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

function encodeCursor(row: ArticleRow, byScore: boolean): string {
  const payload = JSON.stringify({
    at: row.published_at ?? row.first_seen_at,
    id: row.id,
    score: byScore ? row.clef_score : undefined,
  });
  return btoa(String.fromCharCode(...new TextEncoder().encode(payload)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeCursor(value: string, byScore: boolean) {
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new ApiError(400, "INVALID_CURSOR");
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const payload = asRecord(JSON.parse(new TextDecoder().decode(bytes)));
    const score = payload.score;
    if (
      byScore !== (score !== undefined) ||
      (score !== undefined && (typeof score !== "number" || score < 0 || score > 1))
    )
      throw new ApiError(400, "INVALID_CURSOR");
    return {
      score,
      at: readInteger(payload.at, -8_640_000_000_000, 8_640_000_000_000),
      id: readId(payload.id),
    };
  } catch {
    throw new ApiError(400, "INVALID_CURSOR");
  }
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
