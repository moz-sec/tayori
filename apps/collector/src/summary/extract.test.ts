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
    const result = extractReadability(articleJa, "https://example.com/a");
    expect(result.ok).toBe(true);
    expect(result.text).toContain("D1の読み取り行数は1日500万行までが無料です。");
    expect(result.text).toContain("操作数は上限の2割以内に収まりました。");
    expect(result.text).not.toContain("ナビゲーション項目");
    expect(result.text).not.toContain("フッターの著作権表示");
    expect(result.text).not.toContain("スクリプトの文字列");
    expect(result.chars).toBe(result.text.length);
  });

  it("marks a page without readable text as too_short", () => {
    const result = extractReadability(spa, "https://example.com/app");
    expect(result).toMatchObject({ ok: false, reason: "too_short" });
  });
});
