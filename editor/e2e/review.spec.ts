// E2E for the real app page (index.html): queue, cut review, persistence across a reload.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");
const GAPS = join(FIXTURES, "gaps.mp4");
const LONG = join(FIXTURES, "long40.mp4");
const BACKGROUND = join(FIXTURES, "background.mp4");

test.beforeEach(async ({ page }) => {
  page.on("console", (m) => console.log(`[browser] ${m.text()}`));
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
});

async function open(page: Page) {
  await page.goto("/");
  await expect(page.locator("#app[data-ready]")).toBeAttached({ timeout: 30_000 });
}

const queueItem = (page: Page, name: string) => page.locator(".queue-item", { hasText: name });
const cutRows = (page: Page) => page.locator(".cut-row");

/**
 * gaps.mp4's pauses (1.0 s and 1.5 s) are under the 3 s default min pause, so these tests set the
 * settings they rely on: 0.5 s min pause and 0.1 s padding. Waits for the analysis first.
 */
async function shortPauses(page: Page) {
  const minPause = page.getByLabel("Min pause");
  await expect(minPause).toBeEnabled({ timeout: 60_000 });
  await minPause.fill("0.5");
  await page.getByLabel("Padding").fill("0.1");
  await expect(cutRows(page)).toHaveCount(2);
}

test("add gaps.mp4 → 2 cuts; approve/decline; reload + re-add restores them", async ({ page }) => {
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await shortPauses(page);

  // Padding 0 makes the proposals exactly the silent gaps (2.0–3.0, 6.0–7.5).
  await page.getByLabel("Padding").fill("0");
  await expect(cutRows(page).nth(0)).toContainText(/\((0\.9[5-9]|1\.0[0-5]) s\)/); // the 1.0 s gap at 2.0–3.0

  await cutRows(page).nth(0).getByRole("button", { name: "Approve" }).click();
  await cutRows(page).nth(1).getByRole("button", { name: "Decline" }).click();
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "declined");
  await expect(page.locator(".summary")).toContainText("9.0 s");

  await page.waitForTimeout(1000); // autosave debounce is 500 ms
  await page.reload();
  await expect(page.locator("#app[data-ready]")).toBeAttached({ timeout: 30_000 });
  await expect(queueItem(page, "gaps.mp4")).toContainText("Re-add the file");

  await page.getByLabel("Re-add gaps.mp4").setInputFiles(GAPS);
  await expect(cutRows(page)).toHaveCount(2);
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "declined");
  await expect(page.locator(".summary")).toContainText("9.0 s");
  await expect(page.getByLabel("Padding")).toHaveValue("0");

  // The audio is re-read as queued heavy work; then the sliders unlock without touching decided cuts.
  await expect(page.getByLabel("Padding")).toBeEnabled({ timeout: 30_000 });
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "declined");
  // Undo the decline (back to an untouched pending proposal), then change padding.
  await cutRows(page).nth(1).getByRole("button", { name: "Decline" }).click();
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "pending");
  await page.getByLabel("Padding").fill("0.2");
  await expect(cutRows(page).nth(1)).toContainText(/\((1\.0[5-9]|1\.1\d) s\)/); // 1.5 s gap minus 2 × 0.2
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(0)).toContainText(/\((0\.9[5-9]|1\.0[0-5]) s\)/); // decided cut keeps its edges
  await expect(page.locator(".summary")).toContainText("9.0 s");
});

test("defaults: 3 s min pause and 0.25 s padding, so gaps.mp4's short pauses aren't proposed; sliders reach 10 s and 1 s", async ({ page }) => {
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  await expect(page.getByLabel("Min pause")).toHaveValue("3");
  await expect(page.getByLabel("Padding")).toHaveValue("0.25");
  await expect(page.locator(".summary")).toContainText("(no pauses found)");
  await expect(cutRows(page)).toHaveCount(0);
  await expect(page.getByLabel("Min pause")).toHaveAttribute("max", "10");
  await expect(page.getByLabel("Padding")).toHaveAttribute("max", "1");
  await page.getByLabel("Min pause").fill("10");
  await expect(page.getByLabel("Min pause")).toHaveValue("10");
  await page.getByLabel("Padding").fill("1");
  await expect(page.getByLabel("Padding")).toHaveValue("1");
});

