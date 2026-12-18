import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_INPUT_CHARS, SUMMARY_MODEL, SUMMARY_NEURON_RESERVATION } from "@tayori/shared";
import { sqliteD1 } from "../test/sqlite-d1";
import { expireSummaryLeases, processSummarize } from "./job";

const NOW = Date.parse("2026-12-01T03:00:00Z") / 1000;
const DAY = "2026-12-01";
const paragraph = "本文の段落です。記事の内容をここに書きます。".repeat(20);
const page = (body: string) =>
  `<html><body><nav>メニュー</nav><article><h1>見出し</h1><p>${body}</p></article></body></html>`;

let db: ReturnType<typeof sqliteD1>;

function seed(status = "queued") {
  db.sqlite.exec(`
    INSERT INTO sources(id, title, normalized_url) VALUES ('s', 'Source', 'https://tayori.invalid/feed');
    INSERT INTO item_keys(id, source_id, key_hash, first_seen_at) VALUES ('a', 's', 'h', 1);
    INSERT INTO articles(id, title, url, first_seen_at, expires_at, content_hash)
      VALUES ('a', 'A', 'https://tayori.invalid/a', 1, ${NOW + 86400}, 'hash-1');
    INSERT INTO article_summaries(article_id, status, requested_at) VALUES ('a', '${status}', ${REQUESTED_AT});
    INSERT INTO daily_usage(day_utc, reserved_ai_neurons) VALUES ('${DAY}', ${SUMMARY_NEURON_RESERVATION});
  `);
}

