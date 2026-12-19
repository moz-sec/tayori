#!/usr/bin/env bash
set -euo pipefail

docker run --rm --platform linux/amd64 --shm-size=1g \
  -e CI=true -e TZ=UTC -v "$PWD:/workspace" \
  --mount type=volume,destination=/workspace/node_modules -w /workspace \
  mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f \
  bash -ec '
    npm install --prefix /tmp/node24 node@24.22.1 npm@12.2.1
    export PATH=/tmp/node24/node_modules/.bin:$PATH
    npm ci
    npm run test:visual
  '
