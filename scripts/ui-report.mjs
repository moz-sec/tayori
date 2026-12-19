import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const revisions = [
  ["base", "変更前", process.env.BASE_SHA],
  ["head", "変更後", process.env.HEAD_SHA],
];
const screens = [
  ["reader", "記事一覧"],
  ["source-create", "購読先の追加と採点設定"],
];
const sizes = [
  ["desktop", "PC（1440 × 1000）"],
  ["mobile", "スマートフォン（375 × 800）"],
];

mkdirSync("report", { recursive: true });
let html = `<!doctype html>
<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>UI の変更前後</title>
<style>
body { font: 16px system-ui; margin: 2rem; color: #172132 }
section { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem }
figure { margin: 0; overflow-wrap: anywhere }
img { max-width: 100%; border: 1px solid #ddd; margin-top: .5rem }
@media (max-width: 700px) { section { grid-template-columns: 1fr } }
</style>
<h1>UI の変更前後</h1>`;

for (const [screen, title] of screens) {
  for (const [size, label] of sizes) {
    html += `<h2>${title} · ${label}</h2><section>`;
    for (const [side, caption, sha] of revisions) {
      if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Invalid ${side} SHA`);
      const name = `${screen}-${size}.png`;
      const path = `${side}/output/playwright/visual/${name}`;
      copyFileSync(path, `report/${side}-${name}`);
      html += `<figure><figcaption>${caption} <code>${sha}</code></figcaption>
        <img alt="${caption}の${title}（${size}）" src="data:image/png;base64,${readFileSync(path, "base64")}"></figure>`;
    }
    html += "</section>";
  }
}
writeFileSync("report/index.html", html + "</html>\n");
