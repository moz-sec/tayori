#!/usr/bin/env bash
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?Missing Cloudflare API token}"
: "${ACCESS_TEAM_DOMAIN:?Missing Access team domain}"
: "${ACCESS_AUD:?Missing Access audience}"
: "${ALLOWED_EMAIL:?Missing allowed email}"

case "$1" in
  preview)
    migration=db:migrate:preview
    options=(--mode preview)
    ;;
  production)
    migration=db:migrate:remote
    options=(--tag "${RELEASE_TAG:?Missing release tag}")
    ;;
  *) echo "Expected preview or production" >&2; exit 1 ;;
esac

secrets_dir=$(mktemp -d)
secrets_file="$secrets_dir/access.json"
trap 'rm -f "$secrets_file"; rmdir "$secrets_dir"' EXIT
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const names = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ALLOWED_EMAIL"];
  writeFileSync(process.argv[1],
    JSON.stringify(Object.fromEntries(names.map(key => [key, process.env[key]]))),
    { mode: 0o600 });
' "$secrets_file"
unset ACCESS_TEAM_DOMAIN ACCESS_AUD ALLOWED_EMAIL
npm run "$migration"
npm exec --workspace @tayori/app -- cf deploy --prebuilt --secrets-file "$secrets_file" "${options[@]}"
