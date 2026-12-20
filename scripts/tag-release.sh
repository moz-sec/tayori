#!/usr/bin/env bash
set -euo pipefail

# Recover even if a previous run stopped after creating the draft.
tag=$(jq -er '."." | "v" + .' .release-please-manifest.json)
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
sha=$(git log -1 --format=%H -- .release-please-manifest.json)
api="repos/$GITHUB_REPOSITORY"
releases=$(gh api --paginate "$api/releases?per_page=100")
release=$(jq -sc --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] |
  if length > 1 then error("Duplicate releases") else .[0] end' <<< "$releases")
if [[ "$release" == null ]]; then
  [[ "${1:-}" == check ]] || { echo "Missing draft for $tag"; exit 1; }
  echo "create=true" >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ $(jq -r .draft <<< "$release") == false ]]; then
  git rev-parse --verify "refs/tags/$tag^{commit}"
  exit 0
fi
jq -e --arg sha "$sha" '.target_commitish == $sha' <<< "$release" >/dev/null || {
  echo "Draft target differs from manifest commit"; exit 1;
}
if git show-ref --verify --quiet "refs/tags/$tag"; then
  [[ "$(git rev-parse "refs/tags/$tag^{commit}")" == "$sha" ]]
else
  gh api "$api/git/refs" -f ref="refs/tags/$tag" -f sha="$sha"
fi
