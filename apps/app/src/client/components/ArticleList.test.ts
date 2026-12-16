import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ArticleList } from "./ArticleList";
import type { Article } from "../types";
const article: Article = {
  id: "a1",
  sourceId: "s1",
  sourceTitle: "購読",
  title: "保持する記事",
  url: "https://tayori.invalid/article",
  author: null,
  summary: null,
  clefScore: null,
  summaryStatus: null,
  publishedAt: null,
  expiresAt: "2026-11-13T00:00:00Z",
  read: false,
  starred: false,
  readLater: false,
  saved: false,
  version: 1,
};
const emptyState = { title: "empty-result-title", description: "empty-result-description" };
const props = {
  emptyState,
  articles: [],
  nextCursor: null,
  selectedArticleIds: [],
  selectionDisabled: false,
  onToggleSelection: vi.fn(),
  onUpdate: vi.fn(),
  onLoadMore: vi.fn(),
  onRetry: vi.fn(),
};
describe("article list feedback", () => {
  it("shows Clef scores including zero only for scored articles", () => {
    const render = (clefScore: number | null) =>
      renderToStaticMarkup(
        createElement(ArticleList, { ...props, articles: [{ ...article, clefScore }] }),
      );
    expect(render(null)).not.toContain("Clef");
    expect(render(0)).toContain("Clef 0%");
    expect(render(0.69999)).toContain("Clef 69.9%");
  });
  it.each([
    [null, "AI要約"],
    ["queued", "要約待ち"],
    ["running", "要約中"],
    ["done", "要約を表示"],
    ["failed", "要約に失敗"],
  ] as const)("shows the summary action for %s alongside the feed text", (summaryStatus, label) => {
    const html = renderToStaticMarkup(
      createElement(ArticleList, {
        ...props,
        articles: [{ ...article, summary: "フィードの説明", summaryStatus }],
      }),
    );
    expect(html).toContain("フィードの説明");
    expect(html).toContain(label);
    expect(html).toContain('aria-expanded="false"');
  });
  it("does not claim an empty result or render old articles before a view finishes loading", () => {
    const html = renderToStaticMarkup(
      createElement(ArticleList, { ...props, articles: [article], loading: "initial" }),
    );
    expect(html).toContain("記事を読み込んでいます…");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("保持する記事");
    expect(html).not.toContain(emptyState.title);
    expect(html).not.toContain(emptyState.description);
  });
  it("distinguishes a failed request from an empty result and offers retry", () => {
    const html = renderToStaticMarkup(
      createElement(ArticleList, { ...props, error: "接続を確認してください" }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("再試行");
    expect(html).not.toContain(emptyState.title);
    expect(html).not.toContain(emptyState.description);
  });
  it("renders the empty result only after a successful request with zero articles", () => {
    const html = renderToStaticMarkup(createElement(ArticleList, props));
    expect(html).toContain(`<h2 class="card-title mt-2">${emptyState.title}</h2>`);
    expect(html).toContain(emptyState.description);
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain('role="alert"');
  });
  it("keeps existing articles during append and after append errors", () => {
    const loading = renderToStaticMarkup(
      createElement(ArticleList, { ...props, articles: [article], loading: "append" }),
    );
    expect(loading).toContain("次の記事を読み込んでいます…");
    expect(loading).toContain("保持する記事");
    const failed = renderToStaticMarkup(
      createElement(ArticleList, { ...props, articles: [article], error: "通信失敗" }),
    );
    expect(failed).toContain("前回取得した内容");
    expect(failed).toContain("保持する記事");
  });
  it("announces refreshes without discarding articles and keeps background refresh visually quiet", () => {
    expect(
      renderToStaticMarkup(
        createElement(ArticleList, { ...props, articles: [article], loading: "refresh" }),
      ),
    ).toContain("記事一覧を更新しています…");
    const background = renderToStaticMarkup(
      createElement(ArticleList, { ...props, articles: [article], busy: true }),
    );
    expect(background).toContain('aria-busy="true"');
    expect(background).not.toContain("loading-spinner");
    expect(background).toContain("保持する記事");
  });
});
