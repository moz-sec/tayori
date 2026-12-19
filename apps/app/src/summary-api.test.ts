import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_AI_NEURONS_PER_DAY,
  MAX_QUEUE_OPERATIONS_PER_DAY,
  SUMMARY_MODEL,
  SUMMARY_NEURON_RESERVATION,
  type QueueMessage,
} from "@tayori/shared";
import { enqueueAutoSummaries } from "../../collector/src/summary/auto";
import { api } from "./api";
import { sqliteD1 } from "../../collector/src/test/sqlite-d1";

const NOW_MS = Date.parse("2026-12-01T03:00:00Z");
const NOW = NOW_MS / 1000;
const DAY = "2026-12-01";

let db: ReturnType<typeof sqliteD1>;
let sent: QueueMessage[];
let send: ReturnType<typeof vi.fn>;

const env = () => ({ DB: db.binding, JOBS: { send } }) as unknown as Env;
const post = (id = "a", query = "") =>
  api.request(
    `http://localhost/api/v1/articles/${id}/summary${query}`,
    {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: "{}",
    },
    env(),
  );
const get = (id = "a") => api.request(`http://localhost/api/v1/articles/${id}/summary`, {}, env());
const row = () =>
  db.sqlite.prepare("SELECT * FROM article_summaries WHERE article_id = 'a'").get() as
    | Record<string, unknown>
    | undefined;
const usage = () =>
  db.sqlite
    .prepare(
      "SELECT reserved_queue_ops AS q, reserved_ai_neurons AS n FROM daily_usage WHERE day_utc = ?",
    )
    .get(DAY) as { q: number; n: number } | undefined;

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  db = sqliteD1();
  sent = [];
  send = vi.fn(async (message: QueueMessage) => {
    sent.push(message);
  });
  db.sqlite.exec(`
    INSERT INTO sources(id, title, normalized_url) VALUES ('s', 'Source', 'https://tayori.invalid/feed');
    INSERT INTO item_keys(id, source_id, key_hash, first_seen_at) VALUES ('a', 's', 'h', 1);
    INSERT INTO articles(id, title, url, first_seen_at, expires_at, content_hash)
      VALUES ('a', 'A', 'https://tayori.invalid/a', 1, ${NOW + 86400}, 'hash-1');
  `);
});

afterEach(() => {
  db.sqlite.close();
  vi.restoreAllMocks();
});

