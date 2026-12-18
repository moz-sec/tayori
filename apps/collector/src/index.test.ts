import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueMessage } from "@tayori/shared";
import { dispatchFetchJob } from "@tayori/shared/fetch-jobs";
import {
  DEFAULT_COLLECTION_SCHEDULE,
  nextCollectionAt,
  type CollectionSchedule,
} from "@tayori/shared/collection-schedule";
import worker from "./index";
import { sqliteD1 } from "./test/sqlite-d1";

const ROUND = Date.parse("2026-10-18T01:00:00Z");
const HOUR = 3_600_000;
let now = ROUND + 8_000;
let database: ReturnType<typeof sqliteD1>;
let queued: QueueMessage[];
let env: Env;

/** Generates bounded RSS documents with stable IDs and intentionally old publication dates. */
function feed(count: number, title = "Article", first = 0): string {
  return `<rss version="2.0"><channel><title>Feed</title>${Array.from(
    { length: count },
    (_, i) =>
      `<item><guid>entry-${first + i}</guid><title>${title} ${first + i}</title><link>https://tayori.invalid/post/${first + i}</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item>`,
  ).join("")}</channel></rss>`;
}

/** Seeds a subscription without consuming the per-invocation D1 query budget. */
function source(id: string, status = "active", nextFetch = 0): void {
  database.sqlite
    .prepare(
      "INSERT INTO sources(id, title, normalized_url, status, next_fetch_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, id, `https://tayori.invalid/${id}.xml`, status, nextFetch);
}

