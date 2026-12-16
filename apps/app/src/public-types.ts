export interface PublicNavigation {
  sources: { id: string; title: string; folderId: string | null }[];
  folders: { id: string; name: string; parentId: string | null }[];
}
export interface PublicArticle {
  id: string;
  sourceTitle: string;
  title: string;
  url: string;
  publishedAt: string | null;
  clefScore: number | null;
  summary: string | null;
}
export interface PublicPage {
  data: PublicArticle[];
  nextCursor: string | null;
}