describe("POST /articles/:id/summary", () => {
  it.each(["rejected", "failed", null])(
    "allows manual summaries for articles with decision %s",
    async (decision) => {
      db.sqlite.exec("UPDATE sources SET scoring_enabled=1, auto_summary='recommended'");
      db.sqlite.prepare("UPDATE articles SET recommendation=?").run(decision);
      expect((await post("a", "?onlyMissing=true")).status).toBe(202);
      expect(sent).toHaveLength(1);
    },
  );

  it.each(["auto", "manual", "bulk"])(
    "shares one claim with %s first and reuses completed summaries",
    async (first) => {
      db.sqlite.exec(`
        UPDATE sources SET scoring_enabled=1, auto_summary='recommended';
        INSERT INTO app_state(key,value) VALUES ('interests','RSS');
        UPDATE articles SET recommendation='selected',clef_score=1;
        INSERT INTO recommendation_jobs(id,source_id,ai_generation,article_ids,stage,lease_until,dispatch_after)
          SELECT 'job',id,ai_generation,'["a"]','summary',0,0 FROM sources;
      `);
      const sendBatch = vi.fn();
      const auto = () => enqueueAutoSummaries({ DB: db.binding, JOBS: { sendBatch } }, "job", NOW);
      if (first === "auto") {
        await auto();
        expect(row()).toMatchObject({ auto_content_hash: "hash-1" });
      }
      if (first === "bulk") await post("a", "?onlyMissing=true");
      await post();
      await auto();
      await post("a", "?onlyMissing=true");
      db.sqlite.exec("UPDATE article_summaries SET status = 'done', summary = '保存済み'");
      await auto();
      await post("a", "?onlyMissing=true");
      expect(row()).toMatchObject({ status: "done", summary: "保存済み" });
      expect(sent.length + sendBatch.mock.calls.length).toBe(1);
      expect(usage()).toEqual({ q: 4, n: SUMMARY_NEURON_RESERVATION });
    },
  );

  it("queues a new summary, reserves Queue and AI budget, and sends one message", async () => {
    const response = await post();
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      data: { status: "queued", summary: null, stale: false, errorCode: null },
    });
    expect(row()).toMatchObject({ status: "queued", requested_at: NOW });
    expect(sent).toEqual([
      { schemaVersion: 1, type: "summarize", articleId: "a", requestedAt: NOW },
    ]);
    expect(usage()).toEqual({ q: 4, n: SUMMARY_NEURON_RESERVATION });
  });

  it.each(["queued", "running", "done", "failed"])(
    "onlyMissing skips %s without reserving budget",
    async (status) => {
      db.sqlite
        .prepare("INSERT INTO article_summaries(article_id,status,requested_at) VALUES ('a', ?, ?)")
        .run(status, NOW - 7200);
      const response = await post("a", "?onlyMissing=true");
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ skipped: true, data: { status } });
      expect(sent).toHaveLength(0);
      expect(usage()).toBeUndefined();
    },
  );

  it.each(["", "?onlyMissing=true"])(
    "reuses a concurrent success and releases the reservation for POST %s",
    async (query) => {
      db.sqlite.exec(`
      CREATE TRIGGER concurrent_summary AFTER INSERT ON daily_usage BEGIN
        INSERT INTO article_summaries(article_id, status, requested_at, summary)
        VALUES ('a', 'done', ${NOW}, '保存済み');
      END;
    `);
      const response = await post("a", query);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        skipped: true,
        data: { status: "done", summary: "保存済み" },
      });
      expect(sent).toHaveLength(0);
      expect(usage()).toEqual({ q: 0, n: 0 });
    },
  );

  it.each([true, false])(
    "retries a concurrent failure only for manual requests (onlyMissing=%s)",
    async (onlyMissing) => {
      db.sqlite.exec(`
      CREATE TRIGGER concurrent_failure AFTER INSERT ON daily_usage BEGIN
        INSERT INTO article_summaries(article_id, status, requested_at, error_code)
        VALUES ('a', 'failed', ${NOW}, 'QUEUE_SEND_FAILED');
      END;
    `);
      const response = await post("a", onlyMissing ? "?onlyMissing=true" : "");
      expect(response.status).toBe(onlyMissing ? 200 : 202);
      expect(row()).toMatchObject(
        onlyMissing ? { status: "failed" } : { status: "queued", error_code: null },
      );
      expect(sent).toHaveLength(onlyMissing ? 0 : 1);
      expect(usage()).toEqual(
        onlyMissing ? { q: 0, n: 0 } : { q: 4, n: SUMMARY_NEURON_RESERVATION },
      );
    },
  );

  it("onlyMissing queues a previously unrequested article once", async () => {
    expect((await post("a", "?onlyMissing=true")).status).toBe(202);
    expect((await post("a", "?onlyMissing=true")).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(usage()).toEqual({ q: 4, n: SUMMARY_NEURON_RESERVATION });
  });

  it("returns the in-flight summary without sending again", async () => {
    await post();
    const response = await post();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ data: { status: "queued" } });
    expect(sent).toHaveLength(1);
    expect(usage()).toEqual({ q: 4, n: SUMMARY_NEURON_RESERVATION });
  });

  it.each([
    ["a running summary whose lease expired", "running", NOW - 600, NOW - 1],
    ["a queued summary nobody picked up for an hour", "queued", NOW - 3600, null],
  ])("accepts a new request for %s", async (_label, status, requestedAt, leaseUntil) => {
    db.sqlite
      .prepare(
        "INSERT INTO article_summaries(article_id, status, requested_at, lease_until) VALUES ('a', ?, ?, ?)",
      )
      .run(status, requestedAt, leaseUntil);
    const response = await post();
    expect(response.status).toBe(202);
    expect(row()).toMatchObject({ status: "queued", requested_at: NOW, lease_until: null });
    expect(sent).toHaveLength(1);
  });

  it("returns the reservation of a lost queued request on its own day when requested again", async () => {
    const yesterday = NOW - 86_400;
    db.sqlite.exec(`
      INSERT INTO daily_usage(day_utc, reserved_ai_neurons) VALUES ('2026-11-30', ${SUMMARY_NEURON_RESERVATION});
      INSERT INTO article_summaries(article_id, status, requested_at) VALUES ('a', 'queued', ${yesterday});
    `);
    expect((await post()).status).toBe(202);
    const day = (d: string) =>
      db.sqlite
        .prepare("SELECT reserved_ai_neurons AS n FROM daily_usage WHERE day_utc = ?")
        .get(d);
    expect(day("2026-11-30")).toEqual({ n: 0 });
    expect(day(DAY)).toEqual({ n: SUMMARY_NEURON_RESERVATION });
    expect(sent).toEqual([
      { schemaVersion: 1, type: "summarize", articleId: "a", requestedAt: NOW },
    ]);
  });

  it("regenerates a finished summary", async () => {
    db.sqlite.exec(
      `INSERT INTO article_summaries(article_id, status, summary, requested_at, completed_at) VALUES ('a', 'done', '- 古い', 1, 2)`,
    );
    const response = await post();
    expect(response.status).toBe(202);
    expect(row()).toMatchObject({ status: "queued", requested_at: NOW });
    expect(sent).toHaveLength(1);
  });

  it("refuses while AI work is paused after the daily limit", async () => {
    db.sqlite.exec(`INSERT INTO app_state(key, value) VALUES ('ai_paused_until', '${NOW + 60}')`);
    const response = await post();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: { code: "AI_DAILY_LIMIT" } });
    expect(sent).toHaveLength(0);
    expect(row()).toBeUndefined();
  });

  it("refuses when the AI budget would be exceeded and keeps no reservation", async () => {
    db.sqlite.exec(
      `INSERT INTO daily_usage(day_utc, reserved_ai_neurons) VALUES ('${DAY}', ${MAX_AI_NEURONS_PER_DAY - SUMMARY_NEURON_RESERVATION + 1})`,
    );
    const response = await post();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: { code: "AI_DAILY_LIMIT" } });
    expect(usage()).toEqual({ q: 0, n: MAX_AI_NEURONS_PER_DAY - SUMMARY_NEURON_RESERVATION + 1 });
    expect(row()).toBeUndefined();
  });

  it("refuses when the Queue budget would be exceeded and keeps no reservation", async () => {
    db.sqlite.exec(
      `INSERT INTO daily_usage(day_utc, reserved_queue_ops) VALUES ('${DAY}', ${MAX_QUEUE_OPERATIONS_PER_DAY - 3})`,
    );
    const response = await post();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: { code: "QUEUE_DAILY_LIMIT" } });
    expect(usage()).toEqual({ q: MAX_QUEUE_OPERATIONS_PER_DAY - 3, n: 0 });
    expect(row()).toBeUndefined();
  });

  it("returns 404 for a missing article", async () => {
    const response = await post("missing");
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: { code: "ARTICLE_NOT_FOUND" } });
  });

  it("marks the summary failed and returns 503 when the Queue send fails", async () => {
    send.mockRejectedValueOnce(new Error("queue down"));
    const response = await post();
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: { code: "QUEUE_SEND_FAILED" } });
    expect(row()).toMatchObject({ status: "failed", error_code: "QUEUE_SEND_FAILED" });
  });
});

