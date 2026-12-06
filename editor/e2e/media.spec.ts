import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSilences } from "../src/core/silence";

type Harness = typeof import("./harness").harness;
declare global {
  interface Window {
    harness: Harness;
  }
}

const FFPROBE = "ffprobe"; // resolved from PATH
const CODEC_NAMES: Record<string, string> = { avc: "h264", vp9: "vp9", aac: "aac", opus: "opus" };

async function open(page: Page) {
  await page.goto("/e2e/harness.html");
  await page.waitForFunction(() => !!window.harness);
}

function probe(bytes: Buffer, ext: string) {
  const dir = mkdtempSync(join(tmpdir(), "media-e2e-"));
  try {
    const file = join(dir, `out.${ext}`);
    writeFileSync(file, bytes);
    const json = execFileSync(FFPROBE, ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], {
      encoding: "utf8",
    });
    return JSON.parse(json) as {
      format: { duration: string };
      streams: { codec_type: string; codec_name: string; duration?: string }[];
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.beforeEach(async ({ page }) => {
  page.on("console", (m) => console.log(`[browser] ${m.text()}`));
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
});

test("analyze finds the two silences in gaps.mp4", async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.analyze("/e2e/fixtures/gaps.mp4"));
  expect(r.hasAudio).toBe(true);
  expect(r.duration).toBeCloseTo(10, 1);
  expect(r.windowSec).toBeCloseTo(0.01, 6);
  expect(r.db.length).toBeGreaterThanOrEqual(995);
  expect(r.db.length).toBeLessThanOrEqual(1005);
  expect(r.loudness.length).toBeGreaterThan(0);
  expect(r.loudness.length).toBeLessThanOrEqual(2000);
  expect(r.progress).toBeCloseTo(1, 2);
  const silences = detectSilences(Float32Array.from(r.db), r.windowSec, { minPause: 0.5 });
  expect(silences).toHaveLength(2);
  expect(silences[0].start).toBeGreaterThan(2.0 - 0.05);
  expect(silences[0].start).toBeLessThan(2.0 + 0.05);
  expect(silences[0].end).toBeGreaterThan(3.0 - 0.05);
  expect(silences[0].end).toBeLessThan(3.0 + 0.05);
  expect(silences[1].start).toBeGreaterThan(6.0 - 0.05);
  expect(silences[1].start).toBeLessThan(6.0 + 0.05);
  expect(silences[1].end).toBeGreaterThan(7.5 - 0.05);
  expect(silences[1].end).toBeLessThan(7.5 + 0.05);
});

test("analyze reports no audio for noaudio.mp4", async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.analyze("/e2e/fixtures/noaudio.mp4"));
  expect(r.hasAudio).toBe(false);
  expect(r.duration).toBeCloseTo(3, 1);
  expect(r.db).toEqual([]);
  expect(r.loudness).toEqual([]);
});

test("pcm16k returns exactly the requested 16 kHz window", async ({ page }) => {
  await open(page);
  const tone = await page.evaluate(() => window.harness.pcm("/e2e/fixtures/gaps.mp4", 0.5, 1.5));
  expect(tone.length).toBe(16000);
  // lavfi sine is 1/8 amplitude, halved by the fixture -> 0.0625 peak, rms 0.0442
  expect(tone.rms).toBeGreaterThan(0.04);
  expect(tone.rms).toBeLessThan(0.048);
  const quiet = await page.evaluate(() => window.harness.pcm("/e2e/fixtures/gaps.mp4", 2.2, 2.8));
  expect(quiet.length).toBe(9600);
  expect(quiet.rms).toBeLessThan(0.01);
});

test("analyze streams a 40-minute file", async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.analyze("/e2e/fixtures/long40.mp4"));
  expect(r.hasAudio).toBe(true);
  expect(r.duration).toBeCloseTo(2400, 0);
  expect(Math.abs(r.db.length - 240000)).toBeLessThanOrEqual(10);
  expect(r.loudness.length).toBeLessThanOrEqual(2000);
});

test("export with both cuts approved is 7.5 s in the mode's codecs", async ({ page }) => {
  await open(page);
  const { caps, mode } = await page.evaluate(() => window.harness.caps());
  console.log("caps", JSON.stringify(caps), "mode", JSON.stringify(mode));
  expect(mode.kind, `unsupported in this browser: ${JSON.stringify(caps)}`).not.toBe("unsupported");
  const r = await page.evaluate(() => window.harness.exportBuffer("/e2e/fixtures/gaps.mp4"));
  expect(r.progress).toBeCloseTo(1, 2);
  const info = probe(Buffer.from(r.base64, "base64"), mode.container);
  const video = info.streams.find((s) => s.codec_type === "video");
  const audio = info.streams.find((s) => s.codec_type === "audio");
  expect(video?.codec_name).toBe(CODEC_NAMES[mode.videoCodec]);
  expect(audio?.codec_name).toBe(CODEC_NAMES[mode.audioCodec]);
  const frame = 1 / 30;
  expect(Math.abs(Number(info.format.duration) - 7.5)).toBeLessThanOrEqual(frame);
});

