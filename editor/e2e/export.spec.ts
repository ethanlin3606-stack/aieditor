// E2E for the caption + export screens on the real app page (index.html), desktop and phone.
import { devices, expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");
const GAPS = join(FIXTURES, "gaps.mp4");
const LONG = join(FIXTURES, "long40.mp4");
const NOAUDIO = join(FIXTURES, "noaudio.mp4");
const FRAME = 1 / 30; // gaps.mp4 is 30 fps
const CODEC_NAMES: Record<string, string> = { avc: "h264", vp9: "vp9", aac: "aac", opus: "opus" };

// Speech in the loud parts of gaps.mp4 (silent at 2.0–3.0 and 6.0–7.5 s).
const WORDS = [
  { text: "one", start: 0.2, end: 0.5 },
  { text: "two", start: 0.6, end: 0.9 },
  { text: "three", start: 1.0, end: 1.3 },
  { text: "four", start: 1.4, end: 1.7 },
  { text: "five", start: 3.3, end: 3.6 },
  { text: "six", start: 3.7, end: 4.0 },
  { text: "seven", start: 4.1, end: 4.4 },
];

type Mode = { kind: string; container: "mp4" | "webm"; videoCodec: string; audioCodec: string };

function probe(bytes: Buffer, ext: string) {
  const dir = mkdtempSync(join(tmpdir(), "export-e2e-"));
  try {
    const file = join(dir, `out.${ext}`);
    writeFileSync(file, bytes);
    const json = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { encoding: "utf8" });
    return JSON.parse(json) as { format: { duration: string }; streams: { codec_type: string; codec_name: string }[] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The mode the app picked, from the same capability probe it uses. */
async function appMode(page: Page): Promise<Mode> {
  return page.evaluate(async () => {
    const { detectCaps } = await import("/src/media/caps.ts");
    const { decideMode } = await import("/src/core/capabilities.ts");
    return decideMode(await detectCaps()) as Mode;
  });
}

function expectOutput(bytes: Buffer, mode: Mode, keptSec: number) {
  const info = probe(bytes, mode.container);
  const video = info.streams.filter((s) => s.codec_type === "video");
  const audio = info.streams.filter((s) => s.codec_type === "audio");
  expect(video.map((s) => s.codec_name)).toEqual([CODEC_NAMES[mode.videoCodec]]);
  expect(audio.map((s) => s.codec_name)).toEqual([CODEC_NAMES[mode.audioCodec]]);
  const dur = Number(info.format.duration);
  console.log(`output ${dur.toFixed(3)} s, kept time ${keptSec.toFixed(3)} s, ${mode.container}`);
  expect(Math.abs(dur - keptSec)).toBeLessThanOrEqual(FRAME);
}

const queueItem = (page: Page, name: string) => page.locator(".queue-item", { hasText: name });
const cutRows = (page: Page) => page.locator(".cut-row");
const captionInputs = (page: Page) => page.locator(".caption-row .cap-text");

async function open(page: Page) {
  page.on("console", (m) => console.log(`[browser] ${m.text()}`));
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  page.on("dialog", (d) => void d.accept());
  await page.goto("/");
  await expect(page.locator("#app[data-ready]")).toBeAttached({ timeout: 30_000 });
}

/**
 * gaps.mp4's pauses (1.0 s and 1.5 s) are under the 3 s default min pause: set a 0.5 s min pause (and
 * the given padding) once analysed, so both gaps are proposed.
 */
async function shortPauses(page: Page, padding = "0") {
  const minPause = page.getByLabel("Min pause");
  await expect(minPause).toBeEnabled({ timeout: 60_000 });
  await minPause.fill("0.5");
  await page.getByLabel("Padding").fill(padding);
  await expect(cutRows(page)).toHaveCount(2);
}

/**
 * gaps.mp4 is one steady tone with silent gaps, so a fake word placed in a gap measures as silence: with
 * "Background voices" on (the default) it would count as a background voice. Tests that need such a word
 * treated as the main talker's speech turn the setting Off.
 */
async function backgroundOff(page: Page) {
  await page.getByLabel("Background voices").fill("31");
  await expect(page.locator(".cut-settings")).toContainText("Off");
}

/** Approve both gaps with padding 0 (cuts = the silent gaps), submit, and wait for the caption lines. */
async function toCaptions(page: Page) {
  await shortPauses(page);
  await page.getByRole("button", { name: "Approve all" }).click();
  await page.getByRole("button", { name: /Next: captions/ }).click();
  await expect(captionInputs(page)).toHaveCount(3, { timeout: 30_000 });
}

/** The app's own kept time (output seconds), shown on the export screen. */
async function keptTime(page: Page): Promise<number> {
  const kept = Number(await page.locator(".out-length").getAttribute("data-seconds"));
  // Padding 0 makes the cuts the 1.0 s and 1.5 s gaps, so 10 s of source keeps 7.5 s (to the 10 ms analysis grid).
  expect(Math.abs(kept - 7.5)).toBeLessThanOrEqual(0.04);
  return kept;
}

const injectWords = (page: Page) =>
  page.addInitScript((words) => {
    (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__ = words;
  }, WORDS);

/** The app's temporary export files in the origin-private file system (light mode), name → size. */
const temps = (page: Page) =>
  page.evaluate(async () => {
    const out: Record<string, number> = {};
    try {
      const dir = (await (await navigator.storage.getDirectory()).getDirectoryHandle("cutter-exports")) as unknown as AsyncIterable<[string, FileSystemFileHandle]>;
      for await (const [name, h] of dir) out[name] = (await h.getFile()).size;
    } catch {
      // no directory: no temp files
    }
    return out;
  });

const noFileSystemAccess = (page: Page) =>
  page.addInitScript(() => {
    delete (Window.prototype as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });

test.describe("desktop", () => {
  test("captions → edit → export → done; output matches the kept time; next video opens", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      (globalThis as { __FORCE_BUFFER_EXPORT__?: boolean }).__FORCE_BUFFER_EXPORT__ = true;
    });
    await open(page);
    const mode = await appMode(page);
    expect(mode.kind).toBe("full");
    await page.locator("#add-input").setInputFiles([
      { name: "gaps.mp4", mimeType: "video/mp4", buffer: readFileSync(GAPS) },
      { name: "second.mp4", mimeType: "video/mp4", buffer: readFileSync(GAPS) },
    ]);
    await toCaptions(page);

    // 3-word lines, never across a gap.
    await expect(captionInputs(page).nth(0)).toHaveValue("one two three");
    await expect(captionInputs(page).nth(1)).toHaveValue("four");
    await expect(captionInputs(page).nth(2)).toHaveValue("five six seven");
    // Merging "four" into "five six seven" would cross the approved 2.0–3.0 cut.
    await expect(page.locator(".caption-row").nth(1).getByRole("button", { name: "Merge ↓" })).toBeDisabled();
    await page.getByLabel("Caption 1 text").fill("one TWO three");
    await expect(page.getByLabel("Caption 1 text")).toHaveValue("one TWO three");

    // The preview font is the bundled Montserrat ExtraBold.
    await expect.poll(() => page.evaluate(() => document.fonts.check("800 20px Montserrat", "Ag"))).toBe(true);

    await page.getByRole("button", { name: "Export with captions →" }).click();
    // While it runs: progress, a time-left estimate and that the file is built in memory (forced buffer).
    await expect(page.locator(".export-panel")).toContainText(/About .+ left · the file is built in this browser's memory/);
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    const kept = await keptTime(page);
    const link = page.getByRole("link", { name: /Download gaps-cut\./ });
    await expect(link).toHaveAttribute("download", `gaps-cut.${mode.container}`);
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    expectOutput(readFileSync(await download.path()), mode, kept);

    // The edit was saved with the job (captions are burned in from these lines).
    await page.getByRole("button", { name: "Open next video in queue" }).click();
    await expect(page.locator(".ed-head h1")).toHaveText("second.mp4");
    await expect(page.locator(".ed-head h1")).toBeFocused();
    await expect(queueItem(page, "second.mp4")).toHaveAttribute("aria-current", "true");
  });

  test("cancelling an export returns to captions; Skip captions then exports without them", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      (globalThis as { __FORCE_BUFFER_EXPORT__?: boolean }).__FORCE_BUFFER_EXPORT__ = true;
    });
    await open(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page);

    await page.getByRole("button", { name: "Export with captions →" }).click();
    await page.getByRole("button", { name: "Cancel export" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
    await expect(page.locator(".notice[role=status]")).toContainText("Export of “gaps.mp4” cancelled.");
    await expect(captionInputs(page)).toHaveCount(3); // the lines are kept

    await page.getByRole("button", { name: "Skip captions" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    await expect(page.getByRole("link", { name: /Download gaps-cut\./ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open next video in queue" })).toBeDisabled();
  });
  test("← Back to cuts from captions: no re-transcribe; edits kept; a line crossing a new cut is split", async ({ page }) => {
    // "two three" spans the 2.0–3.0 gap (no word inside the cut, which the word guard would forbid);
    // it is one line while that cut is declined.
    const words = [
      { text: "one", start: 0.2, end: 0.5 },
      { text: "two", start: 2.0, end: 2.2 },
      { text: "three", start: 2.8, end: 3.0 },
      { text: "four", start: 3.1, end: 3.4 },
    ];
    await page.addInitScript((w) => {
      const g = globalThis as unknown as { __asrCalls: number };
      g.__asrCalls = 0;
      Object.defineProperty(globalThis, "__FAKE_ASR__", { configurable: true, get: () => (g.__asrCalls++, w) });
    }, words);
    await open(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    // Padding 0.25 leaves the 2.0–3.0 gap's cut (about 2.25–2.75) clear of "two" and "three".
    await shortPauses(page, "0.25");
    await backgroundOff(page); // "two" and "three" sit in the silent gap: speech here, not background
    await cutRows(page).nth(0).getByRole("button", { name: "Decline" }).click();
    await cutRows(page).nth(1).getByRole("button", { name: "Approve" }).click();
    await page.getByRole("button", { name: /Next: captions/ }).click();
    await expect(captionInputs(page)).toHaveCount(3, { timeout: 30_000 });
    await expect(captionInputs(page).nth(1)).toHaveValue("two three");
    await page.getByLabel("Caption 1 text").fill("ONE");

    await page.getByRole("button", { name: "← Back to cuts" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-cuts");
    await expect(cutRows(page).nth(0)).toHaveAttribute("data-state", "declined");
    await cutRows(page).nth(0).getByRole("button", { name: "Approve" }).click();
    await page.getByRole("button", { name: /Next: captions/ }).click();

    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
    await expect(captionInputs(page)).toHaveCount(4);
    expect(await captionInputs(page).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(["ONE", "two", "three", "four"]);
    expect(await page.evaluate(() => (globalThis as unknown as { __asrCalls: number }).__asrCalls)).toBe(1);
  });

  test("word guard: back in cut review, a dragged or nudged edge stops at the nearest word", async ({ page }) => {
    await injectWords(page);
    await open(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page); // cuts 2.0–3.0 and 6.0–7.5; "seven" ends at 4.4
    await page.getByRole("button", { name: "← Back to cuts" }).click();
    await expect(cutRows(page)).toHaveCount(2);
    const box = (await page.locator(".cut-block >> nth=1 >> .handle.start").boundingBox())!;
    const tl = (await page.locator(".timeline").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(tl.x + 5, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    // Without the guard it would reach 0 and swallow the first cut; it stops after "seven" instead.
    await expect(cutRows(page)).toHaveCount(2);
    await expect(cutRows(page).nth(1).locator(".cut-label")).toContainText("0:04.40–");
    await page.getByRole("button", { name: "Start of cut 2 0.05 s earlier" }).click();
    await expect(cutRows(page).nth(1).locator(".cut-label")).toContainText("0:04.40–");
    // The first cut's end can't be nudged into "five" (3.3) either: it stops at 3.30.
    for (let i = 0; i < 8; i++) await page.getByRole("button", { name: "End of cut 1 0.05 s later" }).click();
    await expect(cutRows(page).nth(0).locator(".cut-label")).toContainText("–0:03.30");
  });

  test("word guard: an approved cut with speech in it is shortened, and the captions screen says so", async ({ page }) => {
    // A word inside the approved 6.0–7.5 cut (with padding 0, the cut is the whole gap).
    await page.addInitScript((words) => {
      (globalThis as { __FAKE_ASR__?: unknown }).__FAKE_ASR__ = [...words, { text: "um", start: 6.9, end: 7.1 }];
    }, WORDS);
    await open(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await shortPauses(page);
    await backgroundOff(page); // "um" sits in the silent gap: speech here, not background
    await page.getByRole("button", { name: "Approve all" }).click();
    await page.getByRole("button", { name: /Next: captions/ }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions", { timeout: 30_000 });
    await expect(page.locator(".guard-note")).toHaveText("1 cut you approved or adjusted was shortened or removed because speech was found there.");
    // Shown on that screen only: gone on the next one.
    await page.getByRole("button", { name: "← Back to cuts" }).click();
    await expect(page.locator(".guard-note")).toBeHidden();
    await expect(cutRows(page)).toHaveCount(2);
    await expect(cutRows(page).nth(1).locator(".cut-label")).toContainText(/0:06\.0\d–0:06\.90/); // the gap's start (to the analysis grid) up to "um"
  });

  test("a video without sound says so, skips captions (no model) and exports", async ({ page, context }) => {
    const requests: string[] = [];
    context.on("request", (r) => requests.push(r.url()));
    await page.addInitScript(() => {
      const g = globalThis as unknown as { __asrCalls: number; __FORCE_BUFFER_EXPORT__: boolean };
      g.__asrCalls = 0;
      g.__FORCE_BUFFER_EXPORT__ = true;
      Object.defineProperty(globalThis, "__FAKE_ASR__", { configurable: true, get: () => (g.__asrCalls++, []) });
    });
    await open(page);
    const mode = await appMode(page);
    await page.locator("#add-input").setInputFiles(NOAUDIO);
    await expect(queueItem(page, "noaudio.mp4")).toHaveAttribute("data-step", "review-cuts", { timeout: 60_000 });
    await expect(page.locator(".editor")).toContainText("This video has no sound, so there are no pauses to cut and nothing to caption.");
    await expect(page.getByRole("button", { name: /Next: captions/ })).toBeHidden();
    await page.getByRole("button", { name: "Export →" }).click();
    await expect(queueItem(page, "noaudio.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    const link = page.getByRole("link", { name: /Download noaudio-cut\./ });
    const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
    const info = probe(readFileSync(await download.path()), mode.container);
    expect(info.streams.map((s) => s.codec_type)).toEqual(["video"]);
    expect(Math.abs(Number(info.format.duration) - 3)).toBeLessThanOrEqual(FRAME);
    expect(await page.evaluate(() => (globalThis as unknown as { __asrCalls: number }).__asrCalls)).toBe(0);
    expect(requests.filter((u) => !u.startsWith(new URL(page.url()).origin) && !u.startsWith("blob:"))).toEqual([]);
  });

  test("Skip captions → Export straight from cut review", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      (globalThis as { __FORCE_BUFFER_EXPORT__?: boolean }).__FORCE_BUFFER_EXPORT__ = true;
    });
    await open(page);
    const mode = await appMode(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await shortPauses(page);
    await page.getByRole("button", { name: "Approve all" }).click();
    await page.getByRole("button", { name: "Skip captions → Export" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    const kept = await keptTime(page);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: /Download gaps-cut\./ }).click()]);
    expectOutput(readFileSync(await download.path()), mode, kept);
  });

  test("full mode: Export asks for a file and streams into it; a cancelled export leaves no file", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      // Stand-in for the save picker: an origin-private file (a real FileSystemFileHandle).
      const w = window as unknown as { __picked: string[]; showSaveFilePicker: unknown };
      w.__picked = [];
      w.showSaveFilePicker = async (o: { suggestedName: string }) => {
        w.__picked.push(o.suggestedName);
        const dir = await navigator.storage.getDirectory();
        return dir.getFileHandle(`${w.__picked.length}-${o.suggestedName}`, { create: true });
      };
    });
    await open(page);
    const mode = await appMode(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page);
    const files = () =>
      page.evaluate(async () => {
        const out: Record<string, number> = {};
        const dir = (await navigator.storage.getDirectory()) as unknown as AsyncIterable<[string, FileSystemHandle]>;
        // Files only: the app's own folders (e.g. the audio cache) live here too.
        for await (const [name, h] of dir) if (h.kind === "file") out[name] = (await (h as FileSystemFileHandle).getFile()).size;
        return out;
      });

    await page.getByRole("button", { name: "Export with captions →" }).click();
    await page.getByRole("button", { name: "Cancel export" }).click();
    await expect(page.locator(".notice[role=status]")).toContainText("The unfinished file was removed.");
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
    expect(await files()).toEqual({});

    await page.getByRole("button", { name: "Export with captions →" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    const name = `2-gaps-cut.${mode.container}`;
    await expect(page.locator(".export-panel")).toContainText(`Saved as “${name}”.`);
    expect(await page.evaluate(() => (window as unknown as { __picked: string[] }).__picked)).toEqual([
      `gaps-cut.${mode.container}`,
      `gaps-cut.${mode.container}`,
    ]);
    expect(Object.keys(await files())).toEqual([name]);
    const bytes = await page.evaluate(async (n) => {
      const f = await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile();
      const b = new Uint8Array(await f.arrayBuffer());
      let s = "";
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
      return btoa(s);
    }, name);
    expectOutput(Buffer.from(bytes, "base64"), mode, await keptTime(page));
  });

  test("full mode: Retry after a failed file export goes back to captions to pick a new file", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      // The first picked file is held open with an exclusive lock, so the export can't open it and fails.
      const w = window as unknown as { __picks: number; showSaveFilePicker: unknown };
      w.__picks = 0;
      w.showSaveFilePicker = async (o: { suggestedName: string }) => {
        const n = ++w.__picks;
        const dir = await navigator.storage.getDirectory();
        const handle = await dir.getFileHandle(`${n}-${o.suggestedName}`, { create: true });
        if (n === 1) (w as unknown as { __lock: unknown }).__lock = await (handle as unknown as { createWritable(o: object): Promise<unknown> }).createWritable({ mode: "exclusive" });
        return handle;
      };
    });
    await open(page);
    const mode = await appMode(page);
    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page);

    await page.getByRole("button", { name: "Export with captions →" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "failed", { timeout: 60_000 });
    await expect(page.locator(".editor")).toContainText("The unfinished file was removed.");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    // The old destination is gone: back to captions (lines kept), not another doomed run.
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
    await expect(captionInputs(page)).toHaveCount(3);

    await page.getByRole("button", { name: "Export with captions →" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 60_000 });
    await expect(page.locator(".export-panel")).toContainText(`Saved as “2-gaps-cut.${mode.container}”.`);
    expect(await page.evaluate(() => (window as unknown as { __picks: number }).__picks)).toBe(2);
  });
});

test.describe("phone (Pixel 7, light mode)", () => {
  const { defaultBrowserType: _, ...pixel7 } = devices["Pixel 7"]; // chromium anyway; can't be set per group
  test.use({ ...pixel7, deviceScaleFactor: 1 });

  test("top tabs, 40-min cap message, export streamed into OPFS then the share sheet; the temp file is removed", async ({ page }) => {
    await injectWords(page);
    await page.addInitScript(() => {
      // Phone browsers have no File System Access (→ light mode); capture what the share sheet gets.
      delete (Window.prototype as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      const w = window as unknown as { __shared?: { name: string; type: string; base64: string } };
      Object.assign(navigator, {
        canShare: (d: { files?: File[] }) => !!d.files?.length,
        // Like a real share target, read the file before the share resolves.
        share: async (d: { files: File[] }) => {
          const f = d.files[0];
          const bytes = new Uint8Array(await f.arrayBuffer());
          let s = "";
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          w.__shared = { name: f.name, type: f.type, base64: btoa(s) };
        },
      });
    });
    await open(page);
    const mode = await appMode(page);
    expect(mode.kind).toBe("light");

    await page.locator("#add-input").setInputFiles(LONG);
    await expect(page.locator(".editor")).toContainText("This video is 40 min");
    await expect(page.locator(".editor")).toContainText("at most 15 min");
    // The queue is a row of tabs above the editor.
    const q = (await page.locator(".queue").boundingBox())!;
    const m = (await page.locator(".main").boundingBox())!;
    expect(q.y + q.height).toBeLessThanOrEqual(m.y + 1);
    expect(q.width).toBeGreaterThan(page.viewportSize()!.width - 2);
    await page.getByRole("button", { name: "Remove" }).click(); // the dialog is accepted

    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page);
    for (const b of await page.locator(".caption-review button:visible, .caption-row button:visible").all()) {
      const box = (await b.boundingBox())!;
      expect(Math.min(box.width, box.height), await b.innerText()).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole("button", { name: "Export with captions →" }).click();
    await expect(page.locator(".export-panel")).toContainText("the file is written to this browser's storage");
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "done", { timeout: 90_000 });
    const kept = await keptTime(page);
    // The output went to disk (OPFS), not into an in-memory buffer.
    const written = Object.values(await temps(page));
    expect(written).toHaveLength(1);
    expect(written[0]).toBeGreaterThan(10_000);
    await page.getByRole("button", { name: "Save or share video" }).click();
    await expect(page.locator(".export-panel")).toContainText("The temporary copy on this device was removed.");
    const shared = await page.evaluate(() => (window as unknown as { __shared?: { name: string; type: string; base64: string } }).__shared);
    expect(shared?.name).toBe(`gaps-cut.${mode.container}`);
    expectOutput(Buffer.from(shared!.base64, "base64"), mode, kept);
    expect(await temps(page)).toEqual({});
  });

  test("light mode: a cancelled export leaves no temp file; leftovers are cleared at startup", async ({ page }) => {
    await injectWords(page);
    await noFileSystemAccess(page);
    await open(page);
    // A leftover from an earlier visit (e.g. the tab was closed mid-export).
    await page.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("cutter-exports", { create: true });
      const w = await (await dir.getFileHandle("old.webm", { create: true })).createWritable();
      await w.write(new Uint8Array(1000));
      await w.close();
    });
    expect(Object.keys(await temps(page))).toEqual(["old.webm"]);
    await page.reload();
    await expect(page.locator("#app[data-ready]")).toBeAttached();
    await expect.poll(() => temps(page)).toEqual({});

    await page.locator("#add-input").setInputFiles(GAPS);
    await toCaptions(page);
    await page.getByRole("button", { name: "Export with captions →" }).click();
    await expect(page.locator(".export-panel")).toContainText("the file is written to this browser's storage");
    await page.getByRole("button", { name: "Cancel export" }).click();
    await expect(queueItem(page, "gaps.mp4")).toHaveAttribute("data-step", "review-captions");
    await expect.poll(() => temps(page)).toEqual({});
  });
});