test("background voices: a quiet voice behind the main talker is proposed as a cut and labelled; Off removes it", async ({ page }) => {
  await open(page);
  await page.locator("#add-input").setInputFiles(BACKGROUND);
  const slider = page.getByLabel("Background voices");
  await expect(slider).toBeEnabled({ timeout: 60_000 });
  await expect(slider).toHaveValue("12");
  await expect(slider).toHaveAttribute("min", "6");
  // Main talker 0–2 and 6–8 s, a voice 15 dB quieter at 2–6 s, silence at 8–12 s.
  await expect(cutRows(page)).toHaveCount(2);
  const bgRow = cutRows(page).nth(0);
  await expect(bgRow).toContainText("background voices");
  await expect(bgRow).toContainText(/\((3\.[3-6]\d) s\)/); // 4 s minus 0.25 s padding each side
  await expect(cutRows(page).nth(1)).not.toContainText("background voices"); // the silence at the end
  await expect(page.locator(".legend")).toBeVisible();
  await expect(page.locator(".legend")).toContainText("Background voices");
  await expect(page.locator(".bg-lane")).toHaveAttribute("data-stretches", "1");
  const box = await slider.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);

  await slider.fill("31"); // the last position is Off
  await expect(page.locator(".cut-settings")).toContainText("Off");
  await expect(cutRows(page)).toHaveCount(1);
  await expect(cutRows(page).nth(0)).not.toContainText("background voices");
  await expect(page.locator(".legend")).toBeHidden();

  await slider.fill("12");
  await expect(cutRows(page)).toHaveCount(2);
  await expect(cutRows(page).nth(0)).toContainText("background voices");
});

