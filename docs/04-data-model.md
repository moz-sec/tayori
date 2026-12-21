# データ設計

## 1. ER図

```mermaid
erDiagram
    FOLDERS o|--o{ FOLDERS : parent
    FOLDERS o|--o{ SOURCES : contains
    SOURCES ||--o{ ITEM_KEYS : identifies
    ITEM_KEYS ||--o| ARTICLES : payload
    SOURCES ||--o{ FETCH_JOBS : collects
    FOLDERS {
        string id PK
        string parent_id FK
        string name
    }
    SOURCES {
        string id PK
        string folder_id FK
        string normalized_url UK
        boolean is_public
        int url_changed_at
        string status
        int next_fetch_at
        int generation
    }
    ITEM_KEYS {
        string id PK
        string source_id FK
        string key_hash
        int first_seen_at
    }
    ARTICLES {
        string id PK, FK
        string title
        int expires_at
        int read_at
        boolean starred
        boolean read_later
        int version
    }
    FETCH_JOBS {
        string id PK
        string source_id FK
        string status
        int generation
        int lease_until
    }
    DAILY_USAGE {
        string day_utc PK
        int reserved_queue_ops
        int new_articles
    }
    APP_STATE {
        string key PK
        string value
    }
```

## 2. 論理テーブル

IDはUUID等の不透明文字列、日時はUTCのUnix時刻（秒）に統一する。個人用のためユーザーテーブルは初期に設けない。

- テーブル: folders
  - 主な列・制約: id, parent_id nullable, name, sort_order。循環禁止。親ごとの名前一意（ルートも正規化して制約）

- テーブル: sources
  - 主な列・制約: id, kind=rss, normalized_url UNIQUE, title, folder_id, status(active/archived), interval_minutes,
    next_fetch_at, last_checked_at, last_success_at, etag, last_modified, error_code, error_count, generation,
    scoring_enabled, auto_summary, ai_generation
  - `scoring_enabled` は0か1（初期値）。`auto_summary` は `off`、`all`、`recommended`（初期値）のいずれか。採点が無効なら `CHECK` 制約で `recommended` を拒否する。
  - 既存の `CHECK` 制約に加え、トリガーで `active` と `archived` 以外の状態を拒否する。

- テーブル: item_keys
  - 主な列・制約: id, source_id, key_hash, first_seen_at。UNIQUE(source_id,key_hash)。本文削除後も残す

- テーブル: articles
  - 主な列・制約: id=item_keys.id, title, url, summary_text, published_at nullable, content_hash, read_at nullable, starred,
    read_later, first_seen_at, expires_at, updated_at, version, recommendation, clef_score, score_revision
  - `recommendation` は判定が終わるまでは `NULL`、判定時に選ばれた記事は `selected`、選外は `rejected`、失敗は `failed` とする。
  - `clef_score` は0〜1の実数で、判定に成功した記事にだけ保存する。未採点と失敗は `NULL` とする。`score_revision` が現在の関心事項の版と異なる場合も、取得時にスコアを `NULL` として扱う。

- テーブル: fetch_jobs
  - 主な列・制約: id, source_id, generation, status(pending/sent/running/done/failed), lease_until, attempts, created_at,
    completed_at。稼働中ジョブは購読先ごとに1件

- テーブル: recommendation_jobs
  - 主な列・制約: id, source_id, ai_generation, interests_revision, article_ids, stage, owner, reserved_day, lease_until, dispatch_after
  - 採点ジョブには収集時の関心事項の版を `interests_revision` に記録する。
  - `stage` は判定待ちなら `pending`、判定中は `running`、要約の予約待ちは `summary`。処理が完了したらジョブを削除する。
  - `ai_generation` は購読URL、購読状態、採点、自動要約の設定が変わったときに更新する。表示名やフォルダだけの変更では更新しない。

- テーブル: daily_usage
  - 主な列・制約: day_utc PK, reserved_queue_ops, reserved_ai_neurons, new_articles, observed_rows_read, observed_rows_written。上限付き原子的加算