test("export of a video without audio has a video stream only, with the kept duration", async ({ page }) => {
  await open(page);
  const { mode } = await page.evaluate(() => window.harness.caps());
  const r = await page.evaluate(() =>
    window.harness.exportBuffer("/e2e/fixtures/noaudio.mp4", false, [
      { id: "a", start: 1.0, end: 1.5, state: "approved", edited: false },
    ]),
  );
  expect(r.error).toBeUndefined();
  const info = probe(Buffer.from(r.base64, "base64"), mode.container);
  expect(info.streams.filter((s) => s.codec_type === "video").map((s) => s.codec_name)).toEqual([CODEC_NAMES[mode.videoCodec]]);
  expect(info.streams.filter((s) => s.codec_type === "audio")).toEqual([]);
  expect(Math.abs(Number(info.format.duration) - 2.5)).toBeLessThanOrEqual(1 / 30);
});

test("a cancelled export rejects with AbortError (buffer target)", async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.exportBuffer("/e2e/fixtures/gaps.mp4", true));
  expect(r.error).toBe("AbortError");
});

test("export to a file handle, and a cancelled one leaves no file", async ({ page }) => {
  await open(page);
  const ok = await page.evaluate(() => window.harness.exportFile("/e2e/fixtures/gaps.mp4", "ok.out", false));
  expect(ok.error).toBeUndefined();
  expect(ok.size).toBeGreaterThan(10_000);
  const cancelled = await page.evaluate(() => window.harness.exportFile("/e2e/fixtures/gaps.mp4", "cancel.out", true));
  expect(cancelled.error).toBe("AbortError");
  expect(cancelled.exists).toBe(false);
});

test("transcribe resolves the __FAKE_ASR__ words without a model", async ({ page }) => {
  await open(page);
  const fake = [
    { text: "hello", start: 0.5, end: 0.9 },
    { text: "world", start: 1, end: 1.4 },
  ];
  const r = await page.evaluate((f) => window.harness.transcribe("/e2e/fixtures/gaps.mp4", f), fake);
  expect(r.words).toEqual(fake);
  expect(r.phases).toEqual(["download:1.00", "transcribe:1.00"]);
});

// Real model: downloads Whisper from huggingface.co and transcribes a generated spoken clip (espeak-ng).
// Excluded by default; run with `npm run e2e:realmodel` (CI's real-model job does).
for (const light of [false, true]) {
  test(`@realmodel real Whisper (${light ? "light: tiny on wasm" : "full: base, WebGPU if available"}) gives word timestamps; no jsdelivr`, async ({ page, context }) => {
    test.setTimeout(900_000);
    const requests: string[] = [];
    const problems: string[] = [];
    const infos: string[] = [];
    // Context-level, so requests made by the page's workers (the ASR worker) are recorded too.
    context.on("request", (r) => requests.push(r.url()));
    context.on("requestfailed", (r) => problems.push(`failed ${r.url()} (${r.failure()?.errorText})`));
    context.on("response", (r) => {
      if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.url()}`);
    });
    page.on("console", (m) => {
      if (m.text().startsWith("[asr]")) infos.push(m.text());
    });
    await open(page);
    const r = await page.evaluate((l) => window.harness.transcribe("/e2e/fixtures/speech.mp4", undefined, l), light);
    const hosts = [...new Set(requests.map((u) => new URL(u).host))];
    const diag =
      `model=${r.model} webgpu=${r.webgpu} error=${r.error} words=${JSON.stringify(r.words).slice(0, 400)} ` +
      `phases=${r.phases.slice(-3).join(",")} hosts=${hosts.join(",")} problems=${problems.slice(0, 6).join(" | ")} asr=${infos.join(" | ")}`;
    // Shown as a GitHub annotation in CI (stdout workflow command), so the result is visible without logs.
    console.log(`::notice title=realmodel ${light ? "light" : "full"}::${diag.replace(/[\r\n]+/g, " ")}`);
    expect(r.error, diag).toBeNull();
    expect(r.words.length, diag).toBeGreaterThan(0);
    expect(
      r.words.some((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.start < w.end),
      `no word with finite start < end: ${diag}`,
    ).toBe(true);
    expect(hosts.filter((h) => h === "cdn.jsdelivr.net"), diag).toEqual([]);
    // The onnxruntime wasm came from the site itself (and worker requests were observed at all).
    expect(
      requests.some((u) => new URL(u).host === new URL(page.url()).host && u.includes("ort-wasm-simd-threaded")),
      `bundled onnxruntime wasm not requested: ${diag}`,
    ).toBe(true);
  });
}
