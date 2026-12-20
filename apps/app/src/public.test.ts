import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach } from "vitest";
import { sqliteD1 } from "../../collector/src/test/sqlite-d1";
import { api } from "./api";
import worker from "./index";
import publicApi from "./public";

function setup() {
  const db = sqliteD1();
  db.sqlite.exec(`
    INSERT INTO app_state(key,value) VALUES ('interests','テスト');
    INSERT INTO folders(id,name,parent_id) VALUES ('root','親',NULL),('child','子','root'),('hidden','秘密',NULL);
    INSERT INTO sources(id,title,normalized_url,folder_id) VALUES
      ('public','購読先','https://example.org/feed','child'),
      ('private','秘密','https://example.org/?token=secret','hidden');
    INSERT INTO item_keys(id,source_id,key_hash,first_seen_at) VALUES
      ('a','public','a',1),('b','public','b',1),('c','private','c',1),('d','public','d',1),('e','public','e',1);
    UPDATE item_keys SET first_seen_at=unixepoch()-10;
    INSERT INTO articles(id,title,url,summary_text,first_seen_at,expires_at,read_at,starred,read_later,clef_score) VALUES
      ('a','記事','https://example.org/article','秘密',1,unixepoch()+60,2,1,1,0.71),
      ('b','記事2','https://example.org/b','秘密',1,unixepoch()+60,NULL,0,0,0.3),
      ('c','秘密','https://example.org/c',NULL,2,unixepoch()+60,NULL,0,0,1),
      ('d','保存期限切れ','https://example.org/d',NULL,2,3,2,1,1,1),
      ('e','秘密','https://example.org/post?token=secret',NULL,2,unixepoch()+60,NULL,0,0,1);
    INSERT INTO article_summaries(article_id,status,summary,requested_at) VALUES
      ('a','done','生成済み',1),('b','failed','秘密',1),('c','done','秘密',1);
  `);
  const env = { DB: db.binding, PUBLIC_READS: { limit: async () => ({ success: true }) } };
  const get = (path: string, method = "GET") =>
    publicApi.request("https://tayori.moz-sec.com/api/public/" + path, { method }, env);
  const read = async (path: string) => (await get(path)).json();
  const patch = (body: unknown, id = "public") =>
    api.request(
      "http://localhost/api/v1/sources/" + id,
      {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { DB: db.binding } as Env,
    );
  return { db, get, read, patch };
}
describe("public reader", () => {
  let fixture: ReturnType<typeof setup>;
  afterEach(() => fixture.db.sqlite.close());
  it("publishes only opted-in branches and live articles without any writes", async () => {
    const { db, get, read, patch } = (fixture = setup());
    expect(await read("navigation")).toEqual({ folders: [], sources: [] });
    expect((await patch({ isPublic: 1 })).status).toBe(400);
    expect(
      (
        await patch(
          { isPublic: true, url: "https://example.org/?token=secret", expectedGeneration: 1 },
          "private",
        )
      ).status,
    ).toBe(400);
    expect(
      (await patch({ isPublic: true, expectedGeneration: 1, url: "https://example.org/feed" }))
        .status,
    ).toBe(200);
    db.sqlite.exec("PRAGMA query_only=ON");
    expect(await read("navigation")).toEqual({
      folders: expect.arrayContaining([
        { id: "child", name: "子", parentId: "root" },
        { id: "root", name: "親", parentId: null },
      ]),
      sources: [{ id: "public", title: "購読先", folderId: "child" }],
    });
    expect((await read("navigation")).folders).toHaveLength(2);
    const expected = {
      id: "a",
      sourceTitle: "購読先",
      title: "記事",
      url: "https://example.org/article",
      publishedAt: null,
      clefScore: 0.71,
      summary: "生成済み",
    };
    expect((await read("articles/a")).data).toEqual(expected);
    for (const id of ["c", "d", "e", "unknown"])
      expect((await get("articles/" + id)).status).toBe(404);
    for (const query of ["sourceId=private", "folderId=hidden", "sourceId=unknown"])
      expect(await read("articles?" + query)).toEqual({ data: [], nextCursor: null });
    const page = await read("articles?folderId=root&limit=1");
    expect(page.data).toEqual([
      {
        ...expected,
        id: "b",
        title: "記事2",
        url: "https://example.org/b",
        clefScore: 0.3,
        summary: null,
      },
    ]);
    expect(await read("articles?cursor=" + page.nextCursor)).toEqual({
      data: [expected],
      nextCursor: null,
    });
    db.sqlite.exec("PRAGMA query_only=OFF");
    expect((await patch({ scoringEnabled: true })).status).toBe(200);
    expect((await read("articles?scope=recommended")).data).toEqual([expected]);
    db.sqlite.exec("UPDATE articles SET score_revision = 99 WHERE id='a'");
    expect((await read("articles?scope=recommended")).data).toEqual([]);
    expect((await read("articles/a")).data.clefScore).toBeNull();
    expect((await patch({ isPublic: false })).status).toBe(200);
    expect((await get("articles/a")).status).toBe(404);
    expect((await read("articles?cursor=" + page.nextCursor)).data).toEqual([]);
    expect(await read("navigation")).toEqual({ folders: [], sources: [] });
  });
  it("revokes restored approvals and rejects a stale URL even when generations match", async () => {
    const { db, read, patch } = (fixture = setup());
    db.sqlite.exec("UPDATE sources SET is_public=1 WHERE id='public'");
    db.sqlite.exec(
      readFileSync(new URL("../../../scripts/restore-d1-safety.sql", import.meta.url), "utf8"),
    );
    expect((await read("navigation")).sources).toEqual([]);
    const approve = { isPublic: true, expectedGeneration: 2 };
    expect((await patch(approve)).status).toBe(400);
    expect((await patch({ ...approve, url: "https://example.org/other" })).status).toBe(409);
    expect((await read("navigation")).sources).toEqual([]);
    expect((await patch({ ...approve, url: "https://example.org/feed" })).status).toBe(200);
    expect((await read("navigation")).sources).toHaveLength(1);
  });

  it("keeps a subscription private after an older app archives and reactivates it", async () => {
    const { db, read } = (fixture = setup());
    db.sqlite.exec(`
      UPDATE sources SET is_public=1 WHERE id='public';
      UPDATE sources SET status='archived' WHERE id='public';
      UPDATE sources SET status='active' WHERE id='public';
    `);
    expect((await read("navigation")).sources).toEqual([]);
  });

  it("accepts the cursor returned for a 13-digit publication timestamp", async () => {
    const { db, get, read, patch } = (fixture = setup());
    expect(
      (await patch({ isPublic: true, expectedGeneration: 1, url: "https://example.org/feed" }))
        .status,
    ).toBe(200);
    const seconds = Date.parse("+033659-01-01T00:00:00Z") / 1000;
    db.sqlite.prepare("UPDATE articles SET published_at=? WHERE id='a'").run(seconds);
    const first = await read("articles?limit=1");
    expect(first.nextCursor).toBe(`${seconds}:a`);
    const next = await read("articles?limit=1&cursor=" + first.nextCursor);
    expect(next).toMatchObject({ data: [{ id: "b" }], nextCursor: null });
    for (const cursor of ["8640000000001:a", "-8640000000001:a", "10000000000000:a", "1.5:a"]) {
      expect((await get("articles?cursor=" + cursor)).status).toBe(400);
    }
  });

  it("blocks management routes, writes, invalid pagination and unauthenticated hosts", async () => {
    const { get, db } = (fixture = setup());
    for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
      expect((await get("articles/a", method)).status).toBe(405);
    }
    for (const path of [
      "articles",
      "articles/a",
      "navigation",
      "articles?limit=51",
      "articles?limit=0",
      "articles?scope=starred",
      "articles?cursor=bad",
    ]) {
      const res = await get(path);
      expect(res.headers.get("cache-control")).toBe("no-store");
      if (path.includes("?")) expect(res.status).toBe(400);
    }
    const limited = { DB: db.binding, PUBLIC_READS: { limit: async () => ({ success: false }) } };
    const before = db.state.queries;
    expect((await publicApi.request("/api/public/articles", {}, limited)).status).toBe(429);
    expect(db.state.queries).toBe(before);
    expect(
      (
        await publicApi.request(
          "/api/v1/sources",
          {},
          { DB: db.binding, PUBLIC_READS: { limit: async () => ({ success: true }) } },
        )
      ).status,
    ).toBe(404);
    const env = {
      DB: db.binding,
      PUBLIC_READS: { limit: async () => ({ success: true }) },
      ACCESS_AUD: "test",
      ACCESS_TEAM_DOMAIN: "example.invalid",
      ALLOWED_EMAIL: "owner@example.org",
    } as Env;
    const send = (host: string, path: string, method = "GET") =>
      worker.fetch(new Request("https://" + host + path, { method }), env, {} as ExecutionContext);
    const production = "tayori.moz-sec.com";
    expect((await send(production, "/api/public/articles")).status).toBe(200);
    expect((await send(production, "/api/public/articles", "POST")).status).toBe(405);
    expect((await send(production, "/api/public/sources")).status).toBe(404);
    for (const host of [production, "main.tayori.moz-sec.com", "example.workers.dev"]) {
      expect((await send(host, "/api/v1/sources")).status).toBe(401);
      expect((await send(host, "/api/v1/sources/public", "PATCH")).status).toBe(401);
    }
  });
  it("withholds unsafe links and stale summaries, and resets visibility after a URL change", async () => {
    const { db, get, read, patch } = (fixture = setup());
    expect(
      (await patch({ isPublic: true, expectedGeneration: 1, url: "https://example.org/feed" }))
        .status,
    ).toBe(200);
    db.sqlite.exec("UPDATE articles SET content_hash='changed' WHERE id='a'");
    expect((await read("articles/a")).data.summary).toBeNull();
    for (const link of [
      "javascript:alert(1)",
      "https://user:pass@example.org/",
      "https://example.org/token/abc",
      "https://example.org/#secret",
    ]) {
      db.sqlite.prepare("UPDATE articles SET url=? WHERE id='a'").run(link);
      expect((await get("articles/a")).status).toBe(404);
    }
    db.sqlite.exec("UPDATE sources SET normalized_url='https://example.org/new' WHERE id='public'");
    expect((await read("navigation")).sources).toEqual([]);
    expect(
      (await patch({ isPublic: true, expectedGeneration: 2, url: "https://example.org/new" }))
        .status,
    ).toBe(200);
    expect((await read("articles")).data).toEqual([]);
  });
});
