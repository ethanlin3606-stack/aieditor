// @slow: a 60-minute video through the real add-file → analyze flow, watching JS heap memory.
//
// What is measured (every 250 ms until analysis finishes, plus once more at the end):
//   1. Main thread: performance.memory.usedJSHeapSize (Chromium launched with --enable-precise-memory-info).
//   2. Every Web Worker (the media work runs in one): V8 heap via CDP Runtime.getHeapUsage, reached through the
//      browser-level DevTools session (Target.attachToTarget on each worker target).
// Peak = max over samples of (main heap + sum of worker heaps), asserted < 300 MB.
// NOT measured: native/WASM memory outside the V8 heap (e.g. decoder buffers) and the browser's other processes.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LONG60 = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "long60.mp4");
const LIMIT = 300 * 1024 * 1024;
const MB = 1024 * 1024;

test("@slow 60-minute video: analysis finishes with JS heap under 300 MB", async ({ page, browser }) => {
  test.setTimeout(600_000);
  const cdp = await browser.newBrowserCDPSession();
  const workers = new Map<string, number>(); // targetId → latest heap bytes
  const sessions = new Map<string, string>(); // sessionId → targetId
  const calls = new Map<number, string>(); // message id → targetId
  let nextId = 1;
  cdp.on("Target.receivedMessageFromTarget", (e: { sessionId: string; message: string }) => {
    const m = JSON.parse(e.message) as { id?: number; result?: { usedSize?: number } };
    const target = m.id !== undefined ? calls.get(m.id) : undefined;
    if (target && m.result?.usedSize !== undefined) workers.set(target, m.result.usedSize);
  });

  async function sampleWorkers() {
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] };
    for (const t of targetInfos.filter((i) => i.type === "worker" || i.type === "dedicated_worker")) {
      let sessionId = [...sessions].find(([, tid]) => tid === t.targetId)?.[0];
      if (!sessionId) {
        sessionId = ((await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: false })) as { sessionId: string }).sessionId;
        sessions.set(sessionId, t.targetId);
      }
      const id = nextId++;
      calls.set(id, t.targetId);
      await cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method: "Runtime.getHeapUsage" }) });
    }
  }
  async function mainHeap(p: Page) {
    return p.evaluate(() => (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize);
  }

  await page.goto("/");
  await expect(page.locator("#app[data-ready]")).toBeAttached({ timeout: 30_000 });
  await page.locator("#add-input").setInputFiles(LONG60);

  let peakMain = 0;
  let peakTotal = 0;
  let peakWorkers = 0;
  let samples = 0;
  const item = page.locator(".queue-item", { hasText: "long60.mp4" });
  const started = Date.now();
  for (;;) {
    const main = await mainHeap(page);
    await sampleWorkers().catch(() => {});
    const w = [...workers.values()].reduce((a, b) => a + b, 0);
    samples++;
    peakMain = Math.max(peakMain, main);
    peakWorkers = Math.max(peakWorkers, w);
    peakTotal = Math.max(peakTotal, main + w);
    expect(main + w, "JS heap (main + workers) must stay under 300 MB").toBeLessThan(LIMIT);
    if ((await item.getAttribute("data-step")) === "review-cuts") break;
    expect(Date.now() - started, "analysis must finish").toBeLessThan(500_000);
    await page.waitForTimeout(250);
  }
  console.log(
    `[memory] samples=${samples} workerTargetsSeen=${workers.size} peakMain=${(peakMain / MB).toFixed(1)}MB ` +
      `peakWorkers=${(peakWorkers / MB).toFixed(1)}MB peakTotal=${(peakTotal / MB).toFixed(1)}MB ` +
      `analysisSeconds=${((Date.now() - started) / 1000).toFixed(1)}`,
  );
  expect(workers.size, "the media worker should have been observed").toBeGreaterThan(0);
  await expect(page.locator(".editor")).toContainText("Cuts"); // review screen is up
});
