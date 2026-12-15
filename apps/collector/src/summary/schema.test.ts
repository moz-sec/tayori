import { describe, expect, it } from "vitest";
import { sqliteD1 } from "../test/sqlite-d1";

function seedArticle(db: ReturnType<typeof sqliteD1>) {
  db.sqlite.exec(`
    INSERT INTO sources(id, title, normalized_url) VALUES ('s', 'Source', 'https://tayori.invalid/feed');
    INSERT INTO item_keys(id, source_id, key_hash, first_seen_at) VALUES ('a', 's', 'h', 1);
    INSERT INTO articles(id, title, url, first_seen_at, expires_at) VALUES ('a', 'A', 'https://tayori.invalid/a', 1, 2);
  `);
}

describe("article_summaries schema", () => {
  it("deletes the summary when its article is deleted", () => {
    const db = sqliteD1();
    seedArticle(db);
    db.sqlite.exec(
      "INSERT INTO article_summaries(article_id, status, requested_at) VALUES ('a', 'queued', 1)",
    );
    db.sqlite.exec("DELETE FROM articles WHERE id = 'a'");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM article_summaries").get()).toEqual({
      n: 0,
    });
  });

  it("rejects an unknown status", () => {
    const db = sqliteD1();
    seedArticle(db);
    expect(() =>
      db.sqlite.exec(
        "INSERT INTO article_summaries(article_id, status, requested_at) VALUES ('a', 'paused', 1)",
      ),
    ).toThrow(/CHECK constraint/);
  });

  it("tracks reserved AI neurons per day, defaulting to zero", () => {
    const db = sqliteD1();
    db.sqlite.exec("INSERT INTO daily_usage(day_utc) VALUES ('2026-12-01')");
    expect(
      db.sqlite
        .prepare("SELECT reserved_ai_neurons FROM daily_usage WHERE day_utc = '2026-12-01'")
        .get(),
    ).toEqual({ reserved_ai_neurons: 0 });
  });
});
