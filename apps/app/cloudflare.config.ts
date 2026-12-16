import process from "node:process";
import { bindings, defineConfig } from "cf/config";
import type { QueueMessage } from "@tayori/shared";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import * as publicEntry from "./src/public.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview, mode }) => {
  const preview = isPreview || mode === "preview";
  if (mode === "public") {
    if (isPreview) throw new Error("Public Worker does not support Preview");
    return {
      worker: {
        name: "tayori-public",
        entrypoint: publicEntry,
        compatibilityDate: "2026-09-29",
        domains: ["tayori.moz-sec.com"],
        workersDev: false,
        previewUrls: false,
        observability: { enabled: false },
        assets: { notFoundHandling: "single-page-application", runWorkerFirst: ["/api/*"] },
        env: {
          PUBLIC_READS: bindings.rateLimit({
            namespace: "105",
            simple: { limit: 120, period: 60 },
          }),
          DB: bindings.d1({
            name: "tayori-db",
            id: process.env.TAYORI_D1_DATABASE_ID ?? "00000000-0000-4000-8000-000000000001",
          }),
        },
      },
    };
  }
  const queueName = preview ? "tayori-preview-jobs" : "tayori-jobs";

  return {
    worker: {
      // Native Workers Previews are deployments of this Worker, not a second
      // Worker script. The mode selects Preview-safe bindings for cf previews.
      name: "tayori-app",
      compatibilityDate: "2026-09-29",
      entrypoint,
      ...(preview
        ? {
            observability: {
              enabled: true,
              logs: { enabled: true, headSamplingRate: 1 },
            },
          }
        : {
            domains: [
              "app.tayori.moz-sec.com",
              {
                hostname: "tayori.moz-sec.com",
                production: process.env.TAYORI_PUBLIC_READY !== "true",
                previews: true,
              },
            ],
            workersDev: false,
            previewUrls: false,
            observability: {
              enabled: false,
              issues: { enabled: false },
              logs: { enabled: true },
              traces: { enabled: true },
            },
          }),
      assets: {
        notFoundHandling: "single-page-application",
        // The frontend is served publicly from assets; API requests run through the Worker.
        runWorkerFirst: ["/api/*"],
      },
      env: {
        DB: bindings.d1({
          name: preview ? "tayori-preview-db" : "tayori-db",
          id:
            (preview
              ? process.env.TAYORI_PREVIEW_D1_DATABASE_ID
              : process.env.TAYORI_D1_DATABASE_ID) ?? "00000000-0000-4000-8000-000000000001",
        }),
        JOBS: bindings.queue<QueueMessage>({ name: queueName }),
        ACCESS_TEAM_DOMAIN: bindings.secret(),
        ACCESS_AUD: bindings.secret(),
        ALLOWED_EMAIL: bindings.secret(),
      },
    },
  };
});