test("background voices: their words are left out of the captions and don't block the cut", async ({ page }) => {
  await page.addInitScript(() => {
    (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__ = [
      { text: "main", start: 0.5, end: 0.9 },
      { text: "quiet", start: 3.5, end: 3.9 },
      { text: "again", start: 6.5, end: 6.9 },
    ];
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(BACKGROUND);
  await expect(page.getByLabel("Background voices")).toBeEnabled({ timeout: 60_000 });
  await expect(cutRows(page)).toHaveCount(2);
  await page.getByRole("button", { name: "Approve all" }).click();
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(page.locator(".editor")).toContainText("Captions ready", { timeout: 30_000 });
  const texts = () => page.locator(".caption-list input").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  expect(await texts()).toEqual(["main", "again"]);
  const left = page.locator(".background-words");
  await expect(left).toContainText("1 word was left out as a background voice");
  await expect(left).toContainText("0:03.5");
  await expect(left).toContainText("quiet");
  await expect(left).not.toContainText(/slider/i);
  // The approved cut over the background voice is still whole: 4 s minus 0.25 s padding each side.
  await page.getByRole("button", { name: "← Back to cuts" }).click();
  await expect(cutRows(page)).toHaveCount(2);
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(0)).toContainText(/\((3\.[3-6]\d) s\)/);
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(left).toBeVisible();

  // Keep restores the word to the captions and the guard protects it (the approved cut is shortened).
  const keep = page.getByRole("button", { name: "Keep “quiet” at 0:03.5" });
  expect((await keep.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await keep.click();
  await expect.poll(texts).toEqual(["main", "quiet", "again"]);
  await expect(left).toBeHidden();
  await expect(page.locator(".guard-note")).toContainText("1 cut you approved or adjusted was shortened or removed");
});

test("Approve all leaves declined cuts declined", async ({ page }) => {
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await shortPauses(page);
  await cutRows(page).nth(1).getByRole("button", { name: "Decline" }).click();
  await page.getByRole("button", { name: "Approve all" }).click();
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "declined");
});

test("two files: the second analyzes while the first is in review", async ({ page }) => {
  await open(page);
  // Record every queue state so a fast analysis can't slip past the check.
  await page.evaluate(() => {
    const w = window as unknown as { __steps: string[][] };
    w.__steps = [];
    const snap = () =>
      w.__steps.push([...document.querySelectorAll<HTMLElement>(".queue-item")].map((el) => el.dataset.step ?? ""));
    new MutationObserver(snap).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  await page.locator("#add-input").setInputFiles([GAPS, LONG]);
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  await shortPauses(page);
  await expect(queueItem(page, "long40.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 120_000 });
  const steps = await page.evaluate(() => (window as unknown as { __steps: string[][] }).__steps);
  expect(steps.some(([a, b]) => a === "review-cuts" && b === "analyzing")).toBe(true);
  // The first job's review screen stays usable throughout.
  await queueItem(page, "gaps.mp4").click();
  await expect(cutRows(page)).toHaveCount(2);
});

test("submitting cuts transcribes and reaches captions", async ({ page }) => {
  await page.addInitScript(() => {
    (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__ = [
      { text: "hello", start: 0.2, end: 0.6 },
      { text: "world", start: 0.7, end: 1.1 },
    ];
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await shortPauses(page);
  await page.getByRole("button", { name: "Approve all" }).click();
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(page.locator(".editor")).toContainText("Captions ready", { timeout: 30_000 });
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
});

test("light mode: an early cap warning on add, analysis still runs, Next is gated on output length", async ({ page }) => {
  await page.addInitScript(() => {
    // No File System Access → light mode (15-minute output cap).
    delete (Window.prototype as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(LONG); // 40 min, no pauses
  await expect(page.locator(".editor")).toContainText("This video is 40 min");
  await expect(page.locator(".editor")).toContainText("you'll need to cut it down to fit");
  await expect(queueItem(page, "long40.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  await expect(page.locator(".editor")).toContainText("at most 15 minutes");
  await expect(page.getByRole("button", { name: /Next: captions/ })).toBeDisabled();
});

test("when everything is cut, Next and Skip are disabled with the reason", async ({ page }) => {
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await shortPauses(page);
  await page.getByRole("button", { name: "Approve all" }).click();
  const drag = async (handle: string, toX: number) => {
    const box = (await page.locator(handle).first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(toX, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
  };
  const tl = (await page.locator(".timeline").boundingBox())!;
  // Stretch the first cut over the whole video (it absorbs the second).
  await drag(".cut-block >> nth=0 >> .handle.end", tl.x + tl.width + 20);
  await expect(cutRows(page)).toHaveCount(1);
  await drag(".cut-block >> nth=0 >> .handle.start", tl.x - 20);
  await expect(page.locator(".summary")).toContainText("→ 0.0 s");
  await expect(page.locator(".editor")).toContainText("Everything is cut, so there is nothing to export.");
  await expect(page.getByRole("button", { name: /Next: captions/ })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Skip captions → Export" })).toBeDisabled();
});

test("re-adding a file whose date changed (phone pickers) asks, then restores its saved work", async ({ page }) => {
  const { readFileSync } = await import("node:fs");
  const payload = () => ({ name: "gaps.mp4", mimeType: "video/mp4", buffer: readFileSync(GAPS) }); // lastModified = now
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.accept()));
  await open(page);
  await page.locator("#add-input").setInputFiles(payload());
  await shortPauses(page);
  await cutRows(page).nth(0).getByRole("button", { name: "Approve" }).click();
  await cutRows(page).nth(1).getByRole("button", { name: "Decline" }).click();
  await page.waitForTimeout(1000); // autosave debounce
  await page.reload();
  await expect(queueItem(page, "gaps.mp4")).toContainText("Re-add the file");

  await page.waitForTimeout(20); // a different lastModified for the second pick
  await page.getByLabel("Re-add gaps.mp4").setInputFiles(payload());
  await expect(cutRows(page)).toHaveCount(2);
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain("Restore your saved work for “gaps.mp4”?");
  await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "approved");
  await expect(cutRows(page).nth(1)).toHaveAttribute("data-state", "declined");
  await expect(page.locator(".queue-item")).toHaveCount(1);

  // Saved under the new key only: after another reload there is still exactly one job, with its decisions.
  await page.waitForTimeout(1000);
  await page.reload();
  await expect(page.locator(".queue-item")).toHaveCount(1);
  await expect(queueItem(page, "gaps.mp4")).toContainText("Re-add the file");
});

/** The audio cache files in the origin-private file system, name → size. */
const audioCache = (page: Page) =>
  page.evaluate(async () => {
    const out: Record<string, number> = {};
    try {
      const dir = (await (await navigator.storage.getDirectory()).getDirectoryHandle("cutter-audio")) as unknown as AsyncIterable<[string, FileSystemFileHandle]>;
      for await (const [name, h] of dir) out[name] = (await h.getFile()).size;
    } catch {
      // no directory: no cache files
    }
    return out;
  });

test("analysis keeps the audio in a cache; transcription reads it (no second decode); a re-read after reload rewrites it", async ({ page }) => {
  const info: string[] = [];
  page.on("console", (m) => info.push(m.text()));
  await page.addInitScript(() => {
    // The real ASR worker loop and audio reading, with these words instead of the model.
    (globalThis as { __FAKE_ASR_RUN__?: unknown }).__FAKE_ASR_RUN__ = { words: [{ text: "hello", start: 0.2, end: 0.6 }] };
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS);
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  // 10 s of 16 kHz Int16 after a 16-byte header.
  let files = Object.values(await audioCache(page));
  expect(files).toHaveLength(1);
  expect(Math.abs(files[0] - (16 + 10 * 16000 * 2))).toBeLessThanOrEqual(2 * 16000 * 0.05);

  // After a reload the cache is gone (say, cleared); re-adding the file re-reads the audio and rewrites it.
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry("cutter-audio", { recursive: true }));
  await page.waitForTimeout(1000); // autosave debounce
  await page.reload();
  await expect(page.locator("#app[data-ready]")).toBeAttached({ timeout: 30_000 });
  await page.getByLabel("Re-add gaps.mp4").setInputFiles(GAPS);
  await expect(page.getByLabel("Padding")).toBeEnabled({ timeout: 30_000 });
  await expect.poll(async () => Object.values(await audioCache(page))).toHaveLength(1);

  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions", { timeout: 30_000 });
  await expect(page.locator(".caption-row .cap-text")).toHaveValue("hello");
  // One 30 s window, read from the cache; pcm16k (a second decode of the video) never ran.
  expect(info).toContain("[asr] audio windows: 1 from the cache, 0 decoded");
  // Transcribed: the cache isn't needed any more.
  await expect.poll(() => audioCache(page)).toEqual({});
  await expect(page.locator(".skipped")).toBeHidden();
});

test("a window that can't be read or transcribed is skipped and reported; the job still reaches caption review", async ({ page }) => {
  await page.addInitScript(() => {
    (globalThis as { __FAKE_ASR_RUN__?: unknown }).__FAKE_ASR_RUN__ = {
      words: [
        { text: "early", start: 10, end: 10.4 },
        { text: "lost", start: 100, end: 100.4 },
        { text: "later", start: 200, end: 200.4 },
      ],
      failWindows: [3], // the window at 87 s, which owns 87.5–116.5 s
    };
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(LONG);
  await expect(queueItem(page, "long40.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(queueItem(page, "long40.mp4")).toHaveAttribute("data-step", "review-captions", { timeout: 60_000 });
  await expect(page.locator(".skipped")).toHaveText("No captions for 1:27–1:57 (that part couldn't be transcribed).");
  const lines = page.locator(".caption-row .cap-text");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toHaveValue("early");
  await expect(lines.nth(1)).toHaveValue("later");

  // Parts were skipped: the audio cache stays for a later run (it goes when the job is done or removed).
  expect(Object.keys(await audioCache(page))).toHaveLength(1);

  // Saved with the job: still reported after a reload.
  await page.waitForTimeout(1000);
  await page.reload();
  await page.getByLabel("Re-add long40.mp4").setInputFiles(LONG);
  await expect(page.locator(".skipped")).toHaveText("No captions for 1:27–1:57 (that part couldn't be transcribed).");
});

test("when every window fails the step fails; Retry transcribes again from the audio cache (no decode)", async ({ page }) => {
  const info: string[] = [];
  page.on("console", (m) => info.push(m.text()));
  await page.addInitScript(() => {
    (globalThis as { __FAKE_ASR_RUN__?: unknown }).__FAKE_ASR_RUN__ = { words: [{ text: "hello", start: 0.2, end: 0.6 }], failWindows: [0] };
  });
  await open(page);
  await page.locator("#add-input").setInputFiles(GAPS); // one 30 s window
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "failed", { timeout: 30_000 });
  await expect(page.locator(".editor")).toContainText("This step failed: Test: window 0 fails.");
  expect(Object.keys(await audioCache(page))).toHaveLength(1); // kept for the retry

  // The next run works (e.g. the model or audio problem was passing).
  await page.evaluate(() => ((globalThis as unknown as { __FAKE_ASR_RUN__: { failWindows: number[] } }).__FAKE_ASR_RUN__.failWindows = []));
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions", { timeout: 30_000 });
  await expect(page.locator(".caption-row .cap-text")).toHaveValue("hello");
  // Both runs read the cache; the video was never decoded again.
  expect(info.filter((t) => t.startsWith("[asr] audio windows:"))).toEqual([
    "[asr] audio windows: 1 from the cache, 0 decoded",
    "[asr] audio windows: 1 from the cache, 0 decoded",
  ]);
  await expect.poll(() => audioCache(page)).toEqual({}); // no gaps this time: dropped
});
