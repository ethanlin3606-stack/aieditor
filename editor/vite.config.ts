import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  // Only imported from the ASR worker, so the dev server would otherwise discover it late and reload the page.
  optimizeDeps: { include: ["@huggingface/transformers"] },
  // Playwright owns e2e/; Vitest runs only the unit tests next to the sources.
  test: { include: ["src/**/*.test.ts"] },
});
