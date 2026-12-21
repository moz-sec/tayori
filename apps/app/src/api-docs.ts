import { MAX_INTEREST_LENGTH, ARTICLE_SCOPES, AUTO_SUMMARY_MODES } from "@tayori/shared";
import { z, type OpenAPIHono } from "@hono/zod-openapi";

type OpenAPIRegistry = OpenAPIHono["openAPIRegistry"];

/** Describes the validated API handlers, including URL edits and their conflict responses. */
export function registerApiOperations(registry: OpenAPIRegistry) {
  const ErrorResponseSchema = z.object({
    error: z.object({
      code: z.string(),
      requestId: z.string().optional(),
    }),
  });
  const FolderSchema = z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    name: z.string(),
    sortOrder: z.number(),
    unreadCount: z.number().optional(),
  });
  const SourceSchema = z.object({
    id: z.string(),
    scoringEnabled: z.boolean(),
    isPublic: z.boolean(),
    autoSummary: z.enum(AUTO_SUMMARY_MODES),
    generation: z.number().int().min(1),
    folderId: z.string().nullable(),
    title: z.string(),
    siteUrl: z.string().nullable(),
    url: z.string(),
    status: z.enum(["active", "archived"]),
    intervalMinutes: z.number(),
    nextFetchAt: z.string().datetime(),
    lastCheckedAt: z.string().datetime().nullable(),
    lastSuccessAt: z.string().datetime().nullable(),
    errorCode: z.string().nullable(),
    consecutiveFailures: z.number(),
  });
  const ArticleSchema = z.object({
    id: z.string(),
    sourceId: z.string(),
    sourceTitle: z.string(),
    title: z.string(),
    url: z.string(),
    author: z.string().nullable(),
    summary: z.string().nullable(),
    publishedAt: z.string().datetime().nullable(),
    firstSeenAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    read: z.boolean(),
    readAt: z.string().datetime().nullable(),
    starred: z.boolean(),
    readLater: z.boolean(),
    saved: z.boolean(),
    version: z.number(),
    clefScore: z.number().min(0).max(1).nullable(),
    summaryStatus: z.enum(["queued", "running", "done", "failed"]).nullable(),
  });
  const SummarySchema = z.object({
    status: z.enum(["queued", "running", "done", "failed"]),
    summary: z.string().nullable(),
    sourceKind: z.enum(["full", "partial"]).nullable(),
    errorCode: z.string().nullable(),
    stale: z.boolean(),
    requestedAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
  });
  const dataResponse = <T extends z.ZodType>(schema: T) => z.object({ data: schema });
  const CollectionScheduleSchema = z.object({
    mode: z.enum(["interval", "daily"]),
    interval_hours: z.union([
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal(6),
      z.literal(12),
      z.literal(24),
    ]),
    daily_hour_jst: z.number().int().min(0).max(23),
    timezone: z.literal("Asia/Tokyo"),
  });
  const jsonResponse = (schema: z.ZodType, description: string) => ({
    description,
    content: { "application/json": { schema } },
  });
  const commonErrorResponses = {
    400: jsonResponse(ErrorResponseSchema, "入力値が不正です。"),
    401: jsonResponse(ErrorResponseSchema, "Cloudflare Access の認証が必要です。"),
    403: jsonResponse(ErrorResponseSchema, "アクセスが許可されていません。"),
    413: jsonResponse(ErrorResponseSchema, "リクエストサイズが上限を超えています。"),
    415: jsonResponse(ErrorResponseSchema, "Content-Type は application/json が必要です。"),
    503: jsonResponse(
      ErrorResponseSchema,
      "Cloudflare Access が設定されていないか、D1の利用上限に達しました。",
    ),
    500: jsonResponse(ErrorResponseSchema, "内部エラーです。"),
  };

  // The existing handlers keep their custom validation and error behavior. These registry entries
  // describe that API without introducing a second validation pass or changing request semantics.
  registry.registerComponent("securitySchemes", "CloudflareAccess", {
    type: "apiKey",
    in: "header",
    name: "Cf-Access-Jwt-Assertion",
    description:
      "Cloudflare Access が付与するJWT。ブラウザーからの利用では通常自動で付与されます。",
  });

  const addOperation = (operation: {
    method: "get" | "post" | "put" | "patch" | "delete";
    path: string;
    summary: string;
    description?: string;
    request?: {
      params?: z.ZodObject;
      query?: z.ZodObject;
      body?: z.ZodType;
    };
    responses: Record<
      string,
      { description: string; content?: Record<string, { schema: z.ZodType }> }
    >;
  }) => {
    registry.registerPath({
      ...operation,
      security: [{ CloudflareAccess: [] }],
      request: {
        ...(operation.request?.params ? { params: operation.request.params } : {}),
        ...(operation.request?.query ? { query: operation.request.query } : {}),
        ...(operation.request?.body
          ? {
              body: {
                required: true,
                content: {
                  "application/json": { schema: operation.request.body },
                },
              },
            }
          : {}),
      },
      responses: { ...commonErrorResponses, ...operation.responses },
    });
  };

  const interestsSchema = z.object({
    interests: z.string().max(MAX_INTEREST_LENGTH),
    thresholdPercent: z.number().int().min(0).max(100),
  });
  for (const method of ["get", "put"] as const) {
    addOperation({
      method,
      path: "/settings/interests",
      summary:
        method === "get" ? "全購読先に共通の関心事項を取得" : "全購読先に共通の関心事項を保存",
      description:
        "関心事項を空欄にすると採点を停止します。関心事項を変更すると以前のスコアは無効になります。掲載のしきい値は0〜100%で、初期値は70%です。",
      ...(method === "put"
        ? { request: { body: interestsSchema.partial({ thresholdPercent: true }) } }
        : {}),
      responses: { 200: jsonResponse(dataResponse(interestsSchema), "保存済みの関心事項です。") },
    });
    addOperation({
      method,
      path: "/settings/collection-schedule",
      summary: method === "get" ? "共通のRSS収集設定を取得" : "共通のRSS収集設定を保存",
      description:
        "毎時Cronから実行します。保存や記事一覧の更新では即時取得しません。間隔の起点はUTC epochです。保存時に次の時間境界へ予定を再計算し、実行中ジョブと失敗後の待機期限を維持します。未設定時は1時間間隔です。next_fetch_atは有効な購読先の最も早い予定で、取得完了時刻ではありません。",
      ...(method === "put" ? { request: { body: CollectionScheduleSchema } } : {}),
      responses: {
        200: jsonResponse(
          dataResponse(
            CollectionScheduleSchema.extend({ next_fetch_at: z.string().datetime().nullable() }),
          ),
          "保存済み設定と最も早い取得予定です。",
        ),
      },
    });
  }

  const idParams = z.object({
    id: z.string().openapi({
      param: { name: "id", in: "path" },
      example: "folder-uuid",
    }),
  });
  const articleParams = z.object({
    id: z.string().openapi({
      param: { name: "id", in: "path" },
      example: "article-uuid",
    }),
  });
  const emptyResponse = { description: "成功しました。" };
  const nullableIdSchema = z.string().nullable();

  addOperation({
    method: "get",
    path: "/health",
    summary: "稼働確認",
    responses: {
      200: jsonResponse(dataResponse(z.object({ status: z.literal("ok") })), "稼働中です。"),
    },
  });
  addOperation({
    method: "get",
    path: "/me",
    summary: "ログイン中のユーザー",
    responses: {
      200: jsonResponse(
        dataResponse(z.object({ email: z.string().email(), retentionDays: z.number() })),
        "ユーザー情報です。",
      ),
    },
  });
  addOperation({
    method: "get",
    path: "/folders",
    summary: "フォルダ一覧",
    responses: {
      200: jsonResponse(dataResponse(z.array(FolderSchema)), "フォルダ一覧です。"),
    },
  });
  addOperation({
    method: "post",
    path: "/folders",
    summary: "フォルダ作成",
    request: {
      body: z.object({
        name: z.string().min(1).max(100),
        parentId: nullableIdSchema.optional(),
      }),
    },
    responses: {
      201: jsonResponse(dataResponse(FolderSchema), "作成したフォルダです。"),
      409: jsonResponse(ErrorResponseSchema, "同じ階層に同名のフォルダがあります。"),
    },
  });
  addOperation({
    method: "patch",
    path: "/folders/{id}",
    summary: "フォルダ更新",
    request: {
      params: idParams,
      body: z.object({
        name: z.string().min(1).max(100).optional(),
        parentId: nullableIdSchema.optional(),
        sortOrder: z.number().int().min(0).max(100_000).optional(),
      }),
    },
    responses: {
      200: jsonResponse(dataResponse(FolderSchema), "更新後のフォルダです。"),
      404: jsonResponse(ErrorResponseSchema, "フォルダが見つかりません。"),
      409: jsonResponse(ErrorResponseSchema, "名前が重複するか、階層が循環します。"),
    },
  });
  addOperation({
    method: "post",
    path: "/folders/{id}/move",
    summary: "同じ親の中でフォルダの表示順を変更",
    description:
      "現在の順序で隣接する兄弟フォルダと位置を入れ替え、兄弟のsortOrderを単一SQLで正規化します。親は変更しません。先頭・末尾を越える移動は順序を維持します。",
    request: { params: idParams, body: z.object({ direction: z.enum(["up", "down"]) }) },
    responses: {
      204: emptyResponse,
      404: jsonResponse(ErrorResponseSchema, "フォルダが見つかりません。"),
    },
  });
  addOperation({
    method: "delete",
    path: "/folders/{id}",
    summary: "フォルダ削除",
    description:
      "子フォルダと購読先は親フォルダへ移動します。最上位では子フォルダは最上位、購読先は未分類へ移ります。同名フォルダが衝突する場合は何も変更せず409を返します。",
    request: { params: idParams },
    responses: {
      204: emptyResponse,
      404: jsonResponse(ErrorResponseSchema, "フォルダが見つかりません。"),
      409: jsonResponse(
        ErrorResponseSchema,
        "移動先に同名の子フォルダがあります（FOLDER_DELETE_NAME_CONFLICT）。",
      ),
    },
  });
  addOperation({
    method: "get",
    path: "/sources",
    summary: "購読先一覧",
    responses: {
      200: jsonResponse(
        dataResponse(z.array(SourceSchema.extend({ unreadCount: z.number().int().nonnegative() }))),
        "購読先一覧です。未読数は記事一覧と同じ保持条件で集計します。",
      ),
    },
  });

  const aiSettings = {
    scoringEnabled: z.boolean().optional().describe("新規購読時は既定で有効です。"),
    autoSummary: z
      .enum(AUTO_SUMMARY_MODES)
      .optional()
      .describe(
        "all は全新着記事、recommended は最低スコア以上の新着記事を要約します。採点無効時は off または all を指定します。新規購読で省略すると採点有効時は recommended、無効時は off になります。",
      ),
  };
  const sourceInputSchema = z.object({
    ...aiSettings,
    url: z.string().url().max(2048),
    folderId: nullableIdSchema.optional(),
    title: z.string().max(100).optional(),
    siteUrl: z.string().url().optional(),
  });
  addOperation({
    method: "post",
    path: "/sources",
    summary: "購読先追加",
    request: { body: sourceInputSchema },
    responses: {
      201: jsonResponse(dataResponse(SourceSchema), "追加した購読先です。"),
      409: jsonResponse(ErrorResponseSchema, "購読先は登録済みです。"),
    },
  });
  addOperation({
    method: "post",
    path: "/sources/import",
    summary: "購読先を一括インポート",
    description:
      "1回につき最大5件を受け付け、追加・既存・エラーの結果を返します。D1上限時も確認済みの結果を保持し、残りは上限コードの項目別エラーとして返します。",
    request: {
      body: z.object({
        sources: z.array(sourceInputSchema).min(1).max(5),
      }),
    },
    responses: {
      200: jsonResponse(
        dataResponse(
          z.array(
            z.object({
              status: z.enum(["added", "existing", "error"]),
              source: SourceSchema.optional(),
              code: z.string().optional(),
            }),
          ),
        ),
        "各購読先の処理結果です。項目別のD1上限コードで中断を区別します。",
      ),
    },
  });
  addOperation({
    method: "patch",
    path: "/sources/{id}",
    summary: "購読先更新",
    description:
      "URLを含む更新は編集開始時のgenerationをexpectedGenerationとして必ず指定します。不一致なら変更せず409を返します。URL変更時は旧URLの取得ジョブを無効化し、有効な購読先の新URLを取得キューに入れます。キュー投入に失敗した場合は定期収集で再試行します。記事キー・既存記事・既読・保存状態は維持します。同じGUIDや記事URLのキーは引き続き重複排除され、配信元の変更でキーが変わる記事は新規記事となります。",
    request: {
      params: idParams,
      body: z.object({
        url: z.string().url().max(2048).optional(),
        ...aiSettings,
        isPublic: z
          .boolean()
          .optional()
          .describe(
            "公開する場合は、確認した購読先のURLをurlに、世代番号をexpectedGenerationに指定します。",
          ),
        expectedGeneration: z
          .number()
          .int()
          .min(1)
          .max(2_147_483_647)
          .optional()
          .describe(
            "URLを含む更新では必須。編集開始時に取得したgenerationを指定し、不一致時は409になります。",
          ),
        folderId: nullableIdSchema.optional(),
        title: z.string().max(100).optional(),
      }),
    },
    responses: {
      200: jsonResponse(dataResponse(SourceSchema), "更新後の購読先です。"),
      409: jsonResponse(
        ErrorResponseSchema,
        "URLが別の購読先と重複しているか、他の更新と競合しました。",
      ),
      404: jsonResponse(ErrorResponseSchema, "購読先が見つかりません。"),
    },
  });
  addOperation({
    method: "delete",
    path: "/sources/{id}",
    summary: "購読先をアーカイブ",
    request: { params: idParams },
    responses: {
      204: emptyResponse,
      404: jsonResponse(ErrorResponseSchema, "購読先が見つかりません。"),
    },
  });
  addOperation({
    method: "post",
    path: "/sources/{id}/restore",
    summary: "購読先を復元",
    description:
      "購読解除済みの購読先を復元し、記事の取得を開始します。記事や既読状態は維持します。",
    request: { params: idParams },
    responses: {
      200: jsonResponse(dataResponse(SourceSchema), "復元後の購読先です。"),
      404: jsonResponse(ErrorResponseSchema, "購読先が見つかりません。"),
    },
  });
  addOperation({
    method: "get",
    path: "/subscriptions.opml",
    summary: "購読先をOPMLで出力",
    responses: {
      200: {
        description: "OPML形式の購読リストです。",
        content: { "application/xml": { schema: z.string() } },
      },
    },
  });
  addOperation({
    method: "get",
    path: "/articles",
    summary: "記事一覧",
    description:
      "記事一覧の上限は50件です。初期値は新着順です。おすすめではsort=scoreでClefのスコアが高い順に取得できます。続きは同じ並び順でcursorを指定します。",
    request: {
      query: z.object({
        scope: z.enum(ARTICLE_SCOPES).optional(),
        sort: z.enum(["newest", "score"]).optional(),
        folderId: z.string().optional(),
        sourceId: z.string().optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(50).optional(),
      }),
    },
    responses: {
      200: jsonResponse(
        z.object({ data: z.array(ArticleSchema), nextCursor: z.string().nullable() }),
        "記事と次ページカーソルです。",
      ),
    },
  });
  addOperation({
    method: "get",
    path: "/articles/{id}",
    summary: "記事詳細",
    request: { params: articleParams },
    responses: {
      200: jsonResponse(dataResponse(ArticleSchema), "記事詳細です。"),
      404: jsonResponse(ErrorResponseSchema, "記事が見つかりません。"),
    },
  });
  addOperation({
    method: "patch",
    path: "/articles/{id}",
    summary: "記事の状態を更新",
    description:
      "read、starred、readLaterは値で指定します。expectedVersionを指定すると競合を検出できます。",
    request: {
      params: articleParams,
      body: z.object({
        read: z.boolean().optional(),
        starred: z.boolean().optional(),
        readLater: z.boolean().optional(),
        expectedVersion: z.number().int().positive().max(2_147_483_647).optional(),
      }),
    },
    responses: {
      200: jsonResponse(dataResponse(ArticleSchema), "更新後の記事です。"),
      404: jsonResponse(ErrorResponseSchema, "記事が見つかりません。"),
      409: jsonResponse(ErrorResponseSchema, "記事が別の更新で変更されています。"),
    },
  });
  addOperation({
    method: "get",
    path: "/articles/{id}/summary",
    summary: "記事のAI要約を取得",
    description:
      "要約を依頼していない記事はdataがnullです。staleは、記事・モデル・要約指示が生成後に変わったことを示します。",
    request: { params: articleParams },
    responses: {
      200: jsonResponse(dataResponse(SummarySchema.nullable()), "要約の状態と結果です。"),
      404: jsonResponse(ErrorResponseSchema, "記事が見つかりません。"),
    },
  });
  addOperation({
    method: "post",
    path: "/articles/{id}/summary",
    summary: "記事のAI要約を依頼",
    description:
      "記事のURLから本文を取得して要約するジョブを登録します。生成中なら登録せずに現在の状態を返し、生成済みなら再生成します。onlyMissing=true の場合は未依頼の記事だけを受け付けます。",
    request: {
      params: articleParams,
      query: z.object({ onlyMissing: z.enum(["true", "false"]).optional() }),
    },
    responses: {
      200: jsonResponse(
        z.object({ data: SummarySchema.nullable(), skipped: z.boolean().optional() }),
        "依頼済みのため、新規登録しませんでした。",
      ),
      202: jsonResponse(dataResponse(SummarySchema), "要約の生成を受け付けました。"),
      404: jsonResponse(ErrorResponseSchema, "記事が見つかりません。"),
      429: jsonResponse(
        ErrorResponseSchema,
        "AIまたはQueueの1日の上限に達しています（AI_DAILY_LIMIT、QUEUE_DAILY_LIMIT）。",
      ),
      503: jsonResponse(ErrorResponseSchema, "Queueへの登録に失敗しました。"),
    },
  });
  addOperation({
    method: "post",
    path: "/articles/read",
    summary: "記事を一括で既読・未読にする",
    description: "articleIdsは最大50件です。",
    request: {
      body: z.object({ articleIds: z.array(z.string()).max(50), read: z.boolean() }),
    },
    responses: {
      200: jsonResponse(
        dataResponse(z.object({ updated: z.number(), requested: z.number() })),
        "更新件数です。",
      ),
    },
  });
  addOperation({
    method: "get",
    path: "/status",
    summary: "処理状況",
    responses: {
      200: jsonResponse(
        dataResponse(
          z.object({
            lastTickAt: z.string().datetime().nullable(),
            activeSources: z.number(),
            failingSources: z.number(),
            lastSuccessAt: z.string().datetime().nullable(),
            oldestPendingAt: z.string().datetime().nullable(),
            maxConsecutiveFailures: z.number(),
            queueBudgetStopped: z.boolean(),
          }),
        ),
        "定期処理と購読先の状況です。",
      ),
    },
  });
}
