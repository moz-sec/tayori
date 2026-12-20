# API設計

## 公開API

本番では認証なしでGETを受け付ける。Previewでは公開APIにもCloudflare Accessの認証が必要になる。応答にはエラーを含めて `Cache-Control: no-store` を付ける。
変更要求には405、入力不正には400、アクセス集中時には429、検索失敗時には503を返す。

- `/api/public/navigation` は公開中の購読先（ID、表示名、所属フォルダID）と、その祖先のフォルダ（ID、名前、親ID）を返す。
- `/api/public/articles` は記事の配列 `data` と次ページ用の `nextCursor` を返す。末尾では `null` を返す。
  `scope` は `all`（既定）か `recommended`。任意で `sourceId`、子孫を含む `folderId`、`cursor`、`limit`（既定30、1〜50）を指定する。
  公開日時が新しい順に並べ、日時がない場合は初回取得日時を使う。非公開の購読先や存在しないIDを指定した場合、結果は空になる。
- `/api/public/articles/:id` は1件を `data` に入れて返す。非公開、期限切れ、存在しない記事はすべて404とする。

一覧と詳細の項目は `id`、`sourceTitle`、`title`、`url`、`publishedAt`、`clefScore`、`summary` に限る。
要約は生成が完了し、記事のハッシュが一致した場合だけ返す。HTTPやHTTPSのリンクを含む要約は除く。RSSの説明や本文、フィードURLは返さない。

## 本人用API

ベースパス `/api/v1`、UIと同一オリジン。本人用APIはAccess JWT認証必須（ローカルホスト開発を除く）。時刻JSONはISO 8601 UTC。記事一覧上限50件、既読更新50記事、
購読インポート5件/リクエスト。

## エンドポイント

- Method / Path: GET /me
  - 入力・役割: 本人確認と固定保持日数
  - 成功: 200

- Method / Path: GET /settings/interests、PUT /settings/interests
  - 入力・役割: 全購読先に共通の関心事項を取得・保存する。PUTでは `interests` に500文字以内の自由文を指定する。空欄で選別を停止する。
  - `thresholdPercent` は掲載に必要な最低スコアを示す0〜100の整数。初期値は70で、PUTで省略すると現在の値を維持する。
  - 成功: 200

- Method / Path: GET /folders
  - 入力・役割: 階層と並び順
  - 成功: 200

- Method / Path: POST /folders
  - 入力・役割: name, parentId
  - 成功: 201

- Method / Path: PATCH /folders/:id
  - 入力・役割: name, parentId, sortOrder
  - 成功: 200

- Method / Path: POST /folders/:id/move
  - 入力・役割: direction: up / down。同じ親の隣接フォルダと表示順を交換
  - 成功: 204

- Method / Path: DELETE /folders/:id
  - 入力・役割: 子/購読を親に移動
  - 成功: 204

- Method / Path: GET /sources
  - 入力・役割: active/archived、設定のgeneration、取得状態、購読先別未読数
  - 成功: 200

- Method / Path: POST /sources
  - 入力・役割: url, folderId, title, scoringEnabled, autoSummary（urlのみ必須）
  - 成功: 201（初回取得は非同期）

- Method / Path: PATCH /sources/:id
  - 入力・役割: url, folderId, title, scoringEnabled, autoSummary, isPublic, expectedGeneration（url指定時は必須）
  - 成功: 200

- Method / Path: DELETE /sources/:id
  - 入力・役割: アーカイブ化
  - 成功: 204

- Method / Path: POST /sources/import
  - 入力・役割: sources配列（最大5件）
  - 成功: 200、追加/既存/エラー内訳

- Method / Path: GET /subscriptions.opml
  - 入力・役割: 購読とフォルダをXML出力
  - 成功: 200

- Method / Path: GET /articles
  - 入力・役割: scope, sort, folderId, sourceId, cursor, limit
  - 成功: 200

- Method / Path: GET /articles/:id
  - 入力・役割: 保存済み記事と状態
  - 成功: 200

- Method / Path: PATCH /articles/:id
  - 入力・役割: read, starred, readLater, expectedVersion
  - 成功: 200

