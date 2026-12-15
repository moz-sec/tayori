import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractReadability } from "./extract";

const fixture = (name: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8");
const articleJa = fixture("article-ja.html");
const spa = fixture("article-spa.html");

describe("extractReadability", () => {
  it("keeps the article paragraphs and drops navigation, footer and scripts", () => {
    const result = extractReadability(articleJa, "https://tayori.invalid/a");
    expect(result.ok).toBe(true);
    expect(result.text).toContain("D1の読み取り行数は1日500万行までが無料です。");
    expect(result.text).toContain("操作数は上限の2割以内に収まりました。");
    expect(result.text).not.toContain("ナビゲーション項目");
    expect(result.text).not.toContain("フッターの著作権表示");
    expect(result.text).not.toContain("スクリプトの文字列");
    expect(result.chars).toBe(result.text.length);
  });

  it("keeps nested lists and fences longer than backticks inside code", () => {
    const html = articleJa.replace(
      "</article>",
      '<ol start="3"><li>手順<ul><li>補足</li></ul></li></ol><pre>  a\n\n```\n\tb\n</pre></article>',
    );
    const result = extractReadability(html, "https://tayori.invalid/a");
    expect(result.text).toContain("3. 手順\n   - 補足");
    expect(result.text).toContain("````\n  a\n\n```\n\tb\n````");
  });

  it.each([
    ['start="x"', "1. A\n2. B\n3. C"],
    ['reversed start="1.5"', "3. A\n2. B\n1. C"],
    ['reversed start="8"', "8. A\n7. B\n6. C"],
  ])("respects ordered list numbering for %s", (attributes, expected) => {
    const html = articleJa.replace(
      "</article>",
      `<ol ${attributes}><li>A</li><li>B</li><li>C</li></ol></article>`,
    );
    expect(extractReadability(html, "https://tayori.invalid/a").text).toContain(expected);
  });

  it("continues from an explicit item number independently of nested lists", () => {
    const html = articleJa.replace(
      "</article>",
      '<ol start="3"><li>A</li><li value="10">B<ol reversed><li>X</li><li>Y</li></ol></li><li>C</li></ol></article>',
    );
    expect(extractReadability(html, "https://tayori.invalid/a").text).toContain(
      "3. A\n10. B\n    2. X\n    1. Y\n11. C",
    );
  });

  it("does not count Markdown syntax toward the minimum article length", () => {
    const html = `<html><body><article><pre>${"a".repeat(199)}</pre></article></body></html>`;
    expect(extractReadability(html, "https://tayori.invalid/a")).toMatchObject({
      ok: false,
      reason: "too_short",
    });
  });

  it("marks a page without readable text as too_short", () => {
    const result = extractReadability(spa, "https://tayori.invalid/app");
    expect(result).toMatchObject({ ok: false, reason: "too_short" });
  });
});
