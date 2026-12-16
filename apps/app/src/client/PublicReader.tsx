import { useEffect, useState } from "react";
import { LuLogIn, LuSparkles } from "react-icons/lu";
import type { PublicNavigation, PublicPage } from "../public-types";
import { ArticleLink, ArticleMeta } from "./components/ArticleHeading";

async function get<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch("/api/public/" + path, {
    signal,
    credentials: "omit",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Unavailable");
  return response.json();
}

function ArticlePage({ query }: { query: string }) {
  const [page, setPage] = useState<PublicPage>();
  const [cursor, setCursor] = useState("");
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const loading = !error && (!page || page.nextCursor === cursor);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    if (cursor) params.set("cursor", cursor);
    get<PublicPage>("articles?" + params, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setPage((previous) => ({ ...result, data: [...(previous?.data ?? []), ...result.data] }));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [cursor, query, retry]);
  return (
    <section aria-label="記事一覧" aria-busy={loading}>
      {page?.data.map((article) => (
        <article
          key={article.id}
          className="tayori-article card min-w-0 wrap-anywhere rounded-none"
        >
          <div className="card-body">
            <div className="flex flex-wrap items-center gap-2 text-xs text-base-content/75">
              <ArticleMeta
                sourceTitle={article.sourceTitle}
                date={article.publishedAt}
                clefScore={article.clefScore}
              />
            </div>
            <ArticleLink title={article.title} url={article.url} />
            {article.summary && (
              <details className="mt-1 text-sm">
                <summary className="w-fit cursor-pointer text-primary">
                  <LuSparkles className="mr-1 inline" aria-hidden />
                  AI要約
                </summary>
                <p className="mt-2 border-l-2 border-primary/30 pl-3 whitespace-pre-line leading-7">
                  {article.summary}
                </p>
              </details>
            )}
          </div>
        </article>
      ))}
      <div className="py-8 text-center text-sm" role="status">
        {loading ? (
          "記事を読み込んでいます…"
        ) : error ? (
          <>
            記事を読み込めませんでした。
            <button
              className="btn btn-sm"
              onClick={() => {
                setError(false);
                setRetry(retry + 1);
              }}
            >
              再試行
            </button>
          </>
        ) : page?.nextCursor ? (
          <button className="btn btn-outline" onClick={() => setCursor(page.nextCursor!)}>
            さらに読み込む
          </button>
        ) : (
          !page?.data.length && "表示できる記事はありません。"
        )}
      </div>
    </section>
  );
}

export function PublicReader() {
  const [nav, setNav] = useState<PublicNavigation>();
  const [error, setError] = useState(false);
  const [scope, setScope] = useState("all");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    get<PublicNavigation>("navigation", controller.signal)
      .then(setNav)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => {
      controller.abort();
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  const query = new URLSearchParams(filter);
  query.set("scope", scope);
  const folders = new Map(nav?.folders.map((f) => [f.id, f]));
  function path(id: string) {
    const labels: string[] = [];
    let folder = folders.get(id);
    while (folder && labels.length < folders.size) {
      labels.unshift(folder.name);
      folder = folder.parentId ? folders.get(folder.parentId) : undefined;
    }
    return labels.join(" / ");
  }
  return (
    <div className="tayori-shell min-h-screen" data-theme="light">
      <main className="mx-auto max-w-3xl px-5 sm:px-8">
        <header className="flex items-center justify-between py-5 sm:py-7">
          <h1 className="flex items-center gap-2 text-xl font-bold">
            <img src="/favicon.ico" width="28" height="28" alt="" />
            Tayori
          </h1>
          <a className="btn btn-sm btn-ghost text-primary" href="https://app.tayori.moz-sec.com/">
            <LuLogIn aria-hidden />
            ログイン
          </a>
        </header>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-base-300 pb-3">
          <div className="flex gap-1">
            {Object.entries({ all: "すべての記事", recommended: "おすすめ" }).map(
              ([value, label]) => (
                <button
                  key={value}
                  className={`btn btn-sm ${scope === value ? "btn-primary" : "btn-ghost"}`}
                  aria-pressed={scope === value}
                  onClick={() => setScope(value)}
                >
                  {label}
                </button>
              ),
            )}
          </div>
          <select
            aria-label="フォルダ・購読先で絞り込み"
            className="select select-sm w-full sm:w-64"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="">すべての購読先</option>
            <optgroup label="フォルダ">
              {nav?.folders.map((f) => (
                <option key={f.id} value={"folderId=" + f.id}>
                  {path(f.id)}
                </option>
              ))}
            </optgroup>
            <optgroup label="購読先">
              {nav?.sources.map((s) => (
                <option key={s.id} value={"sourceId=" + s.id}>
                  {s.title}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
        {error && (
          <p role="alert">
            購読先を読み込めませんでした。
            <button className="link" onClick={() => location.reload()}>
              再読み込み
            </button>
          </p>
        )}
        <ArticlePage key={query.toString()} query={query.toString()} />
      </main>
    </div>
  );
}