/** Simulates the API's atomic setting save while retaining failure deadlines. */
function saveSchedule(override: Partial<CollectionSchedule>): void {
  const schedule = { ...DEFAULT_COLLECTION_SCHEDULE, ...override };
  database.sqlite
    .prepare(
      "INSERT INTO app_state(key,value) VALUES ('collection_schedule',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(JSON.stringify(schedule));
  database.sqlite
    .prepare("UPDATE sources SET next_fetch_at=MAX(?, COALESCE(retry_not_before,0))")
    .run(nextCollectionAt(schedule, now / 1000));
}

/** Delivers a Queue message through the real Worker handler. */
async function deliver(body: QueueMessage, attempts = 1): Promise<void> {
  database.state.queries = 0;
  await worker.queue(
    {
      queue: "test-jobs",
      messages: [
        {
          id: crypto.randomUUID(),
          timestamp: new Date(now),
          body,
          attempts,
          ack() {},
          retry() {},
        },
      ],
      ackAll() {},
      retryAll() {},
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    },
    env,
  );
}

/** Processes the in-memory queue, including continuation ticks. */
async function drain(): Promise<void> {
  let messages = 0;
  while (queued.length) {
    if (++messages > 500) throw new Error("Queue did not converge");
    await deliver(queued.shift()!);
  }
}

beforeEach(() => {
  now = ROUND + 8_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  database = sqliteD1();
  queued = [];
  env = {
    DB: database.binding,
    JOBS: {
      send: vi.fn(async (message: QueueMessage) => {
        queued.push(message);
        return { metadata: { metrics: { backlogCount: queued.length, backlogBytes: 0 } } };
      }),
      sendBatch: vi.fn(),
      metrics: vi.fn(),
    },
    AI: {
      run: vi.fn(async () => {
        throw new Error("AI not stubbed for this test");
      }),
    } as unknown as Ai,
  };
});

afterEach(() => {
  database.sqlite.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("migrates legacy subscriptions without changing summaries or starting AI work", () => {
  const db = sqliteD1((name, sqlite) => {
    if (!name.startsWith("0008_")) return;
    sqlite.exec(`
      INSERT INTO sources(id,title,normalized_url,recommendation_mode,auto_summary) VALUES
      ('a','A','https://tayori.invalid/a','all','off'),
      ('b','B','https://tayori.invalid/b','clef','off'),
      ('c','C','https://tayori.invalid/c','clef','recommended');
      INSERT INTO app_state(key,value) VALUES ('interests','RSS'), ('interests_revision','3');
      INSERT INTO item_keys(id,source_id,key_hash,first_seen_at) VALUES ('i','c','h',1);
      INSERT INTO articles(id,title,url,first_seen_at,expires_at,recommendation,clef_score) VALUES ('i','I','https://tayori.invalid/i',1,100,'selected',0.9);
      INSERT INTO article_summaries(article_id,status,summary,requested_at) VALUES ('i','done','保存済み',1);
    `);
  });
  try {
    expect(
      db.sqlite.prepare("SELECT scoring_enabled,auto_summary FROM sources ORDER BY id").all(),
    ).toEqual(
      ["off", "off", "recommended"].map((auto_summary) => ({ scoring_enabled: 1, auto_summary })),
    );
    expect(
      db.sqlite
        .prepare(
          "SELECT score_revision,clef_score,summary FROM articles JOIN article_summaries ON article_id=id",
        )
        .get(),
    ).toEqual({ score_revision: 3, clef_score: 0.9, summary: "保存済み" });
    expect(db.sqlite.prepare("SELECT * FROM recommendation_jobs").all()).toEqual([]);
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.sqlite.close();
  }
});

describe("automatic summaries", () => {
  async function collect(
    count: number,
    mode: string,
    first = 0,
    xml = feed(count, "Revision " + count, first),
  ) {
    database.sqlite
      .prepare(
        "UPDATE sources SET auto_summary = ?, generation = generation + 1, next_fetch_at = 0",
      )
      .run(mode);
    vi.stubGlobal("fetch", async () => new Response(xml));
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now });
    await drain();
    now += HOUR;
  }

  it("does not backfill when auto summaries are enabled or article content changes", async () => {
    enableClef();
    matchArticle();
    await collect(1, "off");
    await deliver(dispatched()[0]);
    expect(dispatched().map((m) => m.type)).toEqual(["recommend"]);
    database.sqlite.exec("UPDATE articles SET read_at=123");
    await collect(2, "recommended");
    await deliver(dispatched()[1]);
    const articles = database.sqlite
      .prepare(
        "SELECT a.read_at, a.recommendation, sm.status FROM articles a LEFT JOIN article_summaries sm ON sm.article_id=a.id ORDER BY a.title",
      )
      .all();
    expect(articles).toEqual([
      { read_at: 123, recommendation: null, status: null },
      { read_at: null, recommendation: "selected", status: "queued" },
    ]);
    await collect(2, "off");
    expect(dispatched().filter((m) => m.type === "summarize")).toHaveLength(1);
  });

  function enableClef() {
    source("clef");
    database.sqlite.exec(`
      UPDATE sources SET scoring_enabled=1;
      INSERT INTO app_state(key,value) VALUES ('interests','クラウドの新機能');
    `);
  }

  function dispatched() {
    return vi
      .mocked(env.JOBS.sendBatch)
      .mock.calls.flatMap(([batch]) => Array.from(batch, (message) => message.body));
  }

  it("never auto-summarizes an unfiltered source", async () => {
    source("all");
    database.sqlite.exec("UPDATE sources SET scoring_enabled=0,auto_summary='off'");
    await collect(2, "off");
    expect(dispatched()).toHaveLength(0);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(2);
    expect(() => database.sqlite.exec("UPDATE sources SET auto_summary='recommended'")).toThrow(
      "INVALID_AUTO_SUMMARY",
    );
  });

  it.each([0, 1])("queues all fresh articles without interests (scoring=%i)", async (enabled) => {
    source("all");
    database.sqlite.prepare("UPDATE sources SET scoring_enabled=?,auto_summary='all'").run(enabled);
    await collect(2, "all");
    await collect(3, "all");
    expect(dispatched().map((m) => m.type)).toEqual(["summarize", "summarize", "summarize"]);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it("queues all summaries before a failing decision and refunds cancelled requests", async () => {
    enableClef();
    await collect(1, "all");
    const [summary, decision] = dispatched();
    expect(summary.type).toBe("summarize");
    await deliver(decision);
    database.sqlite.exec(
      "UPDATE sources SET auto_summary='off';UPDATE sources SET auto_summary='all'",
    );
    await deliver(summary);
    await deliver(summary, 2);
    expect(env.AI.run).toHaveBeenCalledTimes(1);
    expect(
      database.sqlite.prepare("SELECT error_code FROM article_summaries").get()?.error_code,
    ).toBe("AUTO_SUMMARY_CANCELLED");
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBe(11);
  });

  it("drops a waiting decision after the interests change", async () => {
    enableClef();
    await collect(1, "recommended");
    database.sqlite.exec("UPDATE app_state SET value='other' WHERE key='interests'");
    await deliver(dispatched()[0]);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it("reserves all summaries even when only one summary fits the remaining budget", async () => {
    enableClef();
    database.sqlite.exec(
      "INSERT INTO daily_usage(day_utc,reserved_ai_neurons) VALUES ('2026-10-18',3865)",
    );
    await collect(3, "all");
    // The summary took the remaining capacity after Clef passed its dispatch check.
    expect(dispatched().map((m) => m.type)).toEqual(["summarize", "recommend"]);
    await deliver(dispatched()[1]);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBe(4000);
  });

  it.each([10, 11])(
    "checks the same short request at dispatch and claim with %i Neurons left",
    async (remaining) => {
      enableClef();
      database.sqlite
        .prepare("INSERT INTO daily_usage(day_utc,reserved_ai_neurons) VALUES ('2026-10-18',?)")
        .run(4000 - remaining);
      const run = matchArticle();
      await collect(1, "off");
      expect(dispatched()).toHaveLength(remaining === 11 ? 1 : 0);
      for (const job of dispatched()) await deliver(job);
      expect(run).toHaveBeenCalledTimes(remaining === 11 ? 1 : 0);
      expect(
        database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
      ).toBeCloseTo(remaining === 11 ? 3989 + 2.1818 : 3990);
    },
  );

  it("skips only the oversized batch and keeps the short tail", async () => {
    enableClef();
    database.sqlite.exec(
      "INSERT INTO daily_usage(day_utc,reserved_ai_neurons) VALUES ('2026-10-18',3980)",
    );
    await collect(9, "off");
    expect(dispatched()).toHaveLength(1);
    const run = matchArticle();
    await deliver(dispatched()[0]);
    expect(run).toHaveBeenCalledWith(
      "@cf/cloudflare/clef",
      expect.objectContaining({
        state: expect.objectContaining({
          articles: [expect.objectContaining({ title: "Revision 9 8" })],
        }),
      }),
    );
  });

  it("counts UTF-8 request bytes after truncation and keeps the reservation without usage", async () => {
    enableClef();
    database.sqlite
      .prepare("UPDATE app_state SET value=? WHERE key='interests'")
      .run('クラウド "新機能"\n除外');
    const xml = feed(8, "新".repeat(210)).replaceAll(
      "</item>",
      "<description>" + "話".repeat(550) + "</description></item>",
    );
    await collect(8, "off", 0, xml);
    const usage = () =>
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n;
    let reserved;
    const run = vi.fn(async (_model: string, _input: unknown) => {
      reserved = usage();
      return { answers: {} };
    });
    env.AI = { run } as unknown as Ai;
    await deliver(dispatched()[0]);
    expect(run).toHaveBeenCalledOnce();
    expect(usage()).toBe(reserved);
    const input = run.mock.calls[0][1];
    expect(input).toMatchObject({
      state: {
        articles: Array(8).fill({ title: "新".repeat(200), description: "話".repeat(500) }),
      },
    });
    expect(usage()).toBe(
      Math.ceil(
        (Math.ceil(new TextEncoder().encode(JSON.stringify(input)).length * 1.3) * 21818) / 1000000,
      ),
    );
  });

  it("charges actual usage even if it exceeds the estimate and blocks later automatic work", async () => {
    enableClef();
    database.sqlite.exec(
      "INSERT INTO daily_usage(day_utc,reserved_ai_neurons) VALUES ('2026-10-18',3989)",
    );
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    env.AI = {
      run: vi.fn(async () => ({
        answers: { item0: { type: "noul", noul: 1 } },
        usage: { input_tokens: 1000 },
      })),
    } as unknown as Ai;
    await collect(1, "recommended");
    await deliver(dispatched()[0]);
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clef_reservation_exceeded", inputTokens: 1000 }),
    );
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBeCloseTo(3989 + 21.818);
    await collect(2, "recommended");
    expect(dispatched()).toHaveLength(1);
  });

  it("recovers all-mode reservations exactly once without scoring", async () => {
    source("all");
    database.sqlite.exec("UPDATE sources SET scoring_enabled=0,auto_summary='all'");
    database.state.beforeQuery = (sql) => {
      if (sql.includes("INSERT INTO article_summaries")) throw new Error("unavailable");
    };
    await expect(collect(1, "all")).rejects.toThrow("unavailable");
    database.state.beforeQuery = () => {};
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now });
    await drain();
    const [retry] = dispatched();
    expect(retry.type).toBe("recommend");
    await deliver(retry);
    await deliver(retry, 2);
    expect(dispatched().map((m) => m.type)).toEqual(["recommend", "summarize"]);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it("limits all summaries on a full feed", async () => {
    enableClef();
    await collect(200, "all");
    expect(dispatched().filter((m) => m.type === "summarize")).toHaveLength(29);
    expect(database.state.maximumQueries).toBeLessThanOrEqual(50);
  });

  it("classifies new articles once using shared interests and only summarizes confirmed matches", async () => {
    enableClef();
    await collect(3, "recommended");
    const [job] = dispatched();
    expect(job.type).toBe("recommend");
    expect(database.sqlite.prepare("SELECT * FROM article_summaries").all()).toHaveLength(0);
    const run = vi.fn(async () => ({
      answers: {
        item0: { type: "noul", noul: 0.7 },
        item1: { type: "noul", noul: 0.3 },
        item2: null,
      },
      usage: { input_tokens: 100 },
    }));
    env.AI = { ...env.AI, run } as unknown as Ai;
    now -= HOUR;
    await deliver(job);
    await deliver(job, 2);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      "@cf/cloudflare/clef",
      expect.objectContaining({
        model: "clef",
        state: expect.objectContaining({ interests: "クラウドの新機能" }),
        questions: expect.objectContaining({ item0: expect.objectContaining({ type: "noul" }) }),
      }),
    );
    const rows = database.sqlite
      .prepare(
        "SELECT a.recommendation, a.clef_score, a.read_at, a.expires_at, sm.status FROM articles a LEFT JOIN article_summaries sm ON a.id=sm.article_id ORDER BY recommendation",
      )
      .all();
    expect(rows.map((r) => r.clef_score)).toEqual([null, 0.3, 0.7]);
    expect(rows.map((r) => [r.recommendation, r.status])).toEqual([
      ["failed", null],
      ["rejected", null],
      ["selected", "queued"],
    ]);
    expect(rows.every((r) => r.read_at === null && r.expires_at === now / 1000 + 7 * 86400)).toBe(
      true,
    );
    expect(dispatched().map((m) => m.type)).toEqual(["recommend", "summarize"]);
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBeCloseTo(137.1818);
  });

  it("uses the threshold at decision time to select new articles for automatic summaries", async () => {
    enableClef();
    await collect(2, "recommended");
    const run = vi.fn(async () => {
      database.sqlite.exec("INSERT INTO app_state(key,value) VALUES ('clef_threshold','85')");
      return {
        answers: { item0: { type: "noul", noul: 0.84999 }, item1: { type: "noul", noul: 0.85 } },
        usage: { input_tokens: 100 },
      };
    });
    env.AI = { ...env.AI, run } as unknown as Ai;
    await deliver(dispatched()[0]);
    expect(
      database.sqlite
        .prepare(
          "SELECT a.clef_score FROM articles a JOIN article_summaries sm ON sm.article_id=a.id",
        )
        .all(),
    ).toEqual([{ clef_score: 0.85 }]);
  });

  it.each(["別の分野", "クラウドの新機能"])(
    "discards a result after stopping and restarting selection with %s",
    async (interests) => {
      enableClef();
      await collect(1, "recommended");
      const run = vi.fn(async () => {
        database.sqlite.exec("UPDATE app_state SET value='' WHERE key='interests'");
        database.sqlite
          .prepare("UPDATE app_state SET value=? WHERE key='interests'")
          .run(interests);
        return { answers: { item0: { type: "noul", noul: 1 } }, usage: { input_tokens: 100 } };
      });
      env.AI = { ...env.AI, run } as unknown as Ai;
      await deliver(dispatched()[0]);
      expect(
        database.sqlite.prepare("SELECT recommendation, clef_score FROM articles").get(),
      ).toEqual({ recommendation: "failed", clef_score: null });
      expect(dispatched().map((m) => m.type)).toEqual(["recommend"]);
    },
  );

  it("keeps articles and skips recommended-only summaries on Clef errors", async () => {
    enableClef();
    await collect(2, "recommended");
    await deliver(dispatched()[0]);
    expect(
      database.sqlite
        .prepare("SELECT count(*) AS n FROM articles WHERE recommendation='failed'")
        .get()?.n,
    ).toBe(2);
    expect(dispatched().map((m) => m.type)).toEqual(["recommend"]);
  });

  it("skips Clef without interests, after a source edit or at the automatic limit", async () => {
    enableClef();
    database.sqlite.exec("UPDATE app_state SET value='' WHERE key='interests'");
    await collect(1, "recommended");
    expect(dispatched()).toHaveLength(0);
    database.sqlite.exec("UPDATE app_state SET value='関心' WHERE key='interests'");
    await collect(2, "recommended");
    const [stale] = dispatched();
    database.sqlite.exec(
      "UPDATE sources SET scoring_enabled=0,auto_summary='off';UPDATE sources SET scoring_enabled=1",
    );
    await deliver(stale);
    await collect(3, "recommended");
    database.sqlite.exec("UPDATE daily_usage SET reserved_ai_neurons=4000");
    await deliver(dispatched()[1]);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT count(*) AS n FROM articles").get()?.n).toBe(3);
    expect(database.sqlite.prepare("SELECT * FROM article_summaries").all()).toHaveLength(0);
  });

  function matchArticle() {
    const run = vi.fn(async () => ({
      answers: { item0: { type: "noul", noul: 1 } },
      usage: { input_tokens: 100 },
    }));
    env.AI = { ...env.AI, run } as unknown as Ai;
    return run;
  }

  it("resends failed decisions from the next tick and preserves a feed rename", async () => {
    enableClef();
    vi.mocked(env.JOBS.sendBatch).mockRejectedValueOnce(new Error("offline"));
    await collect(1, "recommended");
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
    expect(database.sqlite.prepare("SELECT stage FROM recommendation_jobs").get()?.stage).toBe(
      "pending",
    );
    database.sqlite.exec("UPDATE sources SET title='新しい名前',generation=generation+1");
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now });
    const [original, retry] = dispatched();
    expect(retry).toEqual(original);
    const run = matchArticle();
    await deliver(retry);
    await deliver(original);
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispatched().filter((m) => m.type === "summarize")).toHaveLength(1);
    expect(database.sqlite.prepare("SELECT * FROM recommendation_jobs").all()).toHaveLength(0);
  });

  it("keeps the first reservation when expired work requires a second inference", async () => {
    enableClef();
    await collect(1, "recommended");
    const run = matchArticle();
    const [job] = dispatched();
    database.state.beforeQuery = (sql) => {
      if (sql.includes("UPDATE articles SET (recommendation")) throw new Error("D1 unavailable");
    };
    await expect(deliver(job)).rejects.toThrow("D1 unavailable");
    database.state.beforeQuery = () => {};
    const usage = () =>
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n;
    expect(usage()).toBe(11);
    await deliver(job, 2);
    expect(run).toHaveBeenCalledTimes(1);
    expect(usage()).toBe(11);
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now });
    expect(dispatched()[1]).toEqual(job);
    await deliver(job);
    await deliver(job);
    expect(run).toHaveBeenCalledTimes(2);
    expect(usage()).toBeCloseTo(11 + 137.1818);
    expect(dispatched().filter((m) => m.type === "summarize")).toHaveLength(1);
    expect(database.sqlite.prepare("SELECT * FROM recommendation_jobs").all()).toHaveLength(0);
  });

  it("does not reserve an automatic summary after the selected version changed", async () => {
    enableClef();
    await collect(1, "recommended");
    matchArticle();
    const [job] = dispatched();
    database.state.beforeQuery = (sql) => {
      if (sql.includes("INSERT INTO article_summaries")) throw new Error("offline");
    };
    await expect(deliver(job)).rejects.toThrow("offline");
    database.state.beforeQuery = () => {};
    database.sqlite.exec("UPDATE articles SET content_hash='changed'");
    await deliver(job, 2);
    expect(database.sqlite.prepare("SELECT recommendation,clef_score FROM articles").get()).toEqual(
      { recommendation: null, clef_score: null },
    );
    expect(dispatched()).toHaveLength(1);
  });
  it("retries a failed summary reservation without repeating selection or settlement", async () => {
    enableClef();
    await collect(1, "recommended");
    const run = matchArticle();
    const [job] = dispatched();
    database.state.beforeQuery = (sql) => {
      if (sql.includes("INSERT INTO article_summaries")) throw new Error("D1 unavailable");
    };
    await expect(deliver(job)).rejects.toThrow("D1 unavailable");
    database.state.beforeQuery = () => {};
    expect(database.sqlite.prepare("SELECT stage FROM recommendation_jobs").get()?.stage).toBe(
      "summary",
    );
    await deliver(job, 2);
    await deliver(job);
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispatched().filter((m) => m.type === "summarize")).toHaveLength(1);
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBeCloseTo(137.1818);
    expect(database.sqlite.prepare("SELECT * FROM recommendation_jobs").all()).toHaveLength(0);
  });

  it("waits for Clef before summarizing, preserving manual capacity on a full feed", async () => {
    enableClef();
    await collect(200, "recommended");
    const jobs = dispatched();
    expect(jobs).toHaveLength(25);
    expect(jobs.every((job) => job.type === "recommend")).toBe(true);
    const run = vi.fn(async () => ({
      answers: Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => ["item" + i, { type: "noul", noul: 1 }]),
      ),
      usage: { input_tokens: 100 },
    }));
    env.AI = { ...env.AI, run } as unknown as Ai;
    for (const job of jobs) await deliver(job);
    const count = database.sqlite.prepare("SELECT COUNT(*) AS n FROM article_summaries").get()?.n;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(29);
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons AS n FROM daily_usage").get()?.n,
    ).toBeLessThanOrEqual(4000);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(200);
    expect(database.state.maximumQueries).toBeLessThanOrEqual(50);
    expect(database.state.maximumBinds).toBeLessThanOrEqual(100);
  });

  it.each([
    "INSERT INTO app_state(key,value) VALUES ('ai_paused_until','2000000000')",
    "INSERT INTO daily_usage(day_utc,reserved_ai_neurons) VALUES ('2026-10-18',4000)",
    "INSERT INTO daily_usage(day_utc,reserved_queue_ops) VALUES ('2026-10-18',7900)",
  ])("continues collecting when automatic dispatch is blocked by %s", async (sql) => {
    enableClef();
    database.sqlite.exec(sql);
    await collect(3, "recommended");
    await collect(4, "all");
    expect(env.JOBS.sendBatch).not.toHaveBeenCalled();
    expect(database.sqlite.prepare("SELECT count(*) AS n FROM articles").get()?.n).toBe(4);
    expect(database.sqlite.prepare("SELECT count(*) AS n FROM article_summaries").get()?.n).toBe(0);
  });

  it("refunds failed sends without failing the feed", async () => {
    enableClef();
    matchArticle();
    await collect(1, "recommended");
    vi.mocked(env.JOBS.sendBatch).mockRejectedValueOnce(new Error("offline"));
    await deliver(dispatched()[0]);
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
    expect(
      database.sqlite.prepare("SELECT reserved_ai_neurons FROM daily_usage").get()
        ?.reserved_ai_neurons,
    ).toBeCloseTo(2.1818);
    expect(
      database.sqlite
        .prepare(
          "SELECT count(*) AS n FROM article_summaries WHERE error_code = 'QUEUE_SEND_FAILED'",
        )
        .get()?.n,
    ).toBe(1);
  });
});