- Method / Path: GET /articles/:id/summary
  - 入力・役割: 記事のAI要約の状態と結果。未依頼ならdataはnull。staleは記事・モデル・要約指示が生成後に変わったことを示す
  - 成功: 200

- Method / Path: POST /articles/:id/summary
  - 入力・役割: AI要約の生成を依頼する。生成中なら登録せずに現在の状態を返し、生成済みなら再生成する
  - 一括要約では、記事ごとに `onlyMissing=true` を指定する。依頼済みの記事は、前回の生成に失敗した場合も再生成せず、`skipped: true` と現在の状態を返す
  - 成功: 202（受付）、200（依頼済み）

- Method / Path: POST /articles/read
  - 入力・役割: articleIds（最大50）、read
  - 成功: 200

- Method / Path: GET /status
  - 入力・役割: 最終tick、active件数、失敗中件数
  - 成功: 200

- Method / Path: GET /settings/collection-schedule
  - 入力・役割: 共通収集設定と次回取得予定を取得
  - 成功: 200

- Method / Path: PUT /settings/collection-schedule
  - 入力・役割: 共通収集設定を保存し、購読先の次回予定を再計算
  - 成功: 200

`scope` には `all`、`recommended`（購読中のおすすめ記事）、`unread`、`read-later`、`starred` を指定します。
並び順は `sort=newest`（新着順）が初期値です。`scope=recommended` のときだけ `sort=score`（Clefのスコアが高い順）を指定できます。
同点の記事は新着順に並べます。おすすめには採点が有効な購読先のうち、現在の関心事項で最低スコア以上を取得した記事だけを返します。並び順を変更した場合は `cursor` を省略して先頭から取得してください。
フォルダを指定すると、その子孫にある購読先の記事も対象になります。`cursor` の順序キーは検証し、SQLに直接連結しません。

`GET /status` の収集状態には次の値も含まれる。日時は ISO 8601 形式である。

- `lastSuccessAt`: 有効な購読先の最新の成功日時。未成功なら null。
- `oldestPendingAt`: pending、sent、running の最も古いジョブの作成日時。対象がなければ null。
- `maxConsecutiveFailures`: 有効な購読先の連続失敗数の最大値。対象がなければ 0。
- `queueBudgetStopped`: 当日 UTC の Queue 予約数が次の4操作を予約できない水準なら true。

`POST /sources/import` は、D1上限に達してもHTTP 200で確認済みの追加・既存の結果を保持する。
同じバッチ内で処理を完了できなかった項目と後続の未処理項目は、`status=error` とD1の上限コードで返し、そのバッチの処理を止める。
画面は上限コードを検出すると後続バッチを送らず、別バッチの未処理項目を保持して中断を案内する。
上限以外の予期しないエラーは500へ伝播し、入力不正は従来どおり項目別のエラーとする。

## 共通契約

一覧は`{"data": [], "nextCursor": null}`、単一リソースは`{"data": {}}`形式です。

```json
{"error": {"code": "INVALID_FEED_URL"}}
```

- API は JWT 検証に失敗した場合に401を返し、本人以外からのアクセスには403を返す。Access によるログイン画面へのリダイレクトは API の JSON 応答とは分けて扱い、UI から再ログインを案内する。
- 入力不正400、存在しない/削除済み404、重複URLや更新version競合409、サイズ超過413、認証設定不足503。
- 一括インポートの部分結果を除き、D1の日次読み取り・書き込み上限は503と `D1_DAILY_READ_LIMIT` / `D1_DAILY_WRITE_LIMIT` を返す。Retry-Afterは次のUTC 0時までの秒数。
- 一括インポートの部分結果を除き、D1のDB容量・アカウント容量上限は503と `D1_DATABASE_STORAGE_LIMIT` / `D1_ACCOUNT_STORAGE_LIMIT` を返し、Retry-Afterは付けない。
- 内部のSQLやエラーメッセージは上限エラーの応答へ含めない。変更操作を無条件に自動再送せず、回復後に状態を再取得する。
- PATCHは値を指定する。toggle命令を使わず、再送時に反転させない。
- 単一記事のversion競合は再読込して再操作。まとめて既読は冪等の値設定とし、欠けたIDと更新件数を返す。
- 購読URL正規化と一意制約により移行の再送を許容する。フォルダの重複登録は409を返す。
- 新規購読の登録・インポート時は、初回RSS取得ジョブをQueueへ送信する。RSS取得と記事保存は非同期で行い、送信に失敗した場合は毎時のCollector tickで回収する。
- 画面のRefreshとページ表示はD1に保存済みの記事を再取得するだけとし、RSS取得ジョブは作成しない。
- 記事一覧と記事詳細は、選外でもClefのスコアを `clefScore`（0〜1の数値）で返す。スコアがない場合は `null` を返す。
- 記事一覧と記事詳細は、AI要約の状態を `summaryStatus`（queued / running / done / failed / null）で返す。要約の本文は `GET /articles/:id/summary` で取得する。
- AI要約の依頼は、Workers AIかQueueの1日の上限に達していれば429と `AI_DAILY_LIMIT` / `QUEUE_DAILY_LIMIT` を返す。
  Retry-Afterは上限が戻るまでの秒数。Queueへの送信に失敗したら503と `QUEUE_SEND_FAILED` を返す。
