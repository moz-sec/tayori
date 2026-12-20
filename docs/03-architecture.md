# Cloudflareアーキテクチャ

Cloudflareの制限値は[無料枠・運用設計](07-operations.md)、配備手順は[CI/CD設計](11-ci-cd.md)を参照する。

## 1. システム構成

```mermaid
flowchart LR
    R["閲覧者"] -->|"/ と /api/public/*"| W
    R -->|"ログイン /app"| A
    U["本人のPC / スマートフォン"] --> A["Cloudflare Access"]
    subgraph CF["Cloudflare / Free前提"]
        A -->|"/app と /api/v1/*"| W["tayori-app Worker
公開API・本人用API"]
        W --> S["Static Assets
React + daisyUI"]
        W <--> D[("D1
記事・購読・状態・ジョブ")]
        C["Cron / 毎時"] --> H["collector scheduled
集計・tick送信"]
        H --> Q["Queues
tayori-jobs"]
        Q --> F["collector queue
tick / fetch"]
        F -->|"fetchジョブ送信"| Q
        F <--> D
    end
    F -->|"条件付きGET"| E["外部RSS / Atom"]
    O["cf CLI"] -. "SQL export / restore" .-> D
    O --> B["D1 Time Travel"]
```

| リソース                | 責務                                                           |
| ----------------------- | -------------------------------------------------------------- |
| tayori-app Worker       | API、Access JWT確認、Static Assets経由のReact UI配信           |
| tayori-collector Worker | scheduledは監視集計とtick送信。queueで配信対象選定・取得・整理 |
| D1: tayori-db           | 購読・記事・既読・保存・収集ジョブ・予算を集約するデータベース |
| Queues: tayori-jobs     | tick / fetchメッセージ。本文を入れない                         |
| Cloudflare Access       | 通信元を制限                                                   |

単一の `tayori-app` で公開画面と本人用画面を提供する。記事の見出し、リンク、日時の表示は共用する。
Workerはパスに応じてAPIを振り分ける。公開APIにはD1とレート制限の仕組みだけを渡し、ジョブを送るQueueや認証情報は渡さない。
D1の接続自体には書き込み権限がある。公開APIは専用のSELECT文だけを使い、管理APIを登録しない。
Workers Static Assets を使い、Pages には配置しない。
本人用のAPIはリクエストごとにAccess JWTを検証する。
workers.dev 上の静的アセット自体は Access で保護されない可能性があるため、公開前に Access で保護したカスタムホスト名を用意する。
併せて workers.dev 経路を無効化するか保護し、Preview URLを含む直接アクセス可能な経路でも保護を確認する。

## 2. Cronの役割を限定

FreeのHTTP・Cron CPUは10msであり、XML解析やOPML一括処理をここへ集めない。
Cronは毎時、監視用のD1集計とtickメッセージの送信を行う。
収集対象のD1検索、ジョブ作成、期限整理はQueue consumerで行う。

