import type { SummaryDto } from "../types";
import { isSummaryInProgress, summaryErrorMessage } from "./summary";

export const POLL_INTERVAL_MS = 3_000;
export const POLL_LIMIT_MS = 180_000;
export const MAX_CONSECUTIVE_FETCH_ERRORS = 3;

export type SummaryView = {
  /** loadFailed: reading the state failed; the summary itself may be fine, so it is not "failed". */
  phase: "idle" | "requesting" | "polling" | "done" | "failed" | "slow" | "loadFailed";
  summary: SummaryDto | null;
  error: { message: string; retryable: boolean } | null;
};

type TimerId = ReturnType<typeof setTimeout>;

export type SummaryPollerDeps = {
  request: (articleId: string) => Promise<SummaryDto>;
  fetch: (articleId: string) => Promise<SummaryDto | null>;
  setTimeout: (handler: () => void, ms: number) => TimerId;
  clearTimeout: (id: TimerId) => void;
  now: () => number;
  onChange: (view: SummaryView) => void;
};

const codeOf = (error: unknown) => (error instanceof Error ? error.message : "UNEXPECTED");

/**
 * Requests a summary and polls its state until it finishes, fails, or takes too long.
 * Kept free of React so its timing can be tested with fake timers.
 */
export class SummaryPoller {
  private view: SummaryView = { phase: "idle", summary: null, error: null };
  private timer: TimerId | null = null;
  private deadline = 0;
  private fetchErrors = 0;
  private disposed = false;

  constructor(private readonly deps: SummaryPollerDeps) {}

  /** Asks for a summary unless one is already being requested or followed. */
  async start(articleId: string): Promise<void> {
    if (this.view.phase === "requesting" || this.view.phase === "polling") return;
    this.stopTimer();
    this.emit({ phase: "requesting", summary: this.view.summary, error: null });
    try {
      const summary = await this.deps.request(articleId);
      if (this.disposed) return;
      this.apply(articleId, summary);
    } catch (error) {
      if (this.disposed) return;
      this.emit({
        phase: "failed",
        summary: this.view.summary,
        error: summaryErrorMessage(codeOf(error)),
      });
    }
  }

  /** Loads the current state once, and keeps following it if it is still being made. */
  async load(articleId: string): Promise<void> {
    this.stopTimer();
    try {
      const summary = await this.deps.fetch(articleId);
      if (this.disposed) return;
      if (!summary) this.emit({ phase: "idle", summary: null, error: null });
      else this.apply(articleId, summary);
    } catch {
      if (this.disposed) return;
      // Asking for a new summary here would regenerate one that may already be done.
      this.emit({
        phase: "loadFailed",
        summary: this.view.summary,
        error: { message: "要約を読み込めませんでした。", retryable: true },
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
  }

  private apply(articleId: string, summary: SummaryDto): void {
    if (isSummaryInProgress(summary.status)) {
      this.emit({ phase: "polling", summary, error: null });
      this.deadline = this.deps.now() + POLL_LIMIT_MS;
      this.fetchErrors = 0;
      this.schedule(articleId);
    } else if (summary.status === "done") {
      this.emit({ phase: "done", summary, error: null });
    } else {
      this.emit({
        phase: "failed",
        summary,
        error: summaryErrorMessage(summary.errorCode ?? "UNEXPECTED"),
      });
    }
  }

  private schedule(articleId: string): void {
    this.timer = this.deps.setTimeout(() => void this.poll(articleId), POLL_INTERVAL_MS);
  }

  private async poll(articleId: string): Promise<void> {
    this.timer = null;
    if (this.disposed) return;
    if (this.deps.now() >= this.deadline) {
      this.emit({ phase: "slow", summary: this.view.summary, error: null });
      return;
    }
    try {
      const summary = await this.deps.fetch(articleId);
      if (this.disposed) return;
      this.fetchErrors = 0;
      if (!summary) return this.emit({ phase: "idle", summary: null, error: null });
      if (isSummaryInProgress(summary.status)) {
        this.emit({ phase: "polling", summary, error: null });
        this.schedule(articleId);
      } else {
        this.apply(articleId, summary);
      }
    } catch (error) {
      if (this.disposed) return;
      if (++this.fetchErrors >= MAX_CONSECUTIVE_FETCH_ERRORS) {
        this.emit({
          phase: "failed",
          summary: this.view.summary,
          error: summaryErrorMessage(codeOf(error)),
        });
        return;
      }
      this.schedule(articleId);
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  private emit(view: SummaryView): void {
    if (this.disposed) return;
    this.view = view;
    this.deps.onChange(view);
  }
}