- 名前は100文字、URL は2048文字など、入力値をサーバー側で検証する。すべての SQL で bind パラメータを使う。
- Origin、CSRF、Content-Typeを検証し、CORSで他オリジンを許可しない。GETに更新副作用を持たせない。
- APIはCache-Control: private, no-store。ログにCookie・JWT・記事本文・秘密付きURLを残さない。

大容量SQLバックアップや復元をHTTP APIに実装しない。運用CLIから実施する。

## RSS収集設定

`PUT /settings/collection-schedule` はモードにかかわらず次の4項目が必須。リクエストは4KBまでで、認証、同一Origin、JSON Content-Typeは共通契約に従う。

- `mode`: `interval` または `daily`。
- `interval_hours`: 1・2・3・6・12・24のいずれか。
- `daily_hour_jst`: 0〜23の整数。
- `timezone`: `Asia/Tokyo` 固定。

現在のモードで使用しない項目にも同じ制約が適用される。

```json
{
  "mode": "interval",
  "interval_hours": 6,
  "daily_hour_jst": 0,
  "timezone": "Asia/Tokyo"
}
```

日次モードは `mode: "daily"` とする。`GET` と `PUT` のレスポンスは `{ "data": { ...設定, "next_fetch_at": "ISO 8601 UTC または null" } }`。
有効な購読先がない場合、次回予定はnull。不正入力は400で保存しない。