- テーブル: article_summaries
  - 主な列・制約: article_id PK, status(queued/running/done/failed), summary, model, prompt_version, source_kind(full/partial),
    input_chars, content_hash, auto_content_hash, auto_generation, error_code, neurons, lease_until, requested_at, completed_at
  - `auto_content_hash` は自動要約を予約した時点の記事のハッシュ、`auto_generation` はその時点の購読先の `ai_generation`。手動で依頼した場合はどちらも `NULL`。
  - 記事のAI要約。記事を削除するとトリガーで一緒に削除する。生成時の `content_hash`・`model`・`prompt_version` を保持し、現在の値と異なれば古い要約として扱う

- テーブル: app_state
  - 主な列・制約: key PK, value。収集停止、整理カーソル、最終tick等の少数の状態。全購読先に共通の関心事項は `interests`、最低スコアは `clef_threshold`（百分率の整数）に保存する。
  - 関心事項の変更時に `interests_revision` を増やし、停止後に同じ文面で再開した場合も区別する。

初期スキーマとして [`migrations/0001_initial.sql`](../migrations/0001_initial.sql) を用意した。API の実装に合わせて制約や列を見直し、
テストデータを使ってマイグレーションを検証する。

## 3. 記事キー

優先順はAtom id / RSS guid → 解決済み記事URL → タイトルと配信日時等の安定項目。キー種別を付けてSHA-256化する。GUIDはURLとして扱わず不透明文字列のまま使う。

URLはフラグメント除去、host正規化等の安全な範囲だけを正規化し、意味のあるqueryを無差別に削除しない。購読先間では重複排除しない。IDやURLが変わる配信元では完全一致の保証はできず、フィクスチャで限界を記録する。

- 新規キー: item_keysとarticlesを同じ原子的単位で作成する。キーだけ先に確定しない。
- 既存キー＋記事あり: 内容変更時のみ更新し、既読・保存状態・初回取得日時・期限を維持。
- 既存キー＋記事なし: 期限削除済みなので再作成しない。

`item_keys` は購読解除後も保持する。件数の増加を監視し、自動で期限切れ記事を削除しても同じ記事が再登録されないようにする。将来「履歴を完全に消去」する機能を設ける場合は、
記事が再取り込みされる可能性を明示する操作として別途設計する。

## 公開範囲

`0009_public_sources.sql` で購読先に公開フラグ `is_public` とURL変更時刻 `url_changed_at` を追加する。初期値はどちらも0とする。
購読を解除すると、旧版のアプリからの操作でもD1のトリガーが公開を取り消す。URLを変更した場合もトリガーで公開を解除し、変更時刻を記録する。再公開しても、その時刻と同じ秒かそれ以前に初めて取得した記事は公開しない。
公開対象の検索には `item_keys(source_id, first_seen_at)` の索引を使い、期限を過ぎた記事のキーを読み飛ばす。

## 4. 保持と同時更新

expires_at=first_seen_at+604800。read_atは保持に影響しない。

削除条件は `expires_at <= now AND starred=0 AND read_later=0`。一覧でも同じ条件で期限切れの記事を除外する。記事は最大100行ずつ削除し、`item_keys`
は残す。

保存APIと整理が競合した場合、保存が先なら保持、削除が先なら404を返す。成功していない保存をUIで確定表示しない。公開日時が欠ける記事は一覧の表示順にfirst_seen_atを使う。

## 5. インデックス案

- sources(status,next_fetch_at)、sources(folder_id)
- articles(first_seen_at DESC,id DESC)
- articles(read_at,first_seen_at DESC,id DESC)
- articles(expires_at)、item_keys(source_id,key_hash) UNIQUE
- fetch_jobs(status,lease_until)、fetch_jobs(source_id,generation)
- article_summaries(status,lease_until)

一覧はcursor pagination。OFFSETで全履歴を走査しない。フォルダ階層の検索は循環を排除した再帰CTEを候補とし、実測で読取行数を確認する。保存フラグの追加インデックスは必要になるまで増やさない。

## 6. 削除と復元

folders削除は所属を親へ移動。sourcesはアーカイブ化して保存記事・識別情報を保持。期限切れ記事は保存状態を削除 SQL 内で確認してから削除する。

SQL バックアップにはすべてのテーブルを含める。復元後は古い `running` / `sent` 状態のジョブを無効にし、`generation` を更新して Queue 内の古いメッセージを拒否する。
