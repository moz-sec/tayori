import { defineConfig, devices } from "@playwright/test";
import baseConfig from "./playwright.config";

export default defineConfig({
  ...baseConfig,
  testMatch: "**/*.visual.spec.ts",
  testIgnore: [],
  reporter: "list",
  preserveOutput: "never",
  use: { ...baseConfig.use, trace: "off", screenshot: "off", video: "off" },
  projects: [
    {
      name: "visual-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } },
    },
  ],
});
