import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";

const PORT = 5179;
// This environment ships a Chromium build that @playwright/test does not find on its own.
const PREINSTALLED = "/opt/pw-browsers/chromium";

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 180_000,
  workers: 1,
  // @slow tests download a real model; run them explicitly with --grep @slow.
  grepInvert: process.argv.some((a) => a.includes("@slow")) ? undefined : /@slow/,
  reporter: "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "off",
    launchOptions: existsSync(PREINSTALLED) ? { executablePath: PREINSTALLED } : {},
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/e2e/harness.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
