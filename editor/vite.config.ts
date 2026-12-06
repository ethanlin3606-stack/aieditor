import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  // Playwright owns e2e/; Vitest runs only the unit tests next to the sources.
  test: { include: ["src/**/*.test.ts"] },
});
