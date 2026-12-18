import { useEffect, useState, type FormEvent } from "react";
import { MAX_INTEREST_LENGTH } from "@tayori/shared";
import { request } from "../lib/api-client";
import { humanError } from "../lib/errors";

const path = "/settings/interests";
type Response = { data: { interests: string; thresholdPercent: number } };

export function InterestSettings({
  onSaved,
  onPendingChange,
}: {
  onSaved: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [threshold, setThreshold] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void request<Response>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) {
          setDraft(data.interests);
          setThreshold(String(data.thresholdPercent));
        }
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
        body: JSON.stringify({ interests: draft, thresholdPercent: Number(threshold) }),
      });
      setDraft(data.interests);
      setThreshold(String(data.thresholdPercent));
      setSaved(true);
      onSaved();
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
        採点が有効な購読先の新着記事のタイトルと説明を、関心事項と一緒にClefに送ります。関心事項を変更すると以前のスコアは無効になります。空欄にすると採点を停止します。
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
          <label className="flex flex-wrap items-center gap-2 font-semibold">
            おすすめに掲載する最低スコア（%）
            <input
              type="number"
              className="input input-bordered input-sm w-24 tabular-nums"
              min={0}
              max={100}
              step={1}
              required
              disabled={pending}
              value={threshold}
              onChange={(e) => {
                setThreshold(e.currentTarget.value);
                setSaved(false);
              }}
            />
          </label>
          <p className="tayori-settings-description">
            この値以上の記事を掲載します。保存すると過去の採点済み記事にも反映されます。過去の記事は自動要約しません。
          </p>
          <button className="btn btn-primary" type="submit" disabled={pending}>
            {pending ? "保存中…" : "おすすめ設定を保存"}
          </button>
          {saved && (
            <p role="status">
              {draft ? "おすすめ設定を保存しました。" : "Clefによる採点を停止しました。"}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
