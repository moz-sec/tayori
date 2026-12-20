# CI/CD設計

## 今回の範囲

プルリクエストでは CI を実行し、`main` への対象ファイルを含む push ではCloudflareプレビュー環境へ配備する。`vX.Y.Z`（例: `v0.1.0`）タグを push すると本番環境へリリースする。
どちらもGitHub Actionsから実行し、日常のローカルデプロイは行わない。

`main` のappはCloudflare Workers Previewsとして `tayori-app` の下に配備し、Preview URLと本番Workerを分ける。D1は `tayori-preview-db` を使い、
本番データを共有しない。collectorはQueue consumerとCron Triggerを使うためCloudflare Previewsでは実行できず、専用Worker `tayori-collector-preview`
を使う。Preview collectorは `tayori-preview-db` と `tayori-preview-jobs` に接続する。
本番とPreviewのAccess設定はGitHubの環境変数で管理し、許可メールアドレスだけをWorkers Secretに保存する。
mainの連続pushは同じconcurrencyグループで直列化し、古い実行をキャンセルして最新の状態を反映する。

## PRタイトルの検証

[PR title](../.github/workflows/pr-title.yml) は、ForkからのPRも含めて、作成、再オープン、追加のpush、タイトルや本文の編集時に実行する。
タイトルの修正だけでビルドやE2Eテストを再実行せずに済むよう、CIとは別のワークフローにしている。
トークンの権限はすべて無効にし、コードはチェックアウトしない。タイトルは環境変数からNode.jsで読み取り、シェルで評価しない。

