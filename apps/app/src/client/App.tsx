import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { LuPanelLeftOpen, LuRefreshCw } from "react-icons/lu";
import { articleEmptyState } from "./lib/article-empty-state";
import { BulkSummary } from "./components/BulkSummary";
import { ArticleList } from "./components/ArticleList";
import { Sidebar } from "./components/Sidebar";
import { SidebarPanel } from "./components/SidebarPanel";
import { getMutationState, request } from "./lib/api-client";
import { startForegroundSync } from "./lib/foreground-sync";
import { loadArticleWindow } from "./lib/article-window";
import { SourceSettingsDialog } from "./components/SourceSettingsDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { parseOpmlFile } from "./lib/opml";
import { importOpmlRows, summarizeImport, type ImportRow } from "./lib/opml-import";
import { humanError } from "./lib/errors";
import { markArticlesRead, type MarkReadResult } from "./lib/mark-read";
import {
  ALL_ARTICLES,
  navigationHref,
  navigationKey,
  readNavigation,
  scopeLabels,
  validateNavigation,
  type NavigationView,
} from "./lib/navigation";
import type { Article, Folder, FolderDialog, ImportOutline, Page, Source } from "./types";

/** Owns application state and API actions, then composes the main interface. */
export function App() {
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const [desktop, setDesktop] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  const [sidebarOpen, setSidebarOpen] = useState(desktop);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const articleHeadingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)");
    const change = () => {
      setDesktop(media.matches);
      setSidebarOpen(media.matches);
    };
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const dismissSidebar = () => {
    setSidebarOpen(false);
    requestAnimationFrame(() => sidebarToggleRef.current?.focus({ preventScroll: true }));
  };
  const finishNavigation = () => {
    if (!desktop) {
      setSidebarOpen(false);
      requestAnimationFrame(() => articleHeadingRef.current?.focus());
    }
  };
  const [navigation, setNavigation] = useState(() => readNavigation(window.location.href));
  const { scope, folderId, sourceId, sort = "newest" } = navigation;
  const navigationRef = useRef(navigation);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const folderMutationRef = useRef(false);
  const [sources, setSources] = useState<Source[]>([]);
  const [sourceDialog, setSourceDialog] = useState<Source | null>(null);
  const [collectionSettingsOpen, setCollectionSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<"source" | "opml" | null>(
    null,
  );
  const dialogOpenRef = useRef(false);
  useLayoutEffect(() => {
    dialogOpenRef.current = !!folderDialog || !!sourceDialog || collectionSettingsOpen;
  }, [folderDialog, sourceDialog, collectionSettingsOpen]);
  const [articles, setArticles] = useState<Article[]>([]);
  const updateSummaryStatus = useCallback((id: string, summaryStatus: Article["summaryStatus"]) => {
    setArticles((items) =>
      items.map((article) => (article.id === id ? { ...article, summaryStatus } : article)),
    );
  }, []);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [retentionDays, setRetentionDays] = useState(7);
  const [status, setStatus] = useState<{
    activeSources: number;
    failingSources: number;
    lastTickAt: string | null;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeError, setNoticeError] = useState(false);
  const [importItems, setImportItems] = useState<ImportOutline[] | null>(null);
  const [importSummary, setImportSummary] = useState("");
  const [importRows, setImportRows] = useState<ImportRow[]>([]);
  const importingRef = useRef(false);
  const parsingImportRef = useRef(false);
  const importFileGenerationRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [markingRead, setMarkingRead] = useState(false);
  const markingReadRef = useRef(false);
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>([]);
  const selectedArticleIdsRef = useRef<string[]>([]);
  const changeSelection = useCallback((ids: string[]) => {
    selectedArticleIdsRef.current = ids;
    setSelectedArticleIds(ids);
  }, []);
  const [updatingArticles, setUpdatingArticles] = useState(0);
  const updatingArticlesRef = useRef(0);
  const [markReadResult, setMarkReadResult] = useState<MarkReadResult | null>(null);
  const [reloading, setReloading] = useState(false);
  const [listFeedback, setListFeedback] = useState<{
    view: string;
    mode: "refresh" | "append" | "background";
    showProgress: boolean;
    error: string | null;
  } | null>(null);
  const reloadingRef = useRef(false);
  const [loadedView, setLoadedView] = useState<string | null>(null);
  const loadedViewRef = useRef<string | null>(null);
  const reloadVersion = useRef(0);
  const currentView = navigationKey(navigation);
  const currentViewRef = useRef(currentView);
  const navigate = useCallback(
    (next: NavigationView, mode: "push" | "replace" = "push") => {
      const href = navigationHref(next, window.location.href);
      const currentHref = `${location.pathname}${location.search}${location.hash}`;
      if (href !== currentHref)
        window.history[mode === "replace" ? "replaceState" : "pushState"](null, "", href);
      if (navigationKey(next) === currentViewRef.current) return;
      // Invalidate pending reads immediately, including the interval before React commits.
      currentViewRef.current = navigationKey(next);
      navigationRef.current = next;
      ++reloadVersion.current;
      reloadingRef.current = true;
      setNavigation(next);
      setArticles([]);
      setNextCursor(null);
      setLoadedView(null);
      changeSelection([]);
    },
    [changeSelection],
  );
  useEffect(() => {
    navigate(readNavigation(window.location.href), "replace");
    const onPopState = () => {
      navigate(readNavigation(window.location.href), "replace");
      if (!window.matchMedia("(min-width: 1024px)").matches) {
        setSidebarOpen(false);
        requestAnimationFrame(() => articleHeadingRef.current?.focus());
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [navigate]);
  const articleCountRef = useRef(articles.length);
  useLayoutEffect(() => {
    articleCountRef.current = articles.length;
  }, [articles.length]);
  useLayoutEffect(() => {
    currentViewRef.current = currentView;
    changeSelection([]);
    ++reloadVersion.current;
    reloadingRef.current = true;
    setReloading(true);
  }, [currentView, changeSelection]);
  useLayoutEffect(() => {
    loadedViewRef.current = loadedView;
  }, [loadedView]);

  /** Reloads data in parallel and confirms success only when the current view accepts the result. */
  const reload = useCallback(
    async (
      append = false,
      background = false,
      clearNotice = true,
      showProgress = false,
      onFailure?: () => void,
    ): Promise<boolean> => {
      const selection = { scope, folderId, sourceId, sort };
      const view = navigationKey(selection);
      if (view !== currentViewRef.current) return false;
      if (
        append &&
        (reloadingRef.current ||
          markingReadRef.current ||
          loadedViewRef.current !== view ||
          !nextCursor)
      )
        return false;
      const version = ++reloadVersion.current;
      const mutationVersion = getMutationState().version;
      reloadingRef.current = true;
      setReloading(true);
      setListFeedback({
        view,
        mode: background ? "background" : append ? "append" : "refresh",
        showProgress,
        error: null,
      });
      try {
        const query = new URLSearchParams({ scope, limit: "50" });
        if (sort === "score") query.set("sort", sort);
        if (folderId) query.set("folderId", folderId);
        if (sourceId) query.set("sourceId", sourceId);
        if (append && nextCursor) query.set("cursor", nextCursor);
        const [folderResult, sourceResult, me, statusResult, articleResult] = await Promise.all([
          request<Page<Folder[]>>("/folders"),
          request<Page<Source[]>>("/sources"),
          request<Page<{ retentionDays: number }>>("/me"),
          request<
            Page<{ activeSources: number; failingSources: number; lastTickAt: string | null }>
          >("/status"),
          background
            ? loadArticleWindow<Article>(articleCountRef.current, (limit, cursor) => {
                const pageQuery = new URLSearchParams(query);
                pageQuery.set("limit", String(limit));
                if (cursor) pageQuery.set("cursor", cursor);
                return request<Page<Article[]>>(`/articles?${pageQuery}`);
              })
            : request<Page<Article[]>>(`/articles?${query}`),
        ]);
        if (version !== reloadVersion.current || view !== currentViewRef.current) return false;
        if (background && (mutationVersion !== getMutationState().version || dialogOpenRef.current))
          return false;
        setFolders(folderResult.data);
        setSources(sourceResult.data);
        const valid = validateNavigation(selection, folderResult.data, sourceResult.data);
        if (navigationKey(valid) !== view) {
          navigate(valid, "replace");
          return false;
        }
        setRetentionDays(me.data.retentionDays);
        setStatus(statusResult.data);
        setArticles((current) =>
          append ? [...current, ...articleResult.data] : articleResult.data,
        );
        if (!append) {
          const visibleIds = new Set(articleResult.data.map((article) => article.id));
          changeSelection(selectedArticleIdsRef.current.filter((id) => visibleIds.has(id)));
        }
        setNextCursor(articleResult.nextCursor ?? null);
        setLoadedView(view);
        if (clearNotice) {
          setNotice("");
          setNoticeError(false);
        }
        return true;
      } catch (error) {
        if (version !== reloadVersion.current || view !== currentViewRef.current) return false;
        if (background && mutationVersion !== getMutationState().version) return false;
        setListFeedback({
          view,
          mode: background ? "background" : append ? "append" : "refresh",
          showProgress,
          error: humanError(error),
        });
        onFailure?.();
        return false;
      } finally {
        if (version === reloadVersion.current && view === currentViewRef.current) {
          reloadingRef.current = false;
          setReloading(false);
        }
      }
    },
    [scope, sort, folderId, sourceId, nextCursor, changeSelection, navigate],
  );

  useEffect(() => {
    void reload(false, false, false);
  }, [scope, sort, folderId, sourceId]);

  /** Displays the result of an action in the page notification. */
  const tell = (message: string, error = false) => {
    setNotice(message);
    setNoticeError(error);
  };
  /** Updates an article's read or saved state, then reloads the list. */
  const updateArticle = async (
    article: Article,
    changes: Record<string, unknown>,
    message: string,
  ) => {
    if (markingReadRef.current) return;
    updatingArticlesRef.current++;
    setUpdatingArticles((count) => count + 1);
    try {
      await request(`/articles/${encodeURIComponent(article.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...changes, expectedVersion: article.version }),
      });
      tell(message);
      await latestReload.current();
    } catch (error) {
      tell(humanError(error), true);
    } finally {
      updatingArticlesRef.current--;
      setUpdatingArticles((count) => count - 1);
    }
  };

  /** Creates or updates a folder from the folder dialog form. */
  const saveFolder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (folderMutationRef.current) return;
    folderMutationRef.current = true;
    setFolderBusy(true);
    const form = event.currentTarget;
    const values = new FormData(form);
    try {
      const parentId = values.get("parentId") || null;
      if (folderDialog?.mode === "edit") {
        await request(`/folders/${encodeURIComponent(folderDialog.folder.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ name: values.get("name"), parentId }),
        });
        tell("フォルダ設定を更新しました");
      } else {
        await request("/folders", {
          method: "POST",
          body: JSON.stringify({ name: values.get("name"), parentId }),
        });
        tell("フォルダを作成しました");
      }
      setFolderDialog(null);
      form.reset();
      await reload();
    } finally {
      folderMutationRef.current = false;
      setFolderBusy(false);
    }
  };

  /** Deletes only the folder, retaining its feeds and articles at the parent level. */
  const deleteFolder = async (folder: Folder) => {
    if (folderMutationRef.current) throw new Error("FOLDER_BUSY");
    folderMutationRef.current = true;
    setFolderBusy(true);
    try {
      await request(`/folders/${encodeURIComponent(folder.id)}`, { method: "DELETE" });
      // A read started before the deletion must not restore the old folder tree.
      ++reloadVersion.current;
      setFolderDialog(null);
      setFolders((current) =>
        current
          .filter((item) => item.id !== folder.id)
          .map((item) =>
            item.parentId === folder.id ? { ...item, parentId: folder.parentId } : item,
          ),
      );
      setSources((current) =>
        current.map((source) =>
          source.folderId === folder.id ? { ...source, folderId: folder.parentId } : source,
        ),
      );
      if (navigationRef.current.folderId === folder.id) {
        // Changing the view triggers a guarded reload for its new parent (or all articles).
        setArticles([]);
        setNextCursor(null);
        setLoadedView(null);
        changeSelection([]);
        navigate({ scope: "all", folderId: folder.parentId, sourceId: null }, "replace");
      } else {
        await latestReload.current();
      }
    } finally {
      folderMutationRef.current = false;
      setFolderBusy(false);
    }
  };

  /** Moves a folder within its current sibling group in one atomic server operation. */
  const moveFolder = async (id: string, direction: "up" | "down") => {
    if (folderMutationRef.current) return;
    folderMutationRef.current = true;
    setFolderBusy(true);
    try {
      await request(`/folders/${encodeURIComponent(id)}/move`, {
        method: "POST",
        body: JSON.stringify({ direction }),
      });
      await latestReload.current();
    } catch (error) {
      await latestReload.current();
      throw error;
    } finally {
      folderMutationRef.current = false;
      setFolderBusy(false);
    }
  };

  const relocateItem = async (kind: "folder" | "source", id: string, parentId: string | null) => {
    if (folderMutationRef.current) throw new Error("FOLDER_BUSY");
    folderMutationRef.current = true;
    setFolderBusy(true);
    try {
      await request(`/${kind === "folder" ? "folders" : "sources"}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(kind === "folder" ? { parentId } : { folderId: parentId }),
      });
      let reloadFailed = false;
      const refreshed = await latestReload.current(false, false, true, false, () => {
        reloadFailed = true;
      });
      if (reloadFailed)
        tell(
          "移動しましたが、一覧を更新できませんでした。更新ボタンで再読み込みしてください。",
          true,
        );
      else if (refreshed) tell("移動しました");
    } catch (error) {
      await latestReload.current();
      throw error;
    } finally {
      folderMutationRef.current = false;
      setFolderBusy(false);
    }
  };

  /** Creates a feed from the add-feed form. */
  const createSource = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    await request("/sources", {
      method: "POST",
      body: JSON.stringify({
        url: values.get("url"),
        scoringEnabled: values.get("scoringEnabled") === "true",
        autoSummary: values.get("autoSummary"),
        title: values.get("title") || undefined,
        folderId: values.get("folderId") || null,
      }),
    });
    form.reset();
    tell("購読先を登録しました。記事はバックグラウンドで取得されます。");
    await reload();
  };

  /** Parses a selected OPML file and stores its feeds for import confirmation. */
  const handleOpmlFile = async (file: File | undefined) => {
    if (!file || importingRef.current) return;
    const generation = ++importFileGenerationRef.current;
    parsingImportRef.current = true;
    setImportItems(null);
    setImportRows([]);
    setImportSummary("OPMLを確認中…");
    try {
      const items = await parseOpmlFile(file);
      if (generation !== importFileGenerationRef.current) return;
      setImportItems(items);
      setImportRows(items.map((outline) => ({ outline, status: "pending" })));
      setImportSummary(`${items.length}件の購読先を確認しました`);
    } catch (error) {
      if (generation !== importFileGenerationRef.current) return;
      setImportItems(null);
      setImportRows([]);
      setImportSummary("");
      throw error;
    } finally {
      if (generation === importFileGenerationRef.current) parsingImportRef.current = false;
    }
  };

  /** Imports confirmed feeds and retains failed or unprocessed entries for retry. */
  const importOpml = async () => {
    if (!importItems?.length || importingRef.current || parsingImportRef.current) return;
    importingRef.current = true;
    setBusy(true);
    try {
      const result = await importOpmlRows(importRows, (rows) => {
        setImportRows(rows);
        setImportSummary(summarizeImport(rows));
      });
      const remaining = result.rows.filter(
        (row) => row.status === "pending" || row.status === "error",
      );
      setImportRows(result.rows);
      setImportItems(remaining.length ? remaining.map((row) => row.outline) : null);
      setImportSummary(
        `${remaining.length ? "取り込みは未完了です。" : "すべて取り込みました。"}${summarizeImport(result.rows)}${result.interrupted ? `。${result.interrupted}` : ""}`,
      );
      await reload();
    } finally {
      importingRef.current = false;
      setBusy(false);
    }
  };

  const latestReload = useRef(reload);
  useLayoutEffect(() => {
    latestReload.current = reload;
  }, [reload]);

  useEffect(() => {
    const stop = startForegroundSync({
      window,
      document,
      canSync: () =>
        !reloadingRef.current &&
        !markingReadRef.current &&
        updatingArticlesRef.current === 0 &&
        !importingRef.current &&
        !parsingImportRef.current &&
        !folderMutationRef.current &&
        !dialogOpenRef.current &&
        getMutationState().pending === 0,
      sync: () => latestReload.current(false, true, false),
    });
    return () => {
      stop();
      ++reloadVersion.current;
    };
  }, []);

  /** Updates selection only for the current loaded view, never during a bulk operation. */
  const toggleArticleSelection = (id: string) => {
    if (
      markingReadRef.current ||
      reloadingRef.current ||
      loadedViewRef.current !== currentViewRef.current
    )
      return;
    if (!articles.some((article) => article.id === id)) return;
    const ids = selectedArticleIdsRef.current;
    changeSelection(
      ids.includes(id) ? ids.filter((selectedId) => selectedId !== id) : [...ids, id],
    );
  };

  /** Snapshots only selected articles, retaining unconfirmed IDs independently of later selections. */
  const markSelectedRead = async (retry = false) => {
    if (markingReadRef.current || updatingArticlesRef.current > 0) return;
    if (!retry && (reloadingRef.current || loadedViewRef.current !== currentViewRef.current))
      return;
    const selectedIds = new Set(selectedArticleIdsRef.current);
    const ids = retry
      ? (markReadResult?.remainingIds ?? [])
      : [
          ...new Set(
            articles.filter((article) => selectedIds.has(article.id)).map((article) => article.id),
          ),
        ];
    if (!ids.length) return;
    markingReadRef.current = true;
    setMarkingRead(true);
    const previousCompleted = retry ? (markReadResult?.completed ?? 0) : 0;
    const previousUpdated = retry ? (markReadResult?.updated ?? 0) : 0;
    try {
      const result = await markArticlesRead(ids);
      const completedIds = new Set(ids.slice(0, result.completed));
      changeSelection(selectedArticleIdsRef.current.filter((id) => !completedIds.has(id)));
      setMarkReadResult({
        ...result,
        completed: previousCompleted + result.completed,
        updated: previousUpdated + result.updated,
      });
      await latestReload.current();
    } finally {
      markingReadRef.current = false;
      setMarkingRead(false);
    }
  };

  const viewReady = loadedView === currentView;
  const currentFeedback = listFeedback?.view === currentView ? listFeedback : null;
  const listLoading =
    reloading || (!viewReady && !currentFeedback?.error)
      ? !viewReady
        ? "initial"
        : currentFeedback?.mode === "background" && !currentFeedback.showProgress
          ? null
          : currentFeedback?.mode === "append"
            ? "append"
            : "refresh"
      : null;
  const emptyState = articleEmptyState({ scope, folderId, sourceId, folders, sources });

  const heading = sourceId
    ? sources.find((item) => item.id === sourceId)?.title
    : folderId
      ? folders.find((item) => item.id === folderId)?.name
      : scopeLabels[scope];

  return (
    <div
      data-theme="light"
      data-sidebar-open={sidebarOpen}
      className="tayori-shell bg-base-200 text-base-content"
    >
      <div className="tayori-main-content flex min-h-screen flex-col">
        {!sidebarOpen && (
          <button
            ref={sidebarToggleRef}
            className="absolute left-4 top-4 btn btn-square btn-ghost btn-sm bg-base-100/90"
            onClick={() => {
              setSidebarOpen(true);
              requestAnimationFrame(() => document.getElementById("tayori-sidebar-close")?.focus());
            }}
            aria-label="サイドバーを開く"
            aria-expanded={sidebarOpen}
            aria-controls="tayori-sidebar"
            title="サイドバーを開く"
          >
            <LuPanelLeftOpen aria-hidden="true" />
          </button>
        )}
        <main className="tayori-reader mx-auto w-full max-w-4xl flex-1 px-6 py-12 sm:px-12 sm:py-14 lg:px-16">
          <div className="tayori-reader-header mb-6 flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <h1
                ref={articleHeadingRef}
                tabIndex={-1}
                className="text-3xl font-bold tracking-tight"
              >
                {heading}
              </h1>
              {scope === "recommended" && (
                <select
                  aria-label="おすすめの並び順"
                  className="select select-sm w-auto"
                  value={sort}
                  disabled={markingRead}
                  onChange={(event) =>
                    navigate({
                      ...navigation,
                      sort: event.currentTarget.value === "score" ? "score" : "newest",
                    })
                  }
                >
                  <option value="newest">新着順</option>
                  <option value="score">Clefスコア順</option>
                </select>
              )}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button
                ref={refreshButtonRef}
                className="btn btn-ghost btn-sm"
                onClick={() => void reload()}
                aria-label="更新"
              >
                <LuRefreshCw />
                <span>更新</span>
              </button>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => void markSelectedRead()}
                disabled={
                  !selectedArticleIds.length ||
                  reloading ||
                  loadedView !== currentView ||
                  markingRead ||
                  updatingArticles > 0 ||
                  !!markReadResult?.remainingIds.length
                }
              >
                {markingRead ? "既読にしています…" : `既読（${selectedArticleIds.length}件）`}
              </button>
              <button
                className="btn btn-ghost btn-sm"
                disabled={markingRead || !selectedArticleIds.length}
                onClick={() => {
                  if (!markingReadRef.current) changeSelection([]);
                }}
              >
                解除
              </button>
            </div>
          </div>

          {notice && (
            <div
              role="status"
              className={`alert mb-5 ${noticeError ? "alert-error" : "alert-info"}`}
            >
              <span>{notice}</span>
            </div>
          )}
          {markReadResult && (
            <div
              role="status"
              className={`alert mb-5 ${markReadResult.remainingIds.length ? "alert-error" : "alert-info"}`}
            >
              <span>
                選択した記事のうち{markReadResult.updated}件を既読にしました。
                {markReadResult.completed > markReadResult.updated &&
                  `削除済みなどの${markReadResult.completed - markReadResult.updated}件は更新対象外でした。`}
                {markReadResult.remainingIds.length > 0 &&
                  `前回選択した記事（現在の一覧にない記事も含む）のうち、残り${markReadResult.remainingIds.length}件は処理を確認できていません。${humanError(markReadResult.error)}`}
              </span>
              {markReadResult.remainingIds.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  <button
                    className="btn btn-sm"
                    disabled={markingRead || updatingArticles > 0}
                    onClick={() => void markSelectedRead(true)}
                  >
                    残り{markReadResult.remainingIds.length}件を再試行
                  </button>
                  <button
                    className="btn btn-ghost btn-sm"
                    disabled={markingRead}
                    onClick={() => {
                      if (!markingReadRef.current) setMarkReadResult(null);
                    }}
                  >
                    残りの処理を取り消す
                  </button>
                </div>
              ) : (
                <button className="btn btn-ghost btn-sm" onClick={() => setMarkReadResult(null)}>
                  閉じる
                </button>
              )}
            </div>
          )}

          {(folderId || sourceId) && viewReady && (
            <BulkSummary
              key={currentView}
              articles={articles}
              selectedIds={selectedArticleIds}
              disabled={reloading || !!currentFeedback?.error}
              onStatus={updateSummaryStatus}
            />
          )}

          <ArticleList
            onSummaryStatus={updateSummaryStatus}
            articles={viewReady ? articles : []}
            nextCursor={viewReady ? nextCursor : null}
            loading={listLoading}
            busy={reloading}
            error={currentFeedback?.error}
            emptyState={emptyState}
            onRetry={() =>
              void reload(
                currentFeedback?.mode === "append",
                currentFeedback?.mode === "background",
                true,
                true,
              )
            }
            loadMoreDisabled={reloading || markingRead || loadedView !== currentView}
            updatesDisabled={markingRead || !viewReady}
            selectedArticleIds={selectedArticleIds}
            selectionDisabled={reloading || markingRead || loadedView !== currentView}
            onToggleSelection={toggleArticleSelection}
            onUpdate={updateArticle}
            onLoadMore={() => void reload(true)}
          />
        </main>
      </div>

      <SidebarPanel open={sidebarOpen} desktop={desktop} onDismiss={dismissSidebar}>
        <Sidebar
          scope={scope}
          folderId={folderId}
          sourceId={sourceId}
          folders={folders}
          sources={sources}
          status={status}
          retentionDays={retentionDays}
          folderDialog={folderDialog}
          folderBusy={folderBusy}
          onScopeChange={(nextScope) => {
            navigate({ scope: nextScope, folderId: null, sourceId: null });
            finishNavigation();
          }}
          onSelectFolder={(id) => {
            navigate({ scope: "all", folderId: id, sourceId: null });
            finishNavigation();
          }}
          onSelectSource={(id) => {
            navigate({ scope: "all", folderId: null, sourceId: id });
            finishNavigation();
          }}
          onOpenFolderDialog={(dialog) => {
            if (!folderMutationRef.current) setFolderDialog(dialog);
          }}
          onCloseFolderDialog={() => {
            if (!folderMutationRef.current) setFolderDialog(null);
          }}
          onSaveFolder={saveFolder}
          onMoveFolder={moveFolder}
          onRelocateItem={relocateItem}
          onDeleteFolder={deleteFolder}
          onOpenSourceDialog={setSourceDialog}
          onOpenCollectionSettings={() => {
            setSettingsInitialSection(null);
            setCollectionSettingsOpen(true);
          }}
          onOpenAddSource={() => {
            setSettingsInitialSection("source");
            setCollectionSettingsOpen(true);
          }}
          onOpenImportOpml={() => {
            setSettingsInitialSection("opml");
            setCollectionSettingsOpen(true);
          }}
        />
      </SidebarPanel>
      {collectionSettingsOpen && (
        <SettingsDialog
          onInterestsSaved={() => {
            void reload();
          }}
          initialSection={settingsInitialSection}
          folders={folders}
          sources={sources}
          importItems={importItems}
          importSummary={importSummary}
          importRows={importRows}
          busy={busy}
          onClose={() => setCollectionSettingsOpen(false)}
          onRestoreSource={async (id) => {
            const { data } = await request<Page<Source>>(
              `/sources/${encodeURIComponent(id)}/restore`,
              { method: "POST" },
            );
            setSources((current) =>
              current.map((source) => (source.id === id ? { ...source, ...data } : source)),
            );
            void latestReload.current();
          }}
          onCreateSource={createSource}
          onImportFile={handleOpmlFile}
          onImportOpml={() => void importOpml()}
        />
      )}
      {sourceDialog && (
        <SourceSettingsDialog
          key={sourceDialog.id}
          source={sourceDialog}
          folders={folders}
          onClose={() => setSourceDialog(null)}
          onFallbackFocus={() => {
            if (desktop) refreshButtonRef.current?.focus({ preventScroll: true });
            else document.getElementById("tayori-sidebar-close")?.focus();
          }}
          onConflict={async () => {
            if (!(await latestReload.current(false, false, false)))
              throw new Error("SOURCE_REFRESH_FAILED");
          }}
          onCommitted={async (id, archived) => {
            if (archived && navigationRef.current.sourceId === id)
              navigate(ALL_ARTICLES, "replace");
            await latestReload.current();
          }}
        />
      )}
    </div>
  );
}
