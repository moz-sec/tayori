import { formatDate } from "../lib/format";

export function ArticleMeta({
  sourceTitle,
  date,
  clefScore,
}: {
  sourceTitle: string;
  date: string | null;
  clefScore?: number | null;
}) {
  return (
    <>
      <span className="min-w-0 max-w-full font-semibold text-primary">{sourceTitle}</span>
      <span aria-hidden="true">·</span>
      <time>{formatDate(date)}</time>
      {clefScore != null && (
        <span className="whitespace-nowrap tabular-nums" title="Clefによる関心事項との一致度">
          Clef {Math.floor(clefScore * 1000) / 10}%
        </span>
      )}
    </>
  );
}

export function ArticleLink({
  url,
  title,
  onOpen,
}: {
  url: string;
  title: string;
  onOpen?: () => void;
}) {
  return (
    <a
      className="link link-hover text-xl font-semibold leading-snug text-base-content"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onOpen}
    >
      {title}
    </a>
  );
}
