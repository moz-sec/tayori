import { useCallback, useEffect, useRef, useState } from "react";
import type { Article } from "../types";
import { fetchSummary, isSummaryInProgress, requestSummary } from "./summary";
import { SummaryPoller, type SummaryView } from "./summary-poller";

/** Connects one article card to a SummaryPoller; the poller stops when the card unmounts. */
export function useArticleSummary(articleId: string, initialStatus: Article["summaryStatus"]) {
  const [view, setView] = useState<SummaryView>({ phase: "idle", summary: null, error: null });
  const pollerRef = useRef<SummaryPoller | null>(null);

  useEffect(() => {
    const poller = new SummaryPoller({
      request: requestSummary,
      fetch: fetchSummary,
      setTimeout: (handler, ms) => setTimeout(handler, ms),
      clearTimeout: (id) => clearTimeout(id),
      now: () => Date.now(),
      onChange: setView,
    });
    pollerRef.current = poller;
    // A summary that was already being made when the list loaded is followed to completion.
    if (isSummaryInProgress(initialStatus)) void poller.load(articleId);
    return () => {
      poller.dispose();
      pollerRef.current = null;
    };
    // initialStatus only seeds the first load; later list refreshes must not restart polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [articleId]);

  const request = useCallback(() => void pollerRef.current?.start(articleId), [articleId]);
  const load = useCallback(() => void pollerRef.current?.load(articleId), [articleId]);
  return { view, request, load };
}
