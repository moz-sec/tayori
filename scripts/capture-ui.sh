#!/usr/bin/env bash
set -euo pipefail

image=$(docker build --platform linux/amd64 -q -f scripts/ui.Dockerfile .)
docker run --rm --platform linux/amd64 --shm-size=1g \
  -e "VISUAL_DIAGNOSTICS=${VISUAL_DIAGNOSTICS:-0}" \
  -v "$PWD:/workspace" --mount type=volume,destination=/workspace/node_modules "$image"