const htmlFetcher = (html: string, status = 200) =>
  (async () =>
    new Response(html, {
      status,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;

const aiReturning = (output: unknown) => ({ run: async () => output }) as unknown as Ai;
const aiThrowing = (message: string) =>
  ({
    run: async () => {
      throw new Error(message);
    },
  }) as unknown as Ai;

const summaryRow = () =>
  db.sqlite.prepare("SELECT * FROM article_summaries WHERE article_id = 'a'").get() as Record<
    string,
    unknown
  >;
const reserved = () =>
  (
    db.sqlite
      .prepare("SELECT reserved_ai_neurons AS n FROM daily_usage WHERE day_utc = ?")
      .get(DAY) as { n: number }
  ).n;

const REQUESTED_AT = NOW - 10;
const run = (
  ai: Ai,
  fetcher: typeof fetch,
  allowRunningRetry = false,
  requestedAt = REQUESTED_AT,
) =>
  processSummarize(
    { DB: db.binding, AI: ai },
    { articleId: "a", requestedAt },
    { fetcher, now: NOW, allowRunningRetry },
  );

beforeEach(() => {
  db = sqliteD1();
});

describe("processSummarize", () => {
  it("cancels automatic requests for changed articles before fetching the new URL", async () => {
    seed();
    db.sqlite.exec("UPDATE article_summaries SET auto_content_hash='old-hash'");
    const fetcher = vi.fn();
    await run(aiReturning({}), fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(summaryRow()).toMatchObject({
      status: "failed",
      error_code: "ARTICLE_CHANGED",
      neurons: 0,
    });
  });
  it.each([
    "UPDATE app_state SET value='other' WHERE key='interests'",
    "INSERT INTO app_state VALUES ('clef_threshold','90')",
    "INSERT INTO app_state VALUES ('ai_paused_until','2000000000')",
  ])("rechecks recommended requests after fetching: %s", async (sql) => {
    seed();
    db.sqlite.exec(`
      INSERT INTO app_state(key,value) VALUES ('interests','RSS');
      UPDATE articles SET recommendation='selected',clef_score=0.8;
      UPDATE article_summaries SET auto_generation=1,auto_content_hash='hash-1';
    `);
    const ai = { run: vi.fn() } as unknown as Ai;
    const fetcher = vi.fn(async () => {
      db.sqlite.exec(sql);
      return new Response(page(paragraph), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });
    await run(ai, fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(ai.run).not.toHaveBeenCalled();
    expect(summaryRow().error_code).toBe("AUTO_SUMMARY_CANCELLED");
    expect(reserved()).toBe(0);
  });

  it("summarizes once in all mode with scoring disabled and no interests", async () => {
    seed();
    db.sqlite.exec(`
      UPDATE sources SET scoring_enabled=0,auto_summary='all';
      UPDATE article_summaries SET auto_generation=(SELECT ai_generation FROM sources),auto_content_hash='hash-1';
    `);
    const ai = aiReturning({
      response: "- 要点",
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
    });
    const inference = vi.spyOn(ai, "run");
    const fetcher = htmlFetcher(page(paragraph));
    await run(ai, fetcher);
    await run(ai, fetcher, true);
    expect(inference).toHaveBeenCalledOnce();
    expect(summaryRow()).toMatchObject({ status: "done", summary: "- 要点" });
    expect(reserved()).toBeCloseTo((1000 * 9091 + 100 * 27273) / 1e6);
  });

  it("stores a finished summary and settles the reservation to the actual Neurons", async () => {
    seed();
    const ai = aiReturning({
      response: "- 要点",
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
    });
    await run(ai, htmlFetcher(page(paragraph)));
    expect(summaryRow()).toMatchObject({
      status: "done",
      summary: "- 要点",
      model: SUMMARY_MODEL,
      prompt_version: 1,
      source_kind: "full",
      content_hash: "hash-1",
      error_code: null,
      lease_until: null,
      completed_at: NOW,
    });
    const actual = (1000 * 9091 + 100 * 27273) / 1e6;
    expect(summaryRow().neurons).toBeCloseTo(actual);
    expect(reserved()).toBeCloseTo(actual);
  });

  it("passes Markdown headings, lists and indented code to Workers AI", async () => {
    seed();
    const html = readFileSync(new URL("./fixtures/article-ja.html", import.meta.url), "utf8");
    const model = vi.fn(async (_name: string, _input: { messages: { content: string }[] }) => ({
      response: "- 要点",
    }));
    await run({ run: model } as unknown as Ai, htmlFetcher(html));
    const body = model.mock.calls[0][1].messages[1].content;
    expect(body).toContain("## 読み取り行数を減らす\n");
    expect(body).toContain(
      "- 変更前は一覧を開くたびに全件を数える。\n- 変更後は集計済みの未読数を読む。",
    );
    expect(body).toContain("### 変更後の処理\n");
    expect(body).toContain("```\nif (showUnread) {\n  return stats.unread;\n}\n```");
    expect(summaryRow()).toMatchObject({ source_kind: "full", summary: "- 要点" });
  });

  it("marks the summary as partial when Markdown pushes the input over the limit", async () => {
    seed();
    const body = "あ".repeat(MAX_INPUT_CHARS - 5);
    const ai = aiReturning({ response: "- 要点" });
    await run(ai, htmlFetcher(page(body)));
    expect(summaryRow()).toMatchObject({
      status: "done",
      source_kind: "partial",
      input_chars: MAX_INPUT_CHARS,
    });
  });

  it("records a fetch failure and returns the whole reservation", async () => {
    seed();
    await run(aiReturning({ response: "- 要点" }), htmlFetcher("forbidden", 403));
    expect(summaryRow()).toMatchObject({
      status: "failed",
      error_code: "FETCH_HTTP_ERROR",
      summary: null,
    });
    expect(reserved()).toBe(0);
  });

  it("records a page without readable text as TOO_SHORT", async () => {
    seed();
    await run(
      aiReturning({ response: "- 要点" }),
      htmlFetcher("<html><body><div id=root></div></body></html>"),
    );
    expect(summaryRow()).toMatchObject({ status: "failed", error_code: "TOO_SHORT" });
  });

  it("pauses AI work until the next UTC midnight on the daily limit error", async () => {
    seed();
    await run(
      aiThrowing("3036: You have used up your daily free allocation of 10,000 neurons."),
      htmlFetcher(page(paragraph)),
    );
    expect(summaryRow()).toMatchObject({ status: "failed", error_code: "AI_DAILY_LIMIT" });
    const paused = db.sqlite
      .prepare("SELECT value FROM app_state WHERE key = 'ai_paused_until'")
      .get() as { value: string };
    expect(Number(paused.value)).toBe(Date.parse("2026-12-02T00:00:00Z") / 1000);
  });

  it("counts billed tokens when the model returns no text", async () => {
    seed();
    const ai = aiReturning({
      choices: [{ message: { content: null } }],
      usage: { prompt_tokens: 0, completion_tokens: 800 },
    });
    await run(ai, htmlFetcher(page(paragraph)));
    expect(summaryRow()).toMatchObject({ status: "failed", error_code: "EMPTY_OUTPUT" });
    expect(reserved()).toBeCloseTo((800 * 27273) / 1e6);
  });

  it("records an unexpected AI failure as AI_ERROR", async () => {
    seed();
    await run(aiThrowing("3040: Capacity temporarily exceeded"), htmlFetcher(page(paragraph)));
    expect(summaryRow()).toMatchObject({ status: "failed", error_code: "AI_ERROR" });
  });

  it("ignores a redelivered message from an earlier request of the same article", async () => {
    seed("running");
    let called = false;
    const fetcher = (async () => {
      called = true;
      return new Response("");
    }) as typeof fetch;
    await run(aiReturning({ response: "- 要点" }), fetcher, true, REQUESTED_AT - 3600);
    expect(called).toBe(false);
    expect(summaryRow()).toMatchObject({ status: "running" });
  });

  it("does nothing for a summary that is not queued", async () => {
    seed("running");
    let called = false;
    const fetcher = (async () => {
      called = true;
      return new Response("");
    }) as typeof fetch;
    await run(aiReturning({ response: "- 要点" }), fetcher);
    expect(called).toBe(false);
    expect(summaryRow()).toMatchObject({ status: "running" });
  });

  it("reclaims a running summary on a redelivered message", async () => {
    seed("running");
    await run(aiReturning({ response: "- 要点" }), htmlFetcher(page(paragraph)), true);
    expect(summaryRow()).toMatchObject({ status: "done" });
  });

  it("charges the whole reservation when the model reports no usage", async () => {
    seed();
    await run(aiReturning({ response: "- 要点" }), htmlFetcher(page(paragraph)));
    expect(summaryRow()).toMatchObject({ status: "done" });
    expect(reserved()).toBe(SUMMARY_NEURON_RESERVATION);
  });

  it("returns the reservation when the article disappears after the claim", async () => {
    seed();
    db.state.beforeQuery = (sql) => {
      if (sql.startsWith("SELECT url")) db.sqlite.exec("DELETE FROM articles WHERE id = 'a'");
    };
    await run(aiReturning({ response: "- 要点" }), htmlFetcher(page(paragraph)));
    expect(reserved()).toBe(0);
  });

  it("keeps billed Neurons when storing the result fails afterwards", async () => {
    seed();
    db.state.beforeQuery = (sql) => {
      if (sql.includes("status = 'done'")) throw new Error("transient write failure");
    };
    const ai = aiReturning({
      response: "- 要点",
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
    });
    await run(ai, htmlFetcher(page(paragraph)));
    expect(summaryRow()).toMatchObject({ status: "failed", error_code: "UNEXPECTED" });
    expect(reserved()).toBeCloseTo((1000 * 9091 + 100 * 27273) / 1e6);
  });

  it("does nothing when the article no longer exists", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return new Response("");
    }) as typeof fetch;
    await run(aiReturning({ response: "- 要点" }), fetcher);
    expect(called).toBe(false);
  });
});

describe("expireSummaryLeases", () => {
  it("fails running summaries past their lease and queued ones older than an hour", async () => {
    db.sqlite.exec(`
      INSERT INTO sources(id, title, normalized_url) VALUES ('s', 'Source', 'https://tayori.invalid/feed');
      INSERT INTO item_keys(id, source_id, key_hash, first_seen_at) VALUES ('a','s','1',1), ('b','s','2',1), ('c','s','3',1), ('d','s','4',1);
      INSERT INTO articles(id, title, url, first_seen_at, expires_at) VALUES
        ('a','A','https://e.com/a',1,9e9), ('b','B','https://e.com/b',1,9e9), ('c','C','https://e.com/c',1,9e9), ('d','D','https://e.com/d',1,9e9);
      INSERT INTO article_summaries(article_id, status, lease_until, requested_at) VALUES
        ('a', 'running', ${NOW - 1}, ${NOW - 400}),
        ('b', 'running', ${NOW + 100}, ${NOW - 200}),
        ('c', 'queued', NULL, ${NOW - 3600}),
        ('d', 'queued', NULL, ${NOW - 60});
    `);
    db.sqlite.exec(`INSERT INTO daily_usage(day_utc, reserved_ai_neurons) VALUES ('${DAY}', 1000)`);
    await expireSummaryLeases(db.binding, NOW).run();
    const rows = db.sqlite
      .prepare("SELECT article_id, status, error_code FROM article_summaries ORDER BY article_id")
      .all();
    expect(rows).toEqual([
      { article_id: "a", status: "failed", error_code: "TIMEOUT" },
      { article_id: "b", status: "running", error_code: null },
      { article_id: "c", status: "failed", error_code: "TIMEOUT" },
      { article_id: "d", status: "queued", error_code: null },
    ]);
    // Only the never-started queued summary (c) returns its AI reservation; a running one may have been billed.
    expect(reserved()).toBe(1000 - SUMMARY_NEURON_RESERVATION);
  });
});
