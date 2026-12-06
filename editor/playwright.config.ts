import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";

const PORT = 5179;

function excludedTags(): RegExp | undefined {
  const asked = (tag: string) => process.argv.some((a) => a.includes(tag));
  const tags = ["@slow", "@realmodel"].filter((t) => !asked(t));
  return tags.length ? new RegExp(tags.join("|")) : undefined;
}
// This environment ships a Chromium build that @playwright/test does not find on its own.
const PREINSTALLED = "/opt/pw-browsers/chromium";

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 180_000,
  workers: 1,
  // Tagged tests are left out of the default run:
  //   @slow      the 60-minute memory check in long.spec.ts (`npm run e2e:slow`)
  //   @realmodel downloads the real Whisper model from huggingface.co (`npm run e2e:realmodel`; CI's real-model job)
  grepInvert: excludedTags(),
  // In CI, failures (and the real-model test's ::notice lines) also become GitHub annotations.
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "off",
    launchOptions: {
      // Exposes exact performance.memory numbers (used by the @slow memory check).
      args: ["--enable-precise-memory-info"],
      ...(existsSync(PREINSTALLED) ? { executablePath: PREINSTALLED } : {}),
    },
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/e2e/harness.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
