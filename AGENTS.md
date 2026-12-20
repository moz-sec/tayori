# Agent Instructions

Please provide all answers in Japanese.

## Browser Verification

- Use Agent Browser for interactive browser checks during implementation and debugging. It is installed as a development
  dependency of `@tayori/app`.
- Continue to use the existing Playwright E2E tests for automated regression checks and CI.
- When changing the UI, review the desktop and mobile screenshots in the PR's `ui-screenshots` artifact.
  For fork PRs, failed uploads, or local review, follow
  [the Docker instructions](docs/08-development.md#画面の見た目の確認). Do not commit screenshots.
  CI captures both revisions for manual review and does not compare pixels.

## Documentation

- Do not create new documentation files, add information to existing documents in `docs/`.

## Markdown Proofreading

- When creating or editing Japanese Markdown text, use yomiyasu or natural-japanese for proofreading if either skill is
  available in the user's environment.
- If the text changes after proofreading, proofread the final version again.
- In the completion report, state whether proofreading was performed and report its results.

## Pull Requests and Issues

- Before creating or updating a PR, read `.github/PULL_REQUEST_TEMPLATE.md` and write the body text following its
  structure.
- Before creating or updating an issue, select a template from `.github/ISSUE_TEMPLATE/` that matches the content and
  write the body text following its structure.
- Write the titles and body text of PRs and issues in Japanese.
- Use `type(scope): 日本語の変更内容` for PR titles. Scope is optional. See [the development guide](docs/08-development.md#prタイトルとマージ).
  Use `!` before the colon or a `BREAKING CHANGE:` footer in the squash commit for breaking changes.
  This convention does not apply to individual development commits.
- In your verification report, describe the actions you actually took and the results. If an action was not performed,
  clearly state the reason.
- Do not fill in missing information with guesses.

- Include Mermaid diagrams in pull request descriptions when changes affect architecture, component relationships,
  request flows, asynchronous processing, state transitions, database schemas, or deployment procedures.
- Select diagram types appropriate to the changes, such as architecture diagrams, component diagrams, sequence
  diagrams, state diagrams, ER diagrams, and flowcharts.
- Show before-and-after diagrams when structural changes are significant.
- Include failure paths, retries, concurrency control, and resource lifecycle management when relevant.
- Base diagrams on the actual implementation and code diff, not assumptions.
- Keep diagrams focused on the changes introduced by the PR.
- Omit diagrams for trivial changes where visualization provides no additional value.

## Commit Attribution

When Codex creates a commit containing changes it authored or co-authored, append
the following trailer to the commit message, separated from the body by a blank
line:

```text
Co-authored-by: Codex <codex@openai.com>
```

Preserve this trailer when preparing a squash commit message.

## CodeRabbit Review

After creating a pull request, review CodeRabbit feedback and make the corresponding changes.

## Releases

- Follow the [release procedure](docs/11-ci-cd.md#release-prとバージョン管理). Release Please manages one product version
  for all workspaces. When adding a workspace or internal dependency, update the JSON paths in
  `release-please-config.json` and run `node scripts/check-release-versions.mjs`.
- Keep the Japanese PR title in the squash commit. Release Please uses it in the changelog.
- Leave Release PR merges to the release manager. Do not move tags or publish drafts manually.
