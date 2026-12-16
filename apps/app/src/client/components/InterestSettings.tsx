import { useEffect, useState, type FormEvent } from "react";
import { MAX_INTEREST_LENGTH } from "@tayori/shared";
import { request } from "../lib/api-client";
import { humanError } from "../lib/errors";

const path = "/settings/interests";
type Response = { data: { interests: string } };

export function InterestSettings({
  onPendingChange,
}: {
  onPendingChange: (pending: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void request<Response>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setDraft(data.interests);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(humanError(cause));
      });
    return () => controller.abort();
  }, [reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || draft === null) return;
    setPending(true);
    onPendingChange(true);
    setError("");
    setSaved(false);
    try {
      const { data } = await request<Response>(path, {
        method: "PUT",
        body: JSON.stringify({ interests: draft }),
      });
      setDraft(data.interests);
      setSaved(true);
    } catch (cause) {
      setError(humanError(cause));
    } finally {
      setPending(false);
      onPendingChange(false);
    }
  }

  return (
    <section className="mt-6 border-t border-base-300 pt-4" aria-labelledby="interests-title">
      <h2 className="text-lg font-bold" id="interests-title">
        おすすめ
      </h2>
      <p className="tayori-settings-description">
        「Clefで選別」を選んだすべての購読先に共通の設定です。新着記事のタイトルと説明を関心事項と一緒にClefに送ります。空欄にすると選別を停止します。
      </p>
      {error && (
        <p role="alert" className="mt-3 text-error">
          {error}
        </p>
      )}
      {draft === null ? (
        error ? (
          <button className="btn btn-sm" type="button" onClick={() => setReload(reload + 1)}>
            関心事項を再読み込み
          </button>
        ) : (
          <p role="status">関心事項を読み込んでいます…</p>
        )
      ) : (
        <form onSubmit={save} className="mt-4 space-y-3">
          <label className="block">
            <span className="mb-2 block font-semibold">関心事項</span>
            <textarea
              className="textarea textarea-bordered w-full resize-y text-sm"
              rows={4}
              maxLength={MAX_INTEREST_LENGTH}
              value={draft}
              disabled={pending}
              placeholder="例：クラウドの新機能やセキュリティの重要な更新。イベントの告知は除く。"
              onChange={(e) => {
                setDraft(e.currentTarget.value);
                setSaved(false);
              }}
            />
          </label>
          <button className="btn btn-primary" type="submit" disabled={pending}>
            {pending ? "保存中…" : "関心事項を保存"}
          </button>
          {saved && (
            <p role="status">
              {draft ? "関心事項を保存しました。" : "Clefによる選別を停止しました。"}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
