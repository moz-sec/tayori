import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";
import baseConfig from "./playwright.config";

const diagnostics = process.env.VISUAL_DIAGNOSTICS === "1";

export default defineConfig({
  ...baseConfig,
  testMatch: "**/*.visual.spec.ts",
  testIgnore: [],
  reporter: "list",
  outputDir: resolve(
    process.env.PLAYWRIGHT_APP_DIR ?? import.meta.dirname,
    "../../output/playwright/visual-failures",
  ),
  preserveOutput: diagnostics ? "failures-only" : "never",
  use: {
    ...baseConfig.use,
    trace: diagnostics ? "retain-on-failure" : "off",
    screenshot: diagnostics ? "only-on-failure" : "off",
    video: "off",
  },
  projects: [
    {
      name: "visual-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } },
    },
  ],
});
