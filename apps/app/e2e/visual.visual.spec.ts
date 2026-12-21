import { existsSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

test.beforeEach(async ({ request, page }) => {
  const reset = await request.post("/__e2e/reset", {
    headers: { Origin: "http://127.0.0.1:4173" },
  });
  expect(reset.ok(), await reset.text()).toBeTruthy();
  await page.goto("/app");
  await expect(page.locator("article")).toHaveCount(50);
  await page.locator("article time").evaluateAll((elements) => {
    for (const element of elements) element.textContent = "2026/01/01 00:00";
  });
});

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: `../../output/playwright/visual/${name}.png`,
    animations: "disabled",
    caret: "hide",
  });
}

test("記事一覧とサイドバーの表示", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture(page, "reader-desktop");
});

test("小さい画面の記事一覧", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(page.getByRole("button", { name: "サイドバーを開く" })).toBeVisible();
  await capture(page, "reader-mobile");
});

for (const [device, width, height] of [
  ["desktop", 1440, 1000],
  ["mobile", 375, 800],
] as const) {
  test(`公開記事と生成済み要約 ${device}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    // CI runs this spec against the base revision as well.
    test.skip(!existsSync("src/client/PublicReader.tsx"), "公開画面がないリビジョン");
    const headers = { Origin: "http://127.0.0.1:4173" };
    expect((await request.post("/__e2e/reset?summary", { headers })).ok()).toBeTruthy();
    expect(
      (
        await request.patch("/api/v1/sources/seed-source", {
          headers,
          data: { isPublic: true, expectedGeneration: 1, url: "https://tayori.invalid/seed.xml" },
        })
      ).ok(),
    ).toBeTruthy();
    await page.goto("/");
    await expect(page.locator("article")).toHaveCount(30);
    await page.getByText("AI要約", { exact: true }).click();
    await capture(page, `public-${device}`);
  });
  test(`購読先の追加と採点設定 (${device})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    if (device === "mobile") await page.getByRole("button", { name: "サイドバーを開く" }).click();
    await page.getByRole("button", { name: "購読先やフォルダを追加" }).click();
    await page.getByRole("button", { name: "購読先を追加", exact: true }).click();
    await expect(page.getByLabel("新着記事の自動要約")).toHaveValue("recommended");
    await capture(page, `source-create-${device}`);
  });
}
