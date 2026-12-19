#!/usr/bin/env bash
set -euo pipefail

# CI mounts just one revision. Local runs use the working tree directly.
if [[ -d /src ]]; then
  cp -R /src/. .
fi
npm ci >&2
cd apps/app
/opt/visual/node_modules/.bin/playwright test --config /opt/visual/playwright.visual.config.ts >&2

if [[ -d /src ]]; then
  cd ../../output/playwright/visual
  node --input-type=module <<'JS'
import { readFileSync, readdirSync } from "node:fs";
const images = readdirSync(".").filter(name => name.endsWith(".png"));
console.log(JSON.stringify(Object.fromEntries(images.map(name => [name, readFileSync(name, "base64")]))));
JS
fi
