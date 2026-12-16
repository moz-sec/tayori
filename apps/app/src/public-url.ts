import { normalizeFeedUrl } from "@tayori/shared";

/** Reject signed links, credentials and common path-based access tokens. */
export function canPublishUrl(value: string): boolean {
  try {
    const url = new URL(normalizeFeedUrl(value));
    const path = decodeURIComponent(url.pathname);
    return (
      !/[?#@\\]/.test(value) &&
      !/[?#@%=\\]/.test(path) &&
      !/(?:^|\/)(?:private|secret|token|auth|key|signed|access[-_]token)(?:[-_./:]|$)/i.test(
        path,
      ) &&
      !/(?:^|\/)[a-z\d_]{32,}(?:[./]|$)/i.test(path)
    );
  } catch {
    return false;
  }
}