describe("hourly RSS collection", () => {
  it("applies multi-hour intervals on stable boundaries, without polling every hourly tick", async () => {
    source("six-hour");
    saveSchedule({ interval_hours: 6 });
    const fetcher = vi.fn(async () => new Response(feed(1)));
    vi.stubGlobal("fetch", fetcher);
    for (let hour = 1; hour < 6; hour++) {
      now = Date.parse(`2026-10-18T0${hour}:12:00Z`);
      await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now - 12 * 60_000 });
      await drain();
    }
    expect(fetcher).not.toHaveBeenCalled();
    now = Date.parse("2026-10-18T06:12:00Z");
    await deliver({
      schemaVersion: 1,
      type: "tick",
      scheduledAt: Date.parse("2026-10-18T06:00:00Z"),
    });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      Date.parse("2026-10-18T12:00:00Z") / 1000,
    );
  });

  it("runs daily at the Japan date boundary and skips missed occurrences without a backlog", async () => {
    source("midnight");
    saveSchedule({ mode: "daily", daily_hour_jst: 0 });
    const fetcher = vi.fn(async () => new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetcher);
    now = Date.parse("2026-10-18T14:00:08Z");
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now - 8_000 });
    await drain();
    expect(fetcher).not.toHaveBeenCalled();
    now = Date.parse("2026-10-18T15:00:08Z");
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now - 8_000 });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      Date.parse("2026-10-19T15:00:00Z") / 1000,
    );
    now = Date.parse("2026-10-22T17:00:08Z");
    await deliver({
      schemaVersion: 1,
      type: "tick",
      scheduledAt: Date.parse("2026-10-19T15:00:00Z"),
    });
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: now - 8_000 });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      Date.parse("2026-10-23T15:00:00Z") / 1000,
    );
  });

  it.each([200, 304])("preserves a setting changed during an HTTP %i fetch", async (status) => {
    source("changed-during-fetch");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        saveSchedule({ mode: "daily", daily_hour_jst: 23 });
        return new Response(status === 200 ? feed(1) : null, { status });
      }),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(
      database.sqlite.prepare("SELECT next_fetch_at, retry_not_before FROM sources").get(),
    ).toEqual({ next_fetch_at: Date.parse("2026-10-18T14:00:00Z") / 1000, retry_not_before: null });
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
  });

  it("applies a shorter interval saved while a daily job is running", async () => {
    source("daily-to-hourly");
    database.sqlite
      .prepare("INSERT INTO app_state(key,value) VALUES ('collection_schedule',?)")
      .run(JSON.stringify({ ...DEFAULT_COLLECTION_SCHEDULE, mode: "daily", daily_hour_jst: 10 }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        saveSchedule({ interval_hours: 1 });
        return new Response(feed(1));
      }),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      (ROUND + HOUR) / 1000,
    );
  });

  it("does not create a job from a schedule replaced after due selection", async () => {
    source("tick-setting-race");
    let changed = false;
    database.state.beforeQuery = (sql) => {
      if (!changed && sql.includes("INSERT INTO fetch_jobs")) {
        changed = true;
        saveSchedule({ interval_hours: 24 });
      }
    };
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    expect(changed).toBe(true);
    expect(queued).toHaveLength(0);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM fetch_jobs").get()?.n).toBe(0);
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      Date.parse("2026-10-19T00:00:00Z") / 1000,
    );
  });

  it("retains sent jobs after a schedule change and uses the newly saved schedule on completion", async () => {
    source("queued-before-setting");
    const fetcher = vi.fn(async () => new Response(feed(1)));
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    saveSchedule({ interval_hours: 12 });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(database.sqlite.prepare("SELECT next_fetch_at FROM sources").get()?.next_fetch_at).toBe(
      Date.parse("2026-10-18T12:00:00Z") / 1000,
    );
  });

  it("retains Retry-After across setting changes and resumes only at an eligible hourly tick", async () => {
    source("retry-schedule");
    const fetcher = vi.fn(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "7200" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    const deadline = now / 1000 + 7200;
    saveSchedule({ interval_hours: 1 });
    expect(
      database.sqlite.prepare("SELECT next_fetch_at, retry_not_before FROM sources").get(),
    ).toEqual({ next_fetch_at: deadline, retry_not_before: deadline });
    now = ROUND + 2 * HOUR + 8_000;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + 2 * HOUR });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = ROUND + 3 * HOUR + 8_000;
    vi.mocked(fetcher).mockImplementation(async () => new Response(null, { status: 304 }));
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + 3 * HOUR });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      database.sqlite.prepare("SELECT retry_not_before FROM sources").get()?.retry_not_before,
    ).toBeNull();
  });

  it("enqueues a tick after reading the monitoring snapshot", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await worker.scheduled({ scheduledTime: ROUND, cron: "0 * * * *", noRetry() {} }, env);
    expect(queued).toEqual([{ schemaVersion: 1, type: "tick", scheduledAt: ROUND }]);
    expect(database.state.queries).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("collects all 50 feeds once per round and again next hour without schedule drift", async () => {
    for (let i = 0; i < 50; i++) source(`source-${String(i).padStart(2, "0")}`);
    source("archived", "archived");
    source("backoff", "active", ROUND / 1000 + 7_200);
    const fetcher = vi.fn(async () => new Response(feed(1)));
    vi.stubGlobal("fetch", fetcher);

    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(50);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(50);
    expect(
      database.sqlite
        .prepare("SELECT DISTINCT next_fetch_at FROM sources WHERE id LIKE 'source-%'")
        .all(),
    ).toEqual([{ next_fetch_at: (ROUND + HOUR) / 1000 }]);

    // Duplicate ticks and fetch messages must not cause another poll in this round.
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    const job = database.sqlite.prepare("SELECT id FROM fetch_jobs LIMIT 1").get()!;
    await deliver({ schemaVersion: 1, type: "fetch", jobId: String(job.id) }, 2);
    expect(fetcher).toHaveBeenCalledTimes(50);

    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(100);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(50);
    expect(database.state.maximumQueries).toBeLessThanOrEqual(50);
  });

  it("handles 304 without parsing XML and sends conditional request headers", async () => {
    source("cached");
    database.sqlite.exec(
      "UPDATE sources SET etag = 'old-etag', last_modified = 'Sun, 18 Oct 2026 00:00:00 GMT'",
    );
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 304 }),
    );
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    expect(headers.get("If-None-Match")).toBe("old-etag");
    expect(headers.get("If-Modified-Since")).toBe("Sun, 18 Oct 2026 00:00:00 GMT");
    expect(
      database.sqlite.prepare("SELECT last_error_code, next_fetch_at FROM sources").get(),
    ).toEqual({ last_error_code: null, next_fetch_at: (ROUND + HOUR) / 1000 });
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
  });

  it("adds new entries, updates changed content, and preserves reading state and expired tombstones", async () => {
    source("news");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(2))),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    database.sqlite.exec(
      "UPDATE articles SET read_at = 123, starred = 1, read_later = 1, version = 7 WHERE url LIKE '%/0'",
    );
    const saved = database.sqlite.prepare("SELECT * FROM articles WHERE url LIKE '%/0'").get();
    database.sqlite.exec("DELETE FROM articles WHERE url LIKE '%/1'");

    now += HOUR;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(3, "Edited"))),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    const updated = database.sqlite.prepare("SELECT * FROM articles WHERE url LIKE '%/0'").get()!;
    expect(updated).toEqual({
      ...saved,
      title: "Edited 0",
      content_hash: expect.any(String),
      updated_at: now / 1000,
      version: 8,
    });
    expect(updated.content_hash).not.toBe(saved?.content_hash);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(2);
    expect(
      database.sqlite.prepare("SELECT title FROM articles WHERE url LIKE '%/2'").get()?.title,
    ).toBe("Edited 2");

    // HTTP 200 with identical content must not write any article records.
    database.state.beforeQuery = (sql) => {
      if (sql.includes("INSERT INTO articles") || sql.includes("UPDATE articles"))
        throw new Error("Unexpected article write");
    };
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + 2 * HOUR });
    await drain();
  });

  it("stores a 200-entry feed within D1 query and bind limits", async () => {
    source("large");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(200))),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(200);
    expect(database.state.maximumQueries).toBeLessThanOrEqual(50);
    expect(database.state.maximumBinds).toBeLessThanOrEqual(100);

    // A mixed feed of 100 edits and 100 new entries must fit the same budget.
    now += HOUR;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(200, "Edited", 100))),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(300);
    expect(
      database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles WHERE version = 2").get()?.n,
    ).toBe(100);
    expect(database.state.maximumQueries).toBeLessThanOrEqual(50);
    expect(database.state.maximumBinds).toBeLessThanOrEqual(100);
  });

  it("retries partial content updates without advancing validators or updating completed entries twice", async () => {
    source("edited");
    database.sqlite.exec("UPDATE sources SET scoring_enabled=0,auto_summary='off'");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(25), { headers: { ETag: "old-etag" } })),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    now += HOUR;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(30, "Edited"), { headers: { ETag: "new-etag" } })),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    const job = queued.shift()!;
    let batches = 0;
    database.state.beforeQuery = (sql) => {
      if (sql.includes("INSERT INTO articles") && ++batches === 2)
        throw new Error("Simulated D1 outage");
    };
    await expect(deliver(job)).rejects.toThrow("Simulated D1 outage");
    expect(
      database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles WHERE version = 2").get()?.n,
    ).toBe(13);
    expect(database.sqlite.prepare("SELECT etag FROM sources").get()?.etag).toBe("old-etag");
    database.state.beforeQuery = () => {};
    now += 2_000;
    await deliver(job, 2);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(30);
    expect(
      database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles WHERE version = 2").get()?.n,
    ).toBe(25);
    expect(database.sqlite.prepare("SELECT etag FROM sources").get()?.etag).toBe("new-etag");
  });

  it.each(["INSERT INTO recommendation_jobs", "INSERT INTO articles"])(
    "rolls back Clef jobs and articles together when %s fails",
    async (failure) => {
      source("partial");
      database.sqlite.exec(
        "UPDATE sources SET scoring_enabled = 1, etag = 'old-etag'; INSERT INTO app_state(key,value) VALUES ('interests','新機能')",
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(feed(25), { headers: { ETag: "new-etag" } })),
      );
      await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
      const job = queued.shift()!;

      database.state.beforeQuery = (sql) => {
        if (sql.includes(failure)) throw new Error("Simulated D1 outage");
      };
      await expect(deliver(job)).rejects.toThrow("Simulated D1 outage");
      expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(0);
      expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM item_keys").get()?.n).toBe(0);
      expect(database.sqlite.prepare("SELECT etag FROM sources").get()?.etag).toBe("old-etag");
      expect(database.sqlite.prepare("SELECT * FROM recommendation_jobs").all()).toEqual([]);
      database.state.beforeQuery = () => {};
      now += 2_000;
      await deliver(job, 2);
      expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(25);
      expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM item_keys").get()?.n).toBe(25);
      expect(database.sqlite.prepare("SELECT etag FROM sources").get()?.etag).toBe("new-etag");
      const entries = database.sqlite
        .prepare(
          "SELECT count(*) AS total,count(DISTINCT value) AS unique_ids FROM recommendation_jobs, json_each(article_ids)",
        )
        .get();
      expect(entries).toEqual({ total: 25, unique_ids: 25 });
    },
  );

  it("recovers more than one page of pending, expired sent, and expired running jobs", async () => {
    for (let i = 0; i < 18; i++) {
      source(`recovered-${i}`);
      const status = ["pending", "sent", "running"][i % 3]!;
      database.sqlite
        .prepare(
          "INSERT INTO fetch_jobs(id, source_id, generation, status, lease_until, created_at) VALUES (?, ?, 1, ?, ?, ?)",
        )
        .run(
          `job-${i}`,
          `recovered-${i}`,
          status,
          i === 1 ? null : ROUND / 1000 - 1,
          ROUND / 1000 - 7_200,
        );
    }
    source("live");
    database.sqlite
      .prepare(
        "INSERT INTO fetch_jobs(id, source_id, generation, status, lease_until) VALUES ('live-job', 'live', 1, 'sent', ?)",
      )
      .run(ROUND / 1000 + 3_600);
    const fetcher = vi.fn(async () => new Response(feed(1)));
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(18);
    expect(
      database.sqlite.prepare("SELECT COUNT(*) AS n FROM fetch_jobs WHERE status = 'done'").get()
        ?.n,
    ).toBe(18);
    expect(
      database.sqlite.prepare("SELECT status FROM fetch_jobs WHERE id = 'live-job'").get()?.status,
    ).toBe("sent");
  });

  it("repairs a Queue send failure at the next hourly tick", async () => {
    source("unsent");
    vi.mocked(env.JOBS.send).mockRejectedValueOnce(new Error("Queue unavailable"));
    await expect(deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND })).rejects.toThrow(
      "Queue unavailable",
    );
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("pending");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(1))),
    );
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(1);
  });

  it("keeps a consumer's completed state when it runs before dispatch returns", async () => {
    source("fast-consumer");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(1))),
    );
    vi.mocked(env.JOBS.send).mockImplementation(async (message) => {
      if (message.type === "fetch") await deliver(message);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
    expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM articles").get()?.n).toBe(1);
  });

  it("recovers an abandoned pre-send claim after its delivery lease expires", async () => {
    source("abandoned");
    database.sqlite
      .prepare(
        "INSERT INTO fetch_jobs(id, source_id, generation, status, lease_until, created_at) VALUES ('abandoned-job', 'abandoned', 1, 'sent', ?, ?)",
      )
      .run(ROUND / 1000 + 3_600, ROUND / 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(feed(1))),
    );
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    expect(queued).toHaveLength(0);
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    expect(database.sqlite.prepare("SELECT status FROM fetch_jobs").get()?.status).toBe("done");
  });

  it("releases a claim when budget is exhausted without sending or stranding the job", async () => {
    source("pending-budget");
    database.sqlite.exec(
      "INSERT INTO fetch_jobs(id, source_id, generation, status) VALUES ('budget-job', 'pending-budget', 1, 'pending')",
    );
    database.sqlite.exec(
      "INSERT INTO daily_usage(day_utc, reserved_queue_ops) VALUES ('2026-10-18', 8000)",
    );
    const dispatched = await dispatchFetchJob(env.DB, env.JOBS, "budget-job", now / 1000);
    expect(dispatched).toBe(false);
    expect(queued).toHaveLength(0);
    expect(database.sqlite.prepare("SELECT status, lease_until FROM fetch_jobs").get()).toEqual({
      status: "pending",
      lease_until: null,
    });
  });

  it("honors Retry-After and ignores old round messages", async () => {
    source("limited");
    const fetcher = vi.fn(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "7200" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await drain();
    expect(
      database.sqlite.prepare("SELECT last_error_code FROM sources").get()?.last_error_code,
    ).toBe("http_429");
    now += HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + HOUR });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stops dispatch at the daily operation budget and resumes on the next UTC day", async () => {
    source("budget");
    database.sqlite.exec(
      "INSERT INTO daily_usage(day_utc, reserved_queue_ops) VALUES ('2026-10-18', 7996)",
    );
    const fetcher = vi.fn(async () => new Response(feed(1)));
    vi.stubGlobal("fetch", fetcher);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    expect(queued).toHaveLength(0);
    expect(
      database.sqlite.prepare("SELECT reserved_queue_ops FROM daily_usage").get()
        ?.reserved_queue_ops,
    ).toBe(8000);
    now += 24 * HOUR;
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND + 24 * HOUR });
    await drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("structured operational logs", () => {
  it("keeps tick dispatch working when snapshot reading fails and logs no exception details", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    database.state.beforeQuery = (sql) => {
      if (sql.includes("AS lastTick")) throw new Error("private secret");
    };
    await worker.scheduled({ scheduledTime: ROUND, cron: "0 * * * *", noRetry() {} }, env);
    expect(errors).toHaveBeenCalledWith({
      event: "collection_snapshot",
      outcome: "failed",
      errorCode: "snapshot_unavailable",
    });
    expect(logs).toHaveBeenCalledWith({ event: "tick_dispatch", outcome: "success" });
    expect(queued).toHaveLength(1);
    expect(JSON.stringify([...logs.mock.calls, ...errors.mock.calls])).not.toContain(
      "private secret",
    );
  });

  it("logs tick delivery failure without swallowing it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(env.JOBS.send).mockRejectedValueOnce(new Error("private queue detail"));
    await expect(
      worker.scheduled({ scheduledTime: ROUND, cron: "0 * * * *", noRetry() {} }, env),
    ).rejects.toThrow();
    expect(errors).toHaveBeenCalledWith({
      event: "tick_dispatch",
      outcome: "failed",
      errorCode: "queue_send_failed",
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private queue detail");
  });

  it.each([
    [200, "success"],
    [304, "not_modified"],
    [503, "failed"],
  ] as const)("records feed result %i without private fields", async (status, outcome) => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    source("private-source");
    database.sqlite
      .prepare(
        "INSERT INTO fetch_jobs(id,source_id,generation,status,created_at) VALUES ('private-job','private-source',1,'sent',?)",
      )
      .run(now / 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(status === 200 ? feed(0) : null, { status })),
    );
    await deliver({ schemaVersion: 1, type: "fetch", jobId: "private-job" });
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ event: "fetch_result", outcome }));
    expect(JSON.stringify(logs.mock.calls)).not.toContain("private");
    if (status === 503)
      expect(logs).toHaveBeenCalledWith({
        event: "fetch_result",
        outcome: "failed",
        errorCode: "http_503",
      });
  });
});