[PRタイトルの規約](08-development.md#prタイトルとマージ)に従って形式を検証する。変更内容が日本語で分かりやすく書かれているかはレビューで確認する。
自動生成のPRにも同じ形式を適用する。Renovateでは `semanticCommits` を有効にする。
Release Pleaseでは既定の `chore(main): release 1.2.3` などの形式を使う。どちらも検証を省略しない。

## PRの画面確認

同じリポジトリから `main` に送ったPRで、画面に影響するファイルを変更すると、`UI screenshots` が次の処理を1ジョブで実行する。
対象ファイルは[ワークフローの `paths`](../.github/workflows/ui.yml)で指定する。ForkからのPRでは実行しない。

1. BaseとHeadを別々のコンテナで撮影する。アプリの依存関係は各コミットのものを使い、
   撮影にはHeadのDockerイメージに含まれる共通のPlaywright、ブラウザー、テストを使う。コンテナにGitHubトークンは渡さない。
2. ランナーがBase、Headの順に画像を集め、両コミットのSHAとともにネットワークを無効にした別のコンテナに渡す。
   HTMLの生成にはBaseの `scripts/ui-report.mjs` を使う。Baseにこのファイルがない導入時だけHeadのものを使う。
3. PRのHeadが撮影時と一致する場合だけ、HTMLを標準入力からGitHub CLIに渡し、
   [REST API](https://docs.github.com/en/rest/pulls/artifacts)でPRの `ui-screenshots` を更新する。

同じPRで新しい実行が始まると、古い実行をキャンセルする。比較レポートはActions Artifactsに保存しない。
登録直後にもHeadを照合し、登録中に更新されていた場合はジョブを失敗として扱う。
撮影失敗時はActionsのログで対象のSHAとエラーを確認する。撮影用テストではtrace、失敗画面、HTML診断レポートを保存しない。
Headが変わって登録を見送った場合はジョブを失敗として扱う。最新のレポートがない場合は[ローカルで画面を確認する](08-development.md#画面の見た目の確認)。
通常のCIでは引き続きブラウザーE2Eを実行し、失敗時のtraceなどを `browser-e2e-diagnostics` に保存する。

## Release PRとバージョン管理

[Release Please](../.github/workflows/release-please.yml) は `main` への push ごとに、前回のタグ以降のコミットを調べる。
Squash Merge の件名には通常のPRのタイトルを使う。件名の日本語がそのまま変更履歴に載るため、利用者に何が変わるかを書く。
導入時の起点は既存の `v0.3.0` とする。規約の導入前にマージした変更は件名から分類できないことがある。初回のレビューでは `v0.3.0` からの差分も確認する。

- `feat` は「新機能」としてマイナーバージョンを上げる。
- `fix`、`perf`、`revert` はそれぞれ「不具合の修正」「性能改善」「変更の取り消し」としてパッチバージョンを上げる。
- `!` または `BREAKING CHANGE:` で示す破壊的変更は、0.x ではマイナー、1.0.0 以降はメジャーを上げる。複数の変更があれば最大の上げ幅を採用する。
- 破壊的変更を伴わない `ci`、`build`、`chore`、`docs`、`refactor`、`test` は掲載しない。これらだけでは Release PR を作らない。

[設定](../release-please-config.json)ではリポジトリのルートだけを Manifest Mode の対象とし、全ワークスペースで一つのバージョンを使う。
Node 戦略がルートの `package.json` と lockfile を更新し、`extra-files` が各ワークスペースのバージョン、内部依存と対応する lockfile の項目を更新する。
CI は `node scripts/check-release-versions.mjs` でマニフェストとの一致を検査する。自動生成の `CHANGELOG.md` は整形と Markdown lint の対象から外す。

### 次のバージョンを手動で指定する

0.x から正式版の `1.0.0` に移行する場合など、次のバージョンを指定したいときは
[Release-As](https://github.com/googleapis/release-please#how-do-i-change-the-version-number) を使う。

1. 通常の PR を `main` に Squash Merge するとき、件名には PR タイトルを残す。コミット本文の末尾に空行を挟んで `Release-As: 1.0.0` を追加する。
   バージョンに `v` は付けない。PR の説明欄に書いた場合も、マージを確定する前にコミット本文にその行が残っていることを確認する。

   ```text
   chore: 正式版をリリースする

   Release-As: 1.0.0
   ```

2. Release Please が作成または更新した Release PR で変更履歴を確認する。
   マニフェスト、各 `package.json`、lockfile のバージョンが `1.0.0` にそろっていることも確認する。
3. リリース担当者が Release PR を手動でマージする。`v1.0.0` タグは自動で作成される。バージョンの指定は今回限りで、次回からは通常の規則に従う。

## タグリリースの設計

担当者が Release PR を手動でマージすると、Release Please が GitHub Release の下書きを作る。
`draft` を有効にして公開を保留し、下書きの対象がマニフェストを更新したコミットと一致するときだけ GitHub App がタグを作る。
既存のタグは移動しない。下書きの作成後に処理が止まった場合は、同じワークフローを再実行して下書きを再利用する。
下書きの作成後にラベルの更新だけが失敗した場合は、下書きとタグを確認し、マージ済みの Release PR のラベルを
`autorelease: pending` から `autorelease: tagged` に変更する。タグ作成後、Release Please はそのタグ以降の変更を次の Release PR にまとめる。

Release ワークフローはタグ名を検証し、対象コミットが `origin/main` の履歴に含まれることを確認する。続いて Security ワークフローを再利用し、依存関係の監査と Semgrep を実行する。
両方の検査に成功した場合だけ、production Environment で型チェック、テスト、ビルドを実行する。その後、D1 migration、app、collector の順に更新する。ビルド成果物は同じジョブ内で
`cf deploy --prebuilt` に渡し、再ビルドしない。

デプロイ成功後、公開ジョブがタグと配備したコミットを照合し、該当する下書きだけを公開する。公開済みの場合や、手動タグに下書きがない場合は何もしない。
検査やデプロイに失敗した場合は下書きを残す。Actions のログで D1 と各 Worker の更新状況を確認し、原因を取り除いてから失敗したジョブを再実行する。
公開だけが失敗した場合は公開ジョブだけを再実行する。コードの修正が必要なら修正PRをマージし、新しいバージョンでリリースする。古い実行は再開しない。

本番更新は共通の concurrency グループで直列化する。実行中の配備はキャンセルしないが、待機中の実行は新しい実行に置き換わることがある。
次の Release PR をマージする前に前回の結果を確認する。

D1 の変更は原則として旧 Worker と互換性のある追加変更に限る。ボード廃止の `0004_remove_boards.sql` は例外とし、[保守停止の手順](07-operations.md#ボード廃止前の確認)を実施する。
既存の migration は編集せず、新しい SQL ファイルを追加する。migration または Worker の更新中に失敗すると、それまでに成功した更新は残る。複数の
Worker と D1 の更新は原子的ではなく、自動ロールバックもしない。古い Worker に戻す場合も、DB との互換性を確認してから行う。

### Clefの設定を分離する移行（0008）

`0008_source_scoring.sql` は旧Workerが参照する列を削除する。プレビューと本番でそれぞれ次の手順を踏む。

1. 管理者が `GET /api/v1/settings/collection-schedule` で現在の設定（`mode`、`interval_hours`、`daily_hour_jst`、`timezone`）を控えてから、
   appへのアクセスを止める。CronとQueue consumerは動かしたまま、D1で次のSQLを実行する。
   `collection_schedule` は変更せず、購読中の全購読先の次回取得を2100年1月1日（UTC）まで一時的に延期する。

   ```sql
   UPDATE sources SET next_fetch_at = 4102444800
   WHERE status = 'active' AND NOT EXISTS (
     SELECT 1 FROM fetch_jobs WHERE status IN ('pending', 'sent', 'running')
   );
   ```

   未完了の取得ジョブがあると更新されない。毎時の `tick` で既存ジョブを処理し、完了後にSQLを再実行する。
   全購読先（`active`）の `next_fetch_at` が指定値になったことを確認する。

2. 毎時の `tick` で判定ジョブを再送し、期限切れの要約を回収する。`recommendation_jobs` が空になり、
   `article_summaries` の `queued` と `running` がともに0件になってからCronを止める。
   Queueの残件と処理中の実行がなくなったらconsumerを止め、D1に未完了のジョブがないことを再確認する。
   残っていればconsumerとCronを再開し、この手順を繰り返す。
   移行前の設定別の購読先数、スコアと要約の件数、D1の復元時点を記録する。
3. D1、app、collectorの順で更新する。collectorの配備で毎時0分のCronとQueue consumerの設定が再適用されるため、次の正時までに停止を確認できる時間帯に配備する。
   配備直後に両方の停止状態を再確認し、有効になっていれば再び止める。手順4の確認が終わるまで停止を維持する。
   配備中に `tick` が動いた場合は、期限切れ記事と要約の削除による件数の変化を調べてから移行結果を判定する。
   途中で失敗した場合は停止を維持し、失敗箇所を修正して再実行する。旧Workerに戻す場合はD1も移行前に戻す。
4. 全購読先で採点が有効になり、既存の自動要約の `off` と `recommended` の件数、保存済みスコアと要約の件数が変わっていないことを確認する。移行前のスコアには関心事項の版がないため、移行時点の版として引き継ぐ。過去の記事の採点や要約は開始しない。
5. 旧「すべて掲載」の購読先でも、関心事項が入力されていれば新着記事の採点でAI利用量が増える。管理者のアクセスを許可し、必要に応じて採点を無効にする。
6. 移行を中止して手順5を経ずに再開する場合も、まず管理者だけにアクセスを許可する。
   管理者が手順1で控えた4項目を `PUT /api/v1/settings/collection-schedule` で保存し、
   再試行の待機期限を保ったまま次回取得時刻が再計算されたことを確認する。Queue consumer、Cron、appへのアクセスを再開し、新着記事の処理と日次利用量を確認する。

## セキュリティ検査の役割分担

GitHub の Dependabot alerts で依存関係の既知の脆弱性を継続監視し、Renovate で npm と GitHub Actions の更新 PR を作成する。PR とリリースの検査には、GitHub Actions
上の npm audit と Semgrep CE を使う。

- 担当: Dependabot alerts
  - 対象・運用: 依存関係の既知の脆弱性を通知。Security and quality の Dependabot alerts で確認

- 担当: Renovate
  - 対象・運用: npm workspaces と GitHub Actions の更新 PR。通常更新は日本時間の土曜8時から翌0時まで、同時に最大10件（既定値）。脆弱性修正は通常のスケジュールと上限を待たない

- 担当: npm audit
  - 対象・運用: 開発専用の依存関係を除き、PR・リリース・週次で検査し、high/critical を失敗とする

- 担当: Semgrep CE
  - 対象・運用: apps / packages のソースコードを PR・リリース・週次で解析

Community Cloud は通常4時間ごとに実行されるため、通常更新の時間帯を広く設ける。実際の PR 作成時刻は実行状況によって変わり、毎週の作成を保証するものではない。Renovate の PR は自動マージせず、CI
を確認して手動でマージする。GitHub の Dependabot alerts は SHA 固定の GitHub Actions にはアラートを生成しないため、Actions の更新内容は別途確認する。

## Renovate の導入

1. [Renovate GitHub App](https://github.com/apps/renovate) を `moz-sec/tayori` にインストールし、Dependabot alerts の読み取り権限を確認する。
2. GitHub で Dependency graph と Dependabot alerts が有効であることを確認する。Security and quality の Dependabot alerts で npm
   の直接・間接依存を確認する。
3. Renovate が設定を読み込み、npm workspaces と GitHub Actions の更新を認識することを確認する。修正可能な脆弱性アラートがある場合は修正 PR を確認する。対象がない場合は、
   将来のアラートで動作を確認する。
4. GitHub Actions 上で npm audit と Semgrep が PR・リリース時に実行されることを確認する。
5. 上記を確認してから、重複 PR を避けるため GitHub の Dependabot security updates を無効にし、Dependabot alerts は有効のままにする。

Dependabot の通常のバージョン更新設定は削除する。Renovate App が利用可能になるまでは通常更新 PR が作成されない。Dependabot security updates
は設定ファイルの削除だけでは無効にならないため、移行確認後に設定画面で別途停止する。

## 実行条件と合格基準

- ワークフロー / ジョブ: PR title / Conventional Commits
  - 条件: PRの作成、再オープン、追加のpush、編集
  - 合格基準: 許可したtypeに任意のscopeと `!` が続き、半角コロンと半角スペースの後に変更内容がある

- ワークフロー / ジョブ: CI / Workflow lockfile
  - 条件: main向けPR、手動
  - 合格基準: gh actions-lock --verifyで全Workflowの依存関係と参照元を検証できる

- ワークフロー / ジョブ: CI / Format, lint, test and build
  - 条件: main向けPR、手動
  - 合格基準: npm ci、整形の確認、lint、型チェック、既存テスト、両Workerのビルドが成功

- ワークフロー / ジョブ: Preview
  - 条件: mainへの対象ファイルを含むpush（対象は `.github/workflows/preview.yml` を参照）
  - 合格基準: 型チェック、テスト、collectorのビルド後、プレビューD1 migration、app Previewと専用collector Workerの配備が成功

- ワークフロー / ジョブ: Security / Dependency audit
  - 条件: main向けPR、手動、リリースからの呼び出し、および毎週月曜09:23 JST
  - 合格基準: 開発専用の依存関係を除くnpm auditでhigh/criticalがない

- ワークフロー / ジョブ: Security / Semgrep
  - 条件: main向けPR、手動、リリースからの呼び出し、および毎週月曜09:23 JST
  - 合格基準: p/defaultの静的解析で検出がなく、解析エラーもない

- ワークフロー / ジョブ: Release
  - 条件: vX.Y.Zタグのpush
  - 合格基準: main所属確認、Security、型チェック、テスト、ビルド成功後に本番へ反映

Node.jsのバージョンは `.nvmrc`、実行環境は各ワークフローの設定を参照する。インストールはルートのpackage-lock.jsonを使う。セキュリティ検査はテストの成否に依存せず実行する。
週次検査は変更がなくても新たな脆弱性情報・ルールを取り込むために行う。スケジュールはデフォルトブランチ上で実行され、開始時刻は遅延する場合がある。

## 権限と依存ツール

- `GITHUB_TOKEN` は原則 `contents: read` とし、公開ジョブだけに `contents: write` を付与する。公開ジョブではコードをチェックアウトしない。
- `GITHUB_TOKEN` によるタグ作成では後続の push ワークフローが起動しない。
  再利用可能なワークフローを main から直接呼ぶと、配備元をタグに限定する production の保護条件を満たせない。
  そこで GitHub App のトークンで Release PR とタグを作り、PR の CI とタグの Release を起動する。
- pull_requestを使用し、pull_request_targetでPRのコードを実行しない。PRのCIにSecretsは不要。本番の配備用APIトークンは `production` Environmentにのみ登録する。
- Actionsは完全なコミットSHAで固定し、Renovateで週次の更新PRを作成する。自動マージは行わず、CIを確認して手動でマージする。
- Actionが実行するコミットを`.github/workflows/actions.lock`で固定する。Workflowの`uses:`には完全なバージョンタグを記載する。Dependabotは週次の更新PRを作成し、
  導入済みWorkflowの更新ではlockfileも更新する。
- Semgrep CEはバージョンを固定。Registryのp/defaultルールは最新を取得するため、判定は更新される。metricsとバージョン確認を無効化し、
  ソースや結果をSemgrepプラットフォームへアップロードする設定は使わない。
- npm auditは依存情報をnpm Registryへ送信する。取得障害や解析エラーもジョブ失敗として扱い、黙って検査を省略しない。
- 設定中のnpm Registry mirrorはRolldownのLinux向けoptional dependencyをlockfileに収録しないため、Linux
  runnerでは`npm ci`後に`@rolldown/binding-linux-x64-gnu`をlockfile非更新で追加する。Node 24 / x64 / glibc runnerを前提とする。
  mirrorが修正されたら暫定手順を削除できる。
- 非公開リポジトリで追加ライセンスを前提にしないため、今回CodeQLは採用しない。
- 同一PR・同一ブランチの古い実行をキャンセルし、各ジョブに時間制限を設ける。

## 運用と限界

GitHub に反映した後、Actions の初回実行を確認する。マージを制限する場合は、リポジトリの Rulesets または Branch protection で `Workflow lockfile`、
`Test and build`、`Dependency audit`、`Semgrep` を必須チェックに設定する。ワークフローを追加しただけでは、チェックに失敗してもマージは止まらない。利用できる保護機能と Actions
の実行枠は契約によって異なる。

### Workflow lockfileの更新

Workflowや`uses:`を追加・変更したら、リポジトリのルートで次のコマンドを実行する。GitHub CLIの認証と`github/gh-actions-lock`拡張が必要。

```sh
gh actions-lock
gh actions-lock --verify
```

生成されたWorkflowと`actions.lock`の差分を確認し、一緒にコミットする。lockfileは手で編集しない。CIの`Workflow lockfile`ジョブも`--verify`を実行し、依存関係の記録漏れや、
Actionの参照元と記録の不整合を検出する。`gh-actions-lock`は`v0.4.0`に固定し、更新時はローカルとCIで同じバージョンを使って検証する。

Actionが内部で使う別のActionも固定対象になる。再利用Workflowの呼び出し先、`run:`で取得するnpm・Pythonパッケージ、コンテナイメージ、runnerのOSは対象外。
`release.yml`から呼ぶ同一リポジトリの`security.yml`で使うActionは、`security.yml`自身のlockfileエントリで固定する。
npm依存の管理は引き続き`package-lock.json`で行う。
[GitHub公式ドキュメント](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)

### プレビューの初回準備

プレビュー用の初回準備として、別D1 `tayori-preview-db` とQueue `tayori-preview-jobs` を作成し、プレビューD1 IDを `preview` のSecret
`TAYORI_PREVIEW_D1_DATABASE_ID` に登録する。`CLOUDFLARE_ACCOUNT_ID` とプレビュー専用の `CLOUDFLARE_API_TOKEN` も同じ環境のSecretに登録する。
トークンには対象アカウント内のWorkers Previews配備、Workersスクリプト配備、D1 migration、Queue設定に必要な権限を付与する。プレビューと本番の認証情報は分ける。
プレビューQueueが収集処理を起動することを理解した上で、必要ならcollectorのスケジュールやフィード取得先をプレビュー向けに制限する。

## 初回セットアップ手順

### 1. Cloudflareリソースを作成

Cloudflareアカウントで `npm exec -- cf auth login` を済ませ、ルートでプレビューと本番それぞれのD1、Queueを作成する。表示されたD1 UUIDを控える。

```sh
npm exec -- cf auth login
npm exec -- cf d1 create --name tayori-preview-db
npm exec -- cf queues create --queue-name tayori-preview-jobs
npm exec -- cf d1 create --name tayori-db
npm exec -- cf queues create --queue-name tayori-jobs
```

Queue名はcollector設定で参照する。Workersデプロイ時にbinding/consumerが自動設定されるが、Queue自体は先に作成しておく。

### 2. Cloudflare API Tokenを用意

Cloudflare DashboardでGitHub Actions用API Tokenを作る。対象アカウントを限定し、Workersのスクリプト配備、D1データベースとmigrationへのアクセス、
Queuesの読み書き・設定に必要な権限を付ける。プレビュー用と本番用に別Tokenを作る。Token値はGitHub Secretsにのみ保存する。

### 3. GitHub Environmentsを作成

GitHubリポジトリの **Settings → Environments** で `preview` と `production` を作成する。Environmentはworkflowごとではなく、配備先ごとに分ける。
`production`のDeployment branchesを`v*`タグに限定する。

アカウントIDとD1のIDは preview と production の **Environment secrets** に登録する。Variablesから移行する場合は、同名のSecretを先に登録し、
新しいワークフローで各環境への配備を確認してから旧Variablesを削除する。旧ワークフローを再実行すると、削除した変数を参照するため検査に失敗する。

`preview` Environmentには次を登録する。

| 種別     | 名前                            | 値                                        |
| -------- | ------------------------------- | ----------------------------------------- |
| Secret   | `CLOUDFLARE_ACCOUNT_ID`         | CloudflareアカウントID                    |
| Secret   | `TAYORI_PREVIEW_D1_DATABASE_ID` | `tayori-preview-db`作成時に表示されたUUID |
| Variable | `ACCESS_TEAM_DOMAIN`            | Accessのチームドメイン                    |
| Variable | `ACCESS_AUD`                    | 対象のAccessアプリのAudience（AUD）タグ   |
| Secret   | `CLOUDFLARE_API_TOKEN`          | プレビュー用API Token                     |

Preview用の `DB` には `cloudflare.config.ts` のPreviewモードで `tayori-preview-db` を指定する。Preview URLにもCloudflare Accessを適用する。

`production` Environmentには次を登録する。

| 種別     | 名前                    | 値                                             |
| -------- | ----------------------- | ---------------------------------------------- |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | CloudflareアカウントID                         |
| Secret   | `TAYORI_D1_DATABASE_ID` | `tayori-db`作成時に表示されたUUID              |
| Variable | `ACCESS_TEAM_DOMAIN`    | Accessのチームドメイン                         |
| Variable | `ACCESS_AUD`            | 対象のAccessアプリのAudience（AUD）タグ        |
| Variable | `TAYORI_APP_HOSTNAME`   | 本番の公開ホスト名（例：`reader.example.com`） |
| Secret   | `CLOUDFLARE_API_TOKEN`  | 本番用API Token                                |

#### Cloudflare Accessの認証設定

preview と production の各 Environment で **Environment variables** に `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` を登録する。
`ACCESS_TEAM_DOMAIN` は `your-team.cloudflareaccess.com` のように、スキームやパスを付けずに指定する。
`production` では `TAYORI_APP_HOSTNAME` も同じ形式で指定する。本番の配備時にこのホストで本番とPreviewの両方を有効にする。

配備時にAccessの2項目をWorkerのテキスト変数に反映する。変更後は対象の環境に再配備する。これらの値はActionsのログに表示されることがあるため、
機密情報を設定しない。ローカルから本番に配備する場合も `.env.example` の変数をシェルに設定する。通常の開発やPRのビルドでは省略できる。

ログインを許可するメールアドレスは、Cloudflare Dashboardで `tayori-app` の `ALLOWED_EMAIL` にSecretとして登録する。

- 本番では初回リリース前にWorkerを作成し、**Settings → Variables and Secrets** で登録する。
- 新しいPreviewには **Settings → Previews Base** で登録する。既存の `main` Previewは個別に更新する。

Workers Secretsから移行する場合は、先にGitHubの変数を登録する。配備後に本番とPreviewの両方でAccessの2項目がテキスト変数になり、
ログインして記事を取得できることを確認する。Previews Baseに同名の古い設定が残っていれば、`ALLOWED_EMAIL` を残してAccessの2項目だけを削除する。

### 4. Workers Buildsとの二重配備を防ぐ

GitHub Actionsを唯一のデプロイ経路にするため、Cloudflare Dashboardの既存Worker `tayori` で **Settings → Builds** を開き、接続済みGitリポジトリを切断する。
`tayori-app`、`tayori-collector-preview`、`tayori-collector`もWorkers Buildsに接続しない。Cloudflare連携のBuild
checkが残っていないことを次のpushで確認する。

### 5. 初回配備を確認

対象ファイルの変更をmainへpushするとPreview workflowが起動する。成功後、Actionsログに出る `tayori-app` のPreview URLとCloudflare Accessの保護状態を確認する。
ProductionはEnvironmentsとCloudflareリソースの準備後に、`main`上のコミットへ`vX.Y.Z`タグを付けて配備する。

自動テストにはappとcollectorのテスト、およびCIで実行するブラウザーE2Eが含まれる。実際のCloudflare環境の動作を保証するものではない。Semgrepは一般的な静的解析であり、
Hono/Workers固有の問題や秘密情報の網羅的検出を保証しない。検出時はログで内容を確認して修正し、誤検出の抑制には理由を記録する。
ブラウザーE2Eのローカル実行方法は[開発・テスト計画](08-development.md#実ブラウザーe2e)を参照する。

ローカル環境で再現する場合は、次のコマンドを実行する。

```sh
npm ci
npm run typecheck
npm test
npm run build
npm audit --omit=dev --audit-level=high
# Pythonの独立した仮想環境にsemgrep==1.178.0をインストールして実行
semgrep scan --config p/default --error --strict --metrics=off --disable-version-check apps packages
```

## Release Please の準備

1. このリポジトリだけに GitHub App をインストールする。Contents、Pull requests、Issues に読み書きを許可し、タグ作成、PRの更新、ラベルとコメントの管理に使う。
2. `release-please` Environment を作り、対象を `main` ブランチに限定する。
   Variable に `RELEASE_APP_CLIENT_ID`、Secret に `RELEASE_APP_PRIVATE_KEY` を登録する。
   この環境には Cloudflare の認証情報を登録しない。Fork のPRからは呼び出さない。
3. ルールセットで App に `v*` タグの作成を許可する。タグの更新・削除制限や main のレビュー要件は維持する。

## 本番Environmentの準備

GitHub Settings → Environmentsで `production` を作成し、以下を登録する。Environmentのデプロイ対象は `v*` タグに限定する。
Rulesetsでmainへの直接pushとリリースタグの変更・削除を制限し、タグ作成者を管理する。これらのGitHub側設定の適用状況は未確認。手動承認を追加したい場合は、利用プランで対応するEnvironmentのrequired
reviewersを設定する。

[Cloudflare Accessの認証設定](#cloudflare-accessの認証設定)と直前の環境別の表を確認する。
`CLOUDFLARE_API_TOKEN` は本番とPreviewで分け、対象アカウントのWorkersデプロイ、D1 migration、Queue設定に必要な権限に絞る。

D1 `tayori-db`、Queue `tayori-jobs`、Accessアプリと本番の公開経路を事前に準備する。CDはD1/Queueの初期作成とAccessポリシー作成を行わない。
appデプロイ後にcollectorのCron/Queue設定も反映されるので、収集開始可能な状態にしておく。監視ログ・トレースの本番設定も初回リリース前に確認する。

本番用APIトークンはビルド後のデプロイ工程にだけ渡す。
タグとコミット、ジョブ結果はActions Summaryに残し、個々のWorkerの更新結果はログで確認する。

設定と検査を終えたら、担当者が Release PR のバージョン、変更履歴、マイグレーションの内容と CI の結果を確認する。
リリースする時点で Release PR を Squash Merge し、Release の実行結果と GitHub Release の公開を確認する。

Securityの指摘が残っている間はリリースも停止する。npm audit と Semgrep はリリース時にも実行する。
