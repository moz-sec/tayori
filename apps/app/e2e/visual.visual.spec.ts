import { expect, type Page, test } from "@playwright/test";

test.beforeEach(async ({ request, page }) => {
  const reset = await request.post("/__e2e/reset", {
    headers: { Origin: "http://127.0.0.1:4173" },
  });
  expect(reset.ok(), await reset.text()).toBeTruthy();
  await page.goto("/");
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
  test(`購読先の追加と採点設定 (${device})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    if (device === "mobile") await page.getByRole("button", { name: "サイドバーを開く" }).click();
    await page.getByRole("button", { name: "購読先やフォルダを追加" }).click();
    await page.getByRole("button", { name: "購読先を追加", exact: true }).click();
    await expect(page.getByLabel("新着記事の自動要約")).toHaveValue("recommended");
    await capture(page, `source-create-${device}`);
  });
}