Queues公式制限ページは保持期間を除きFree/Paid共通とし、consumerの標準CPU上限30秒を記載している。一方Workers一般ページにはPaid向けCPU設定の説明もあるため、
**Freeアカウント上のconsumer実行と設定の受理を最初に実証する**。
[Workers制限](https://developers.cloudflare.com/workers/platform/limits/) /
[Queues制限](https://developers.cloudflare.com/queues/platform/limits/)

## 3. Queue設計

- 1つのQueueを使い、`type: tick | fetch | recommend | summarize` と `schemaVersion: 1` で処理を分岐。
- `tick`: 毎時投入。期限切れジョブ回収、取得期限の購読先を1ページ最大10件ずつ選定、期限切れ記事の小分け整理。必要に応じて継続用tickを送信する。
- `fetch`: `jobId, sourceId, generation` を持つ。1メッセージ1購読先。
- `recommend`: 判定ジョブのIDを持つ。Clefで最大8件の新着記事から掲載対象を選ぶ。
- `summarize`: `articleId` を持つ。1メッセージ1記事。記事のAI要約を生成する（7章）。
- 初期consumer batch sizeは1、concurrencyは1。アプリの取得タイムアウト20秒、全処理目標60秒以内。少数規模では並列度より整合性を優先。
- 技術障害のQueue再試行は最大1回を設計案とする。429/5xxなど既知の取得失敗はD1に次回予定を記録してackする。
- DLQは初期には置かない。消失・保持期限切れはD1の未完了ジョブから再作成する。
- 重複配信と順序入れ替わりを前提とする。メモリ上のフラグをロックに使わない。

## 4. D1とQueue間の整合性

D1 への書き込みと Queue への送信を1つのトランザクションにまとめられないため、D1 の `fetch_jobs` に送信待ちジョブを記録する。

1. tick処理はD1の条件付き更新とbatchでジョブを作成し、次回予定を更新する。対象が取得済み/停止中なら作成しない。送信前に日次予算を予約する。
2. 未送信ジョブを Queue へ送る。送信に成功したら、状態を `sent` に更新する。
3. 送信前の停止なら次tickで再送。送信成功後の記録失敗なら同じjobIdで重複送信され得る。
4. consumerはD1でジョブを条件付きclaimし、leaseとgenerationを取得。完了・古いgenerationは処理しない。
5. 記事書込と最終状態変更は有効なgenerationを条件に実施し、古いconsumerの更新を拒否。
6. 保存成功後にack。保存後ack前の停止でも、再配信は完了記録により無害になる。

D1 batchの原子性だけでは競合防止にならない。各更新の条件、変更件数、予約失敗時のロールバックを結合テストする。
[D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/)

## 5. RSS取得

HTTP(S)の公開URLのみ。URLとリダイレクト先を検証し、認証付きURL・既知の内部IP・localhostを拒否する。DNS再束縛を含む制約は残るため、取得対象の検証は継続課題とする。
公開のURL取得プロキシとしてAPIを提供しない。

- ETag / Last-Modifiedを購読先ごとに保存し、条件付きGET。
- 304では記事解析なし。200ではRSS/Atomを解析し、安定キーで重複排除。
- 展開後本文2MiB、リダイレクト3回、記事200件/応答、文字列上限を設定案とする。
- 上限超過・不正XML時はエラーにし、ETagを更新しない。黙って切り捨てて成功扱いしない。
- 保存はパラメータ上限と50クエリ/実行に合わせた複数行INSERT。収まらない処理はチェックポイントを伴って分割する。
- 分割書込は冪等にし、全記事保存完了後にだけ新ETag・Last-Modified・成功時刻を確定。
- HTMLを安全なプレーンテキスト要約へ変換。外部画像は初期表示で自動ロードしない。

## 6. 認証と公開経路

本番では `/` と `/api/public/*` を公開する。Cloudflare Accessで本番の `/app` と `/api/v1`（いずれも配下を含む）、Previewの全パスを保護する。API Workerは署名・issuer・audience・期限・本人の識別を確認し、未設定/無効時は拒否する。実環境の設定と保護範囲は未確認。
検証済みのプラットフォームidentity機能を使う場合も同じ受け入れ条件を満たす。

静的アセットはWorkerを経由せず配信し、本人用APIはWorkerでも認証する。静的アセットを含む公開経路のAccess保護は別途確認する。collectorのHTTP公開は無効化し、public
route・workers.dev・preview経由の収集起動を作らない。

Cookie認証の更新APIは同一Origin確認、JSON Content-Type、CSRF対策を実施。本人用のAPIレスポンスはprivate/no-store。秘密鍵・APIトークンをブラウザへ渡さない。

## 7. おすすめと記事のAI要約

collectorは採点が有効な購読先に新着記事があり、関心事項が入力されていれば採点を依頼する。
[Clef](https://developers.cloudflare.com/workers-ai/models/clef/) に送るのは、共通の関心事項、記事ごとの識別番号、タイトルの先頭200文字とフィードの説明の先頭500文字まで。
記事ごとに関心事項との一致度を保存する。一覧の共通条件 `RECOMMENDED_SQL` は購読中かつ採点が有効な購読先に限定し、関心事項の版が一致するスコアと最低スコアを比較する。公開一覧（#105）にも同じ条件を使う。
最低スコアを変更しても再判定や過去の記事の自動要約は行わない。判定中に関心事項、購読URL、購読状態、採点、自動要約の設定が変わった場合は結果を使わない。
選別に失敗した記事も通常の一覧に残す。表示名や所属フォルダを変更しても判定は続ける。

採点する場合、collectorは記事、重複判定用のキー、判定ジョブ、Queueの利用枠を同じトランザクションでD1に保存する。採点の利用枠が足りない場合も記事とキーを保存する。
送信に失敗した場合や送信から1時間たっても判定が始まらない場合は、毎時の収集処理で再送する。
判定の実行権は5分で切れる。再判定の際は中断前の利用量が不明なため、元の予約を残して新たに利用枠を予約する。実行権を持つ処理だけが結果を保存して今回の利用量を精算する。
自動要約が `recommended` の場合、Clefの判定結果と一緒に要約の予約待ち状態を保存する。予約に失敗した場合は判定を繰り返さず、予約から再開する。
関心事項を変更したかどうかは、文面と版番号の両方で確認する。フィードで記事の内容が変わると選別結果を消す。自動要約の予約後に内容が変わった場合は、本文を取得せずに予約を返す。

採点ジョブを登録する前に、最大8件ずつ、関心事項、長さを制限した記事のタイトルと説明、判定指示を含む送信JSONのサイズを見積もる。
UTF-8で1バイトを1トークンとみなし、モデル側での整形に備えて30%の余裕を加える。端数は切り上げ、上限を65,536トークンとする。
[Workers AIの料金表](https://developers.cloudflare.com/workers-ai/platform/pricing/) に基づき、入力100万トークンあたり21,818 Neuronsで換算し、
1 Neuron単位で切り上げる。予約量は最大1,430 Neuronsとなる。

登録時は見積もりが残枠に収まるかを確認し、Queueの操作枠を予約する。採点直前に実際に送るJSONで再計算し、実行権の取得とAI利用枠の予約をD1で同時に行う。
いずれかの時点で枠が足りなければ採点を見送る。採点後は `usage.input_tokens` で精算し、使用量が不明なら予約分を残す。
見積もりを超えた場合も実費を記録する。精算時に日次の受付上限を超える可能性があるため、予約量を超えたときは `clef_reservation_exceeded` に推定と実際のトークン数を記録する。

利用者が記事の要約を依頼すると、app Workerが `article_summaries` の状態を `queued` にして、Queueへ `summarize` を送る。
`all` では新着記事と一緒に要約の予約待ちジョブを保存し、採点を待たずに予約する。`recommended` では判定時と予約時の両方で最低スコアを満たす必要がある。
どちらも要約の依頼がない記事だけを予約する。本文取得前とAI呼び出し前に記事の版、購読先の設定の世代、AIの停止状態を確認し、`recommended` では掲載条件も再確認する。条件を満たさなくなった場合はAIの予約を返す。
collectorは要約の依頼と利用枠の予約を同じトランザクションで記録し、予約できた記事の分だけQueueへ送る。

どちらの場合も、collectorは状態を `running` にしてから、次の順に処理する。

1. 記事のURLからHTMLを取得する。取得の制約はRSS取得と同じく、HTTP(S)の公開URLだけを対象とし、リダイレクトのたびに宛先を検査する。応答は2MBと10秒までとする。
2. Readability（linkedom）で本文を抽出する。空白を整理した本文が200文字未満なら、本文がないものとして扱う。
   抽出した本文をMarkdownに変換し、見出しの階層、箇条書き、コードブロック内の改行とインデントを残す。
3. Workers AIの `@cf/google/gemma-4-26b-a4b-it` で要約する。Markdownに変換した本文は先頭から12,000文字までを使う。出力は800トークンまでとし、推論（thinking）は無効にする。
4. 結果を `done` か `failed` で保存する。本文を切り詰めた場合は `source_kind` に `partial` を記録し、画面に「本文の一部から要約」と表示する。取得した本文は保存しない。

app Workerで処理しない理由は、CPU時間にある。評価では、本文抽出のCPU時間がReadabilityで中央値26ms・最大71msとなり、
Workers Freeの10msに収まらなかった。要約の待ち時間も最大59秒あった（Issue #87）。画面は要約の状態を数秒おきに取得して、完了を確かめる。

Workers AIの消費は `daily_usage.reserved_ai_neurons` で管理し、1日8,000 Neuronsまでとする。要約の依頼時に1件あたりの最悪値135 Neuronsを予約し、完了時に実際の消費量で精算する。
手動要約の枠を残すため、選別と自動要約は手動・一括分を含む当日（UTC）の消費量と予約量の合計が今回の予約で4,000 Neuronsを超えない範囲で受け付ける。
Queueの操作枠も手動要約30件分を残す。上限を超えて見送った記事は翌日に繰り越さない。

上限エラー（3036）を受けたら、次の00:00 UTCまで新しい依頼を断る。tickは、リースが切れた `running` と、1時間以上処理されない `queued` を `failed / TIMEOUT` にする。
この処理はその時刻のラウンドとして動き、Queue操作の予約に成功したtickでだけ実行する。条件を満たさない回は、次に条件を満たすtickまで状態が残る。
`queued` のまま失効した要約はAIを呼んでいないので、予約したNeuronsをトリガーで返す。失効した要約はtickを待たずに再依頼できる。