it("logs stale fetch jobs without identifying data", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  await deliver({ schemaVersion: 1, type: "fetch", jobId: "private-job" });
  expect(logs).toHaveBeenCalledWith({ event: "fetch_result", outcome: "stale" });
  expect(JSON.stringify(logs.mock.calls)).not.toContain("private-job");
});

describe("article summary jobs", () => {
  function seedSummary(status: string, leaseUntil: number | null) {
    const t = Math.floor(now / 1000);
    database.sqlite.exec(`
      INSERT INTO sources(id, title, normalized_url) VALUES ('sum-src', 'S', 'https://tayori.invalid/sum-feed');
      INSERT INTO item_keys(id, source_id, key_hash, first_seen_at) VALUES ('sum-a', 'sum-src', 'h', 1);
      INSERT INTO articles(id, title, url, first_seen_at, expires_at) VALUES ('sum-a', 'A', 'https://tayori.invalid/a', 1, ${t + 86400});
      INSERT INTO article_summaries(article_id, status, lease_until, requested_at) VALUES ('sum-a', '${status}', ${leaseUntil ?? "NULL"}, ${t - 7200});
    `);
  }
  const status = () =>
    database.sqlite
      .prepare("SELECT status, error_code FROM article_summaries WHERE article_id = 'sum-a'")
      .get();

  it("processes a summarize message through the queue handler", async () => {
    seedSummary("queued", null);
    database.sqlite.exec(
      `UPDATE article_summaries SET requested_at = ${Math.floor(now / 1000) - 10}`,
    );
    const body = `<html><body><article><p>${"記事の本文です。".repeat(60)}</p></article></body></html>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "text/html" } })),
    );
    env.AI = { run: vi.fn(async () => ({ response: "- 要点" })) } as unknown as Ai;
    await deliver({
      schemaVersion: 1,
      type: "summarize",
      articleId: "sum-a",
      requestedAt: Math.floor(now / 1000) - 10,
    });
    expect(status()).toEqual({ status: "done", error_code: null });
  });

  it("rejects a summarize message without a valid article id", async () => {
    await expect(
      deliver({ schemaVersion: 1, type: "summarize", articleId: "x".repeat(101), requestedAt: 1 }),
    ).rejects.toThrow("Invalid queue message");
  });

  it("rejects a summarize message without the request time", async () => {
    await expect(
      deliver({
        schemaVersion: 1,
        type: "summarize",
        articleId: "sum-a",
      } as unknown as QueueMessage),
    ).rejects.toThrow("Invalid queue message");
  });

  it("expires stale summary leases on the hourly tick", async () => {
    seedSummary("running", Math.floor(now / 1000) - 1);
    await deliver({ schemaVersion: 1, type: "tick", scheduledAt: ROUND });
    expect(status()).toEqual({ status: "failed", error_code: "TIMEOUT" });
  });
});
