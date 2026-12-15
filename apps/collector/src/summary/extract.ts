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

type ArticleNode = {
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<ArticleNode>;
  getAttribute?: (name: string) => string | null;
};

function listNumber(value: string | null | undefined, fallback: number): number {
  if (!value || !/^[+-]?\d+$/.test(value.trim())) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

// Render only the article structure needed by the model. Never include link targets or image URLs.
function markdown(node: ArticleNode): string {
  const tag = node.nodeName;
  if (tag === "#text") return (node.textContent ?? "").replace(/\s+/g, " ");
  if (tag === "BR") return "\n";
  if (tag === "PRE") {
    const code = node.textContent ?? "";
    let width = 3;
    for (const [ticks] of code.matchAll(/`+/g)) width = Math.max(width, ticks.length + 1);
    const fence = "`".repeat(width);
    return `\n${fence}\n${code}${code.endsWith("\n") ? "" : "\n"}${fence}\n`;
  }

  if (tag === "UL" || tag === "OL") {
    const children = Array.from(node.childNodes).filter((child) => child.nodeName === "LI");
    const reversed = node.getAttribute?.("reversed") != null;
    let next = listNumber(node.getAttribute?.("start"), reversed ? children.length : 1);
    const items = children.map((child) => {
      let marker = "- ";
      if (tag === "OL") {
        const current = listNumber(child.getAttribute?.("value"), next);
        marker = `${current}. `;
        next = current + (reversed ? -1 : 1);
      }
      return (
        marker +
        markdown(child)
          .trim()
          .replaceAll("\n", "\n" + " ".repeat(marker.length))
      );
    });
    return "\n" + items.join("\n") + "\n";
  }

  const parts = Array.from(node.childNodes, markdown);
  const content = parts
    .filter(
      (part, i) =>
        part !== " " || !(parts[i - 1]?.endsWith("\n") || parts[i + 1]?.startsWith("\n")),
    )
    .join("");
  if (/^H[1-6]$/.test(tag)) return `\n${"#".repeat(Number(tag[1]))} ${content.trim()}\n`;
  if (["P", "DIV", "SECTION", "ARTICLE", "BLOCKQUOTE", "TR"].includes(tag))
    return `\n${content.trim()}\n`;
  return content;
}

/** Extracts the main article text with Mozilla Readability on a linkedom DOM. */
export function extractReadability(html: string, url: string): ExtractResult {
  try {
    const { document } = parseHTML(html);
    // linkedom has no documentURI by default; Readability uses it to resolve links.
    Object.defineProperty(document, "documentURI", { value: url });
    const article = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
      // Reuse the extracted DOM instead of serializing and parsing HTML again.
      { serializer: (node) => node as ArticleNode },
    ).parse();
    const plain = normalize(article?.textContent ?? "");
    if (!article?.content || plain.length < MIN_TEXT_CHARS)
      return { ok: false, text: plain, chars: plain.length, reason: "too_short" };
    const text = markdown(article.content).trim();
    return { ok: true, text, chars: text.length };
  } catch {
    return { ok: false, text: "", chars: 0, reason: "parse_error" };
  }
}
