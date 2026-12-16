import { Hono } from "hono";
import { CLEF_THRESHOLD_SQL, DEFAULT_RETENTION_DAYS } from "@tayori/shared";
import { canPublishUrl } from "./public-url";
import type { PublicArticle, PublicNavigation, PublicPage } from "./public-types";

const app = new Hono<{ Bindings: { DB: D1Database; PUBLIC_READS: Pick<RateLimit, "limit"> } }>();
export default app;

app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (c.req.method !== "GET") return c.json({ error: "METHOD_NOT_ALLOWED" }, 405);
  // Share the budget across filters and article IDs, without storing visitor identifiers.
  const { success } = await c.env.PUBLIC_READS.limit({ key: "public" });
  if (!success) {
    c.header("Retry-After", "60");
    return c.json({ error: "RATE_LIMITED" }, 429);
  }
  await next();
});
app.onError((_, c) => c.json({ error: "UNAVAILABLE" }, 503));

const visible = `s.is_public = 1 AND s.status = 'active'
  AND s.normalized_url NOT GLOB '*[?@#]*'`;

// A publisher may embed the private feed URL in a title or generated text.
const hasLink = (value: string) => /https?:\/\//i.test(value);

app.get("/api/public/navigation", async (c) => {
  const { results } = await c.env.DB.prepare(`
    WITH RECURSIVE active AS (
      SELECT s.id, s.title, s.folder_id FROM sources s WHERE ${visible}
    ), ancestors(id) AS (
      SELECT folder_id FROM active WHERE folder_id IS NOT NULL
      UNION SELECT f.parent_id FROM folders f JOIN ancestors a ON f.id=a.id WHERE f.parent_id IS NOT NULL
    )
    SELECT 'source' AS kind, id, title AS name, folder_id AS parentId FROM active
    UNION ALL
    SELECT 'folder', f.id, f.name, f.parent_id FROM folders f JOIN ancestors a ON f.id=a.id
    ORDER BY name,id`).all<{ kind: string; id: string; name: string; parentId: string | null }>();
  const data: PublicNavigation = { folders: [], sources: [] };
  for (const { kind, id, name, parentId } of results) {
    if (kind === "source")
      data.sources.push({ id, title: hasLink(name) ? "購読先" : name, folderId: parentId });
    else data.folders.push({ id, name: hasLink(name) ? "フォルダ" : name, parentId });
  }
  return c.json(data);
});

type Row = Omit<PublicArticle, "publishedAt"> & { publishedAt: number | null; sortTime: number };
// item_keys outlive articles. Bound the per-source index scan to the retention window.
const columns = `SELECT a.id, a.title, a.url, s.title AS sourceTitle, a.published_at AS publishedAt,
  COALESCE(a.published_at,a.first_seen_at) AS sortTime, a.clef_score AS clefScore, sm.summary
  FROM articles a JOIN item_keys k ON k.id=a.id JOIN sources s ON s.id=k.source_id
  LEFT JOIN article_summaries sm ON sm.article_id=a.id AND sm.status='done' AND sm.content_hash IS a.content_hash
  WHERE ${visible} AND k.first_seen_at > unixepoch() - ${DEFAULT_RETENTION_DAYS * 86400}
    AND a.expires_at > unixepoch() AND a.first_seen_at > s.url_changed_at
    AND a.url NOT GLOB '*[?@#]*' AND (a.url LIKE 'https://%' OR a.url LIKE 'http://%')`;

function toPublicArticle({
  id,
  title,
  url,
  sourceTitle,
  publishedAt,
  clefScore,
  summary,
}: Row): PublicArticle | null {
  if (!canPublishUrl(url) || hasLink(title)) return null;
  return {
    id,
    title,
    url,
    sourceTitle: hasLink(sourceTitle) ? "購読先" : sourceTitle,
    publishedAt: publishedAt === null ? null : new Date(publishedAt * 1000).toISOString(),
    clefScore,
    summary: summary && !hasLink(summary) ? summary : null,
  };
}

app.get("/api/public/articles/:id", async (c) => {
  const row = await c.env.DB.prepare(columns + " AND a.id=?")
    .bind(c.req.param("id"))
    .first<Row>();
  const data = row && toPublicArticle(row);
  return data ? c.json({ data }) : c.json({ error: "NOT_FOUND" }, 404);
});

app.get("/api/public/articles", async (c) => {
  const { scope = "all", limit = "30", cursor, sourceId, folderId } = c.req.query();
  const pageSize = Number(limit);
  const position = cursor?.match(/^(-?\d{1,13}):([\w-]{1,128})$/);
  if (
    !["all", "recommended"].includes(scope) ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50 ||
    (cursor !== undefined &&
      (!position || !Number.isFinite(new Date(Number(position[1]) * 1000).getTime()))) ||
    [sourceId, folderId].some((id) => id !== undefined && !/^[\w-]{1,128}$/.test(id))
  )
    return c.json({ error: "INVALID_QUERY" }, 400);
  const params: (string | number)[] = [];
  let sql = columns;
  if (scope === "recommended")
    sql += ` AND (s.recommendation_mode='all' OR
    COALESCE(a.clef_score >= ${CLEF_THRESHOLD_SQL}/100.0, a.recommendation='selected'))`;
  if (sourceId) {
    sql += " AND s.id=?";
    params.push(sourceId);
  }
  if (folderId) {
    sql += ` AND s.folder_id IN (WITH RECURSIVE tree(id) AS (
      SELECT id FROM folders WHERE id=? UNION SELECT f.id FROM folders f JOIN tree t ON f.parent_id=t.id
    ) SELECT id FROM tree)`;
    params.push(folderId);
  }
  if (position) {
    sql += " AND (COALESCE(a.published_at,a.first_seen_at),a.id) < (?,?)";
    params.push(Number(position[1]), position[2]);
  }
  const { results } = await c.env.DB.prepare(sql + " ORDER BY sortTime DESC,a.id DESC LIMIT ?")
    .bind(...params, pageSize + 1)
    .all<Row>();
  const page = results.slice(0, pageSize);
  const last = page.at(-1);
  return c.json({
    data: page.map(toPublicArticle).filter((item) => item !== null),
    nextCursor: results.length > pageSize && last ? `${last.sortTime}:${last.id}` : null,
  } satisfies PublicPage);
});