設定JSONはD1の `app_state` の `collection_schedule` キーに保存する。設定の保存と全購読先の `next_fetch_at` の再計算は同じD1 batchで行い、どちらかが失敗すると両方ロールバックする。
既存記事、記事キー、既読・お気に入り・あとで読むは変更しない。収集時刻と処理中ジョブへの適用は[定期収集の処理フロー](06-sequences.md#収集スケジュールの適用)を参照する。

## フォルダの表示順

`POST /folders/:id/move` は現在の親の中で1つ上・下へ移動する。兄弟は `sort_order, lower(name), id` の順で順位を確定し、兄弟の `sortOrder`
を0からの連番へ正規化しながら対象と隣接位置を単一SQLで交換する。初期値がすべて0でも並べ替えでき、複数リクエストの部分成功は発生しない。先頭を上へ、末尾を下へ移動した場合は並びを維持する。親IDは変更しない。
更新に失敗した場合は順序を確定表示せず、再操作できる。

サイドバーの折りたたみは配下の購読先と子フォルダを隠す。保存先はこのブラウザーのlocalStorageで、他端末とは共有しない。保存が使えないブラウザーでも表示中の開閉は行える。
フォルダ設定の親選択肢には折りたたみにかかわらず全フォルダを表示する。

## フォルダの削除

`DELETE /folders/:id` は直下の子フォルダと購読先を親へ移してフォルダだけを削除する。最上位フォルダを削除した場合、子フォルダは最上位、購読先は未分類へ移る。孫以下の階層、記事・既読・保存状態は維持する。
移動と削除はD1の1つのbatchで行い、移動先の同名フォルダと衝突した場合は `409 FOLDER_DELETE_NAME_CONFLICT` を返して変更全体を取り消す。画面では子フォルダの改名や移動を案内し、
失敗した確認画面を維持する。

## 購読先の更新

`POST /sources`、一括インポートの各項目、`PATCH /sources/:id` で `scoringEnabled`（真偽値）と `autoSummary`（`off`、`all`、`recommended`）を指定できる。
新規登録の初期値は `true` と `recommended`。`all` は全新着記事、`recommended` は最低スコア以上の新着記事を自動要約する。
採点を無効にして `recommended` を明示すると `400 INVALID_AUTO_SUMMARY` を返す。
採点の値が不正な場合や廃止した `recommendationMode` を送った場合は `400 INVALID_SCORING_ENABLED` を返す。
更新時に省略した設定は維持する。ただし、採点を無効にして自動要約を省略した場合は、初期値または現在の値が `recommended` なら `off` に切り替える。
`isPublic` は真偽値で、購読先の一覧と更新結果に含める。
`isPublic: true` を送るときは、確認した購読先の `url` と `expectedGeneration` を指定する。
D1の復元後は世代番号が同じでも別のURLを指すことがあるため、URLまたは世代番号が現在の値と異なる場合は `409 SOURCE_VERSION_CONFLICT` を返す。
URLを省略した場合やクエリなどを含むURLを公開する場合は `400 INVALID_PUBLIC_FEED` を返す。
URLを変更すると公開設定は非公開に戻る。

URLは登録時と同じHTTP/HTTPS・公開先URLの検証と正規化を行い、別の購読先と正規化後のURLが重複する場合は
`409 SOURCE_ALREADY_EXISTS` を返して変更しない。

購読先の一覧・登録・更新のレスポンスには設定の版 `generation` を含む。URLを含むPATCHでは、編集開始時に取得した版を `expectedGeneration` として指定する。不指定は
`400 EXPECTED_SOURCE_GENERATION_REQUIRED`、版の不一致は `409 SOURCE_VERSION_CONFLICT` とし、他端末で先に保存された変更やジョブを変更しない。URL以外の更新でも
`expectedGeneration` を渡せば同じ競合検出を行う。保存直前の競合も、SQLの更新条件で版を照合して検出する。

正規化後のURLが変わると、`generation` を進めて旧URLの未完了ジョブを無効にする。URL変更と旧ジョブの無効化はD1の同じbatchで行い、失敗時は両方をロールバックする。取得中の旧レスポンスも保存時の世代確認で破棄する。
ETag / Last-Modified、旧URLのサイト情報・成功失敗の診断と失敗後の待機期限はリセットする。

URL保存後は新しいURLの取得ジョブをキューに投入する。投入に失敗した場合は定期収集で再試行する。新規登録時の初回取得も同じ仕組みで行う。

購読先IDと既存の記事キー・記事・既読・お気に入り・あとで読むは維持する。記事キーは購読先IDとGUID・Atom ID、または記事URL等から算出する。同じキーの配信は引き続き重複排除し、内容の更新でも既読・保存状態を保つ。
配信元の移行でGUIDや記事URLが変われば別キーとなり、同じ内容でも新規記事として登録される場合がある。過去キーの再計算や記事の無断統合は行わない。

## 購読先の取得状況

`GET /sources` は各購読先に `unreadCount` を返す。未読数は `read_at IS NULL` かつ、期限内、またはお気に入り・あとで読むで保持される記事を対象とし、
記事一覧の未読フィルターと同じ条件で集計する。空の購読先は0件。全購読先の集計を1つのSQLで行い、フィード別の追加API呼び出しは行わない。

`lastCheckedAt` は成功・失敗を含む直近の確認、`lastSuccessAt` は304（更新なし）を含む最終成功。未確認・未成功はnullになる。`errorCode` と `consecutiveFailures`
はCollectorが記録した失敗を示し、成功時にリセットされる。通信例外などQueueの再配信となる失敗は、必ずしもこの状態に記録されない。

`nextFetchAt` は次に収集対象となる時刻で、取得完了時刻ではない。毎時のCron、Queueの待機、予算制限等で実行は遅れ得る。購読解除済みの場合は値が残っていても収集対象外。`GET /status` の `lastTickAt`
は全体の収集スケジューラー実行時刻で、全フィードの取得成功・完了を示さない。
