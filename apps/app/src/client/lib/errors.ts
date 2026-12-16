/** Converts API and browser error codes into messages suitable for display. */
export function humanError(error: unknown): string {
  const code = error instanceof Error ? error.message : "UNKNOWN";
  const messages: Record<string, string> = {
    D1_DAILY_READ_LIMIT:
      "データベースの本日の読み取り上限に達しました。次の日本時間9時以降に再読み込みし、状態を確認してください。",
    D1_DAILY_WRITE_LIMIT:
      "データベースの本日の書き込み上限に達しました。次の日本時間9時以降に再読み込みし、状態を確認してください。",
    D1_DATABASE_STORAGE_LIMIT:
      "データベースの容量上限に達しました。Cloudflareの管理画面で容量を確認してください。",
    D1_ACCOUNT_STORAGE_LIMIT:
      "アカウントのデータベース容量上限に達しました。Cloudflareの管理画面で容量を確認してください。",
    ACCESS_NOT_CONFIGURED: "Cloudflare Access の設定が必要です。",
    AUTHENTICATION_REQUIRED: "認証が必要です。ページを再読み込みしてください。",
    ACCOUNT_NOT_ALLOWED: "このアカウントは利用を許可されていません。",
    INVALID_ACCESS_TOKEN: "認証を確認できませんでした。再度ログインしてください。",
    INVALID_COLLECTION_SCHEDULE: "収集方法・取得間隔・実行時刻を確認してください。",
    SOURCE_ALREADY_EXISTS: "この購読先はすでに登録されています。",
    SOURCE_VERSION_CONFLICT:
      "購読設定がほかで更新されました。設定を開き直してから保存してください。",
    INVALID_PUBLIC_FEED:
      "認証情報やクエリを含む購読先は公開できません。URLを変更した場合は保存後に公開設定をやり直してください。",
    INVALID_FEED_URL: "公開されているHTTP/HTTPSのフィードURLを入力してください。",
    VERSION_CONFLICT: "記事の状態が更新されました。再読み込みしてください。",
    ORIGIN_NOT_ALLOWED: "リクエストの送信元を確認できませんでした。",
    FOLDER_ALREADY_EXISTS: "同じ階層に同名のフォルダがあります。",
    FOLDER_DELETE_NAME_CONFLICT:
      "移動先に同名のフォルダがあるため削除できません。子フォルダの名前か移動先を変更してから再試行してください。",
    FOLDER_BUSY: "フォルダを更新中です。完了を待ってください。",
    FOLDER_CYCLE: "フォルダを自分自身や配下へ移動できません。",
    OPML_FEED_LIMIT: "OPMLの購読先は一度に200件までです。",
    INVALID_OPML: "OPMLファイルを読み込めませんでした。",
    OPML_FILE_TOO_LARGE: "OPMLファイルは1MB以下にしてください。",
    OPML_DOCTYPE_NOT_ALLOWED: "DOCTYPEを含むOPMLファイルは読み込めません。",
    OPML_TOO_DEEP: "OPMLのフォルダ階層が深すぎます。",
  };
  return messages[code] ?? `処理に失敗しました（${code}）。`;
}