describe("GET /articles/:id/summary", () => {
  const insertDone = (overrides: Record<string, string | number> = {}) => {
    const values = {
      model: SUMMARY_MODEL,
      prompt_version: 1,
      content_hash: "hash-1",
      ...overrides,
    };
    db.sqlite
      .prepare(
        `INSERT INTO article_summaries(article_id, status, summary, model, prompt_version, source_kind, content_hash, requested_at, completed_at)
         VALUES ('a', 'done', '- 要点', ?, ?, 'partial', ?, ?, ?)`,
      )
      .run(values.model, values.prompt_version, values.content_hash, NOW - 60, NOW - 30);
  };

  it("returns null when no summary was requested", async () => {
    await expect((await get()).json()).resolves.toEqual({ data: null });
  });

  it("returns a finished summary", async () => {
    insertDone();
    await expect((await get()).json()).resolves.toEqual({
      data: {
        status: "done",
        summary: "- 要点",
        sourceKind: "partial",
        errorCode: null,
        stale: false,
        requestedAt: new Date((NOW - 60) * 1000).toISOString(),
        completedAt: new Date((NOW - 30) * 1000).toISOString(),
      },
    });
  });

  it.each([
    ["article content changed", { content_hash: "hash-0" }],
    ["model changed", { model: "@cf/old/model" }],
    ["prompt version changed", { prompt_version: 0 }],
  ])("reports a stale summary when the %s", async (_label, overrides) => {
    insertDone(overrides);
    await expect((await get()).json()).resolves.toMatchObject({ data: { stale: true } });
  });

  it.each(["failed", "queued", "running"])(
    "reports the kept summary as stale while a regeneration is %s",
    async (status) => {
      insertDone({ content_hash: "hash-0" });
      db.sqlite.exec(`UPDATE article_summaries SET status = '${status}' WHERE article_id = 'a'`);
      await expect((await get()).json()).resolves.toMatchObject({
        data: { status, summary: "- 要点", stale: true },
      });
    },
  );

  it("does not report stale when there is no summary text", async () => {
    db.sqlite.exec(
      `INSERT INTO article_summaries(article_id, status, error_code, requested_at) VALUES ('a', 'failed', 'TOO_SHORT', ${NOW})`,
    );
    await expect((await get()).json()).resolves.toMatchObject({ data: { stale: false } });
  });

  it("returns 404 for a missing article", async () => {
    expect((await get("missing")).status).toBe(404);
  });
});

describe("article list", () => {
  it("includes each article's summary status", async () => {
    db.sqlite.exec(
      `INSERT INTO article_summaries(article_id, status, requested_at) VALUES ('a', 'running', ${NOW})`,
    );
    const response = await api.request("http://localhost/api/v1/articles", {}, env());
    await expect(response.json()).resolves.toMatchObject({
      data: [{ id: "a", summaryStatus: "running" }],
    });
  });

  it("reports null when no summary exists", async () => {
    const response = await api.request("http://localhost/api/v1/articles", {}, env());
    await expect(response.json()).resolves.toMatchObject({
      data: [{ id: "a", summaryStatus: null }],
    });
  });
});
