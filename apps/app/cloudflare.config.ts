import process from "node:process";
import { bindings, defineConfig } from "cf/config";
import type { QueueMessage } from "@tayori/shared";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview, mode }) => {
  const preview = isPreview || mode === "preview";
  const hostname = process.env.TAYORI_APP_HOSTNAME;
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
            domains: hostname ? [{ hostname, production: true, previews: true }] : [],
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
        PUBLIC_READS: bindings.rateLimit({
          namespace: preview ? "106" : "105",
          simple: { limit: 120, period: 60 },
        }),
        DB: bindings.d1({
          name: preview ? "tayori-preview-db" : "tayori-db",
          id:
            (preview
              ? process.env.TAYORI_PREVIEW_D1_DATABASE_ID
              : process.env.TAYORI_D1_DATABASE_ID) ?? "00000000-0000-4000-8000-000000000001",
        }),
        JOBS: bindings.queue<QueueMessage>({ name: queueName }),
        ACCESS_TEAM_DOMAIN: bindings.text(process.env.ACCESS_TEAM_DOMAIN ?? ""),
        ACCESS_AUD: bindings.text(process.env.ACCESS_AUD ?? ""),
        ALLOWED_EMAIL: bindings.secret(),
      },
    },
  };
});
