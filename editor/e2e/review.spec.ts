// E2E for the real app page (index.html): queue, cut review, persistence across a reload.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");
const GAPS = join(FIXTURES, "gaps.mp4");
const LONG = join(FIXTURES, "long40.mp4");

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
