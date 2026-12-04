import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

export type ExtractResult = {
  ok: boolean;
  text: string;
  chars: number;
  reason?: "too_short" | "parse_error";
};

/** Below this many characters the page is treated as having no readable article. */
export const MIN_TEXT_CHARS = 200;

const normalize = (text: string) =>
  text
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();

/** Extracts the main article text with Mozilla Readability on a linkedom DOM. */
export function extractReadability(html: string, url: string): ExtractResult {
  try {
    const { document } = parseHTML(html);
    // linkedom has no documentURI by default; Readability uses it to resolve links.
    Object.defineProperty(document, "documentURI", { value: url });
    const article = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    ).parse();
    const text = normalize(article?.textContent ?? "");
    return text.length < MIN_TEXT_CHARS
      ? { ok: false, text, chars: text.length, reason: "too_short" }
      : { ok: true, text, chars: text.length };
  } catch {
    return { ok: false, text: "", chars: 0, reason: "parse_error" };
  }
}
