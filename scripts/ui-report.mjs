import { readFileSync } from "node:fs";

const inputs = readFileSync(0, "utf8").trim().split("\n");
if (inputs.length !== 2) throw new Error("Expected one set of images per revision");
const images = { base: JSON.parse(inputs[0]), head: JSON.parse(inputs[1]) };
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

let html = `<!doctype html>
<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>UI の変更前後</title>
<style>
body { font: 16px system-ui; margin: 0 auto; padding: clamp(12px, 3vw, 36px); max-width: 1440px; color: #172132 }
h1 { font-size: 1.5rem; margin-top: 0 }
h2 { font-size: 1.1rem; margin: 2rem 0 .75rem }
code { overflow-wrap: anywhere; color: #475569 }
form { max-width: 100%; margin: auto }
.mobile { width: 375px }
.labels { display: flex; justify-content: space-between; font-size: .875rem; margin-bottom: .4rem }
.compare { position: relative; overflow: hidden; border-radius: 8px; outline: 1px solid #cbd5e1; --split: 50% }
.compare:focus-within { outline: 3px solid #2563eb }
img { display: block; width: 100% }
.head { position: absolute; inset: 0; clip-path: inset(0 0 0 var(--split)) }
.divider { position: absolute; inset: 0 auto 0 var(--split); transform: translateX(-50%);
  width: 2px; background: #1555bc; box-shadow: 0 0 0 1px white }
.divider::after { content: "↔"; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
  background: #1555bc; color: white; border: 2px solid white; border-radius: 50%;
  width: 36px; line-height: 36px; text-align: center; font-size: 22px; box-shadow: 0 1px 6px #0003 }
input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; opacity: 0;
  cursor: ew-resize; touch-action: pan-y; appearance: none }
input::-webkit-slider-thumb { appearance: none; width: 1px; height: 100% }
input::-moz-range-thumb { width: 1px; border: 0 }
.controls { display: flex; justify-content: center; gap: .5rem; margin-top: .75rem }
button { color: #174485; background: white; border: 1px solid #b5c5da; border-radius: 6px;
  font: inherit; padding: .5rem .75rem; cursor: pointer }
button:hover { background: #eff6ff }
</style>
<h1>UI の変更前後</h1>
<p>画像の境界線を左右にドラッグするか、スライダーにフォーカスして左右の矢印キーで動かします。</p>`;

for (const [side, caption, sha] of revisions) {
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Invalid ${side} SHA`);
  html += `<div>${caption} <code>${sha}</code></div>`;
}

for (const [screen, title] of screens) {
  for (const [size, label] of sizes) {
    const name = `${screen}-${size}.png`;
    html += `<section><h2>${title} · ${label}</h2>
      <form class="${size}">
      <div class="labels"><span>変更前 50%</span><span>変更後 50%</span></div>
      <div class="compare">`;
    for (const [side, caption] of revisions) {
      const png = images[side][name];
      if (typeof png !== "string" || !/^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(png)) {
        throw new Error(`Missing or invalid image: ${side}/${name}`);
      }
      html += `<img class="${side}" alt="${caption}の${title}（${size}）" src="data:image/png;base64,${png}">`;
    }
    html += `<span class="divider" aria-hidden="true"></span>
      <input type="range" name="split" value="50" aria-label="${title}・${label}の変更前の表示割合"
        oninput="this.parentElement.style.setProperty('--split', this.value + '%');
          const labels = this.parentElement.previousElementSibling;
          labels.firstElementChild.textContent = '変更前 ' + this.value + '%';
          labels.lastElementChild.textContent = '変更後 ' + (100 - this.value) + '%';
          this.previousElementSibling.hidden = this.value === '0' || this.value === '100'">
      </div><div class="controls">`;
    for (const [value, caption] of [
      [100, "変更前"],
      [50, "半分"],
      [0, "変更後"],
    ]) {
      html += `<button type="button" onclick="this.form.elements.split.value = ${value};
        this.form.elements.split.dispatchEvent(new Event('input'))">${caption}</button>`;
    }
    html += "</div></form></section>";
  }
}
process.stdout.write(html + "</html>\n");
