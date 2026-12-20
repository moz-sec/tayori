import type { Source } from "../types";

type Settings = Pick<Source, "scoringEnabled" | "autoSummary">;

export const defaultAiSettings: Settings = { scoringEnabled: true, autoSummary: "recommended" };

export function SourceAiSettings({
  value,
  onChange,
}: {
  value: Settings;
  onChange: (value: Settings) => void;
}) {
  const { scoringEnabled, autoSummary } = value;
  return (
    <>
      <label className="block text-sm font-semibold">
        Clefスコアリング
        <select
          className="select select-bordered mt-1 w-full"
          name="scoringEnabled"
          value={String(scoringEnabled)}
          onChange={(event) => {
            const enabled = event.currentTarget.value === "true";
            onChange({
              scoringEnabled: enabled,
              autoSummary: !enabled && autoSummary === "recommended" ? "off" : autoSummary,
            });
          }}
        >
          <option value="true">有効</option>
          <option value="false">無効</option>
        </select>
      </label>
      <p className="text-xs text-base-content/70">
        {scoringEnabled
          ? "「設定」で関心事項を入力すると、新着記事を採点し、最低スコア以上の記事を「おすすめ」に表示します。"
          : "この購読先の記事は「おすすめ」に表示されません。"}
      </p>
      <label className="block text-sm font-semibold">
        新着記事の自動要約
        <select
          className="select select-bordered mt-1 w-full"
          name="autoSummary"
          value={autoSummary}
          onChange={(event) =>
            onChange({
              scoringEnabled,
              autoSummary: event.currentTarget.value as Settings["autoSummary"],
            })
          }
        >
          <option value="off">無効</option>
          <option value="all">すべての新着記事</option>
          <option value="recommended" disabled={!scoringEnabled}>
            Clefの最低スコア以上の新着記事
          </option>
        </select>
      </label>
    </>
  );
}
