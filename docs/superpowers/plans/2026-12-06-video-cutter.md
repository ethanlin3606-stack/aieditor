# Dead-space Cutter + Captions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A free, in-browser website (in `aieditor/editor/`, on GitHub Pages) that finds silences in talking videos, lets the user approve, decline or adjust each cut, captions the speech with in-browser Whisper, and exports one MP4 with the cuts applied and the captions burned in. It handles long videos in pieces and several videos in a queue, in full mode (desktop) and light mode (phones).

**Architecture:** Pure logic in `src/core/` (silence, cuts, captions, capabilities, queue state machine) is unit-tested and free of DOM and media code, so a future server can reuse it. `src/media/` streams audio and video through Mediabunny, `src/asr/` runs Whisper in a Worker, and `src/store/` persists decisions in IndexedDB. `src/ui/` is plain TypeScript and DOM (no framework).

**Tech Stack:** Vite 8, TypeScript (strict), Vitest 5 (+ fake-indexeddb), Mediabunny 1.66.x, @huggingface/transformers 4.3.x, Playwright (pre-installed Chromium) for end-to-end tests, GitHub Actions for tests and Pages deploy.

**Spec:** `docs/superpowers/specs/2026-12-06-video-cutter-design.md`

## Global Constraints
- The user's video is never uploaded anywhere. Network is used only to load the site and the Whisper model.
- Defaults: min pause **0.5 s**, padding **0.1 s**, loudness window **10 ms**, analysis at **16 kHz mono**, audio crossfade at each join **10 ms**, Whisper windows of **30 s**.
- Models: full mode `onnx-community/whisper-base` (WebGPU if available, else WASM); light mode `onnx-community/whisper-tiny`. Both use word timestamps.
- Caption lines: **≤ 3 words or ≤ 1.2 s**, never across a cut.
- Light-mode output cap: **15 min**, shown before work starts.
- Output: MP4 with H.264 + AAC where the browser can encode them; otherwise WebM with VP9 + Opus. Source resolution and frame rate.
- Heavy steps (analyze, transcribe, export) run one at a time across the queue; review steps are not limited.
- Decisions autosave to IndexedDB, keyed by `name|size|lastModified`.
- Values from files or the transcript are set as text, never as HTML.
- Touch targets ≥ 44 px. Unsupported browsers get a message, never a broken page.
- Caption font: Montserrat ExtraBold, bundled in `public/fonts/` (OFL).

## Review Focus
1. **A video with no audio track, or one that is all silence or all speech:** 0 proposals or "no audio" is shown clearly, and the user can still caption and export. (Task 2 tests, Task 5)
2. **Cuts that touch or overlap after edges are dragged, a cut at 0 s or at the very end, or padding larger than half the pause:** these merge or are clamped; nothing negative; kept ranges never overlap. (Task 2 tests)
3. **Tab reload in the middle of a review, then the same file re-added:** all decisions come back; a *different* file with the same name does not inherit them. (Task 4 tests)
4. **A phone given a 40-minute video:** the light-mode cap is shown before work starts, not after a long wait. (Task 3 test, Task 8)
5. **The user cancels an export, or removes a job while its heavy step runs:** the scheduler moves on to the next job, and no half-written file is reported as done. (Task 4 tests)

---

### Task 1: Project scaffold + silence detection (`core/silence.ts`)

**Files:** Create `editor/package.json`, `editor/tsconfig.json`, `editor/vite.config.ts` (`base: "./"`), `editor/index.html` (placeholder), `editor/src/core/silence.ts`, `editor/src/core/silence.test.ts`

**Produces:**
- `type Range = { start: number; end: number }` (seconds) in `src/core/types.ts`
- `rmsWindows(samples: Float32Array, sampleRate: number, windowMs=10) -> Float32Array` (dBFS per window, floored at -100)
- `noiseFloorDb(db: Float32Array) -> number` (the 10th-percentile value)
- `detectSilences(db: Float32Array, windowSec: number, opts: {minPause: number, sensitivity: number /*0..1, default 0.5*/}) -> Range[]`. Threshold = `floor + 6 + sensitivity*18` dB, capped at -20 dBFS. Returns runs quieter than the threshold that are ≥ minPause.

- [ ] **Step 1:** `npm create`-free scaffold. Dev dependencies: vite, typescript, vitest, fake-indexeddb, @playwright/test. Dependencies: mediabunny, @huggingface/transformers. Scripts: `dev`, `build` (`tsc --noEmit && vite build`), `test` (`vitest run`), `e2e`.
- [ ] **Step 2: Failing tests:** a synthetic signal (1 s tone at -10 dB, 0.8 s at -60 dB, 1 s tone, 0.3 s at -60 dB, 1 s tone) at 16 kHz → `detectSilences(..., {minPause:0.5, sensitivity:0.5})` gives exactly one range within ±0.02 s of [1.0, 1.8]. All-silence gives one range covering everything. All-tone gives `[]`. Background noise at -45 dB with gaps at -60 dB still finds the gap (relative floor). An empty input gives `[]`.
- [ ] **Step 3:** `npm test` → FAIL. **Step 4:** implement. **Step 5:** `npm test` → PASS.
- [ ] **Step 6:** Commit `feat(editor): scaffold + silence detection`.

### Task 2: Cut list (`core/cuts.ts`)

**Consumes:** `Range`. **Produces:**
- `type CutState = "pending"|"approved"|"declined"`; `type Cut = {id: string; start: number; end: number; state: CutState; edited: boolean}`
- `proposeCuts(silences: Range[], duration: number, padding: number) -> Cut[]`: shrinks each silence by `padding` at both ends, but not at 0 or at `duration` (so a leading or trailing silence is cut fully); drops cuts shorter than 0.05 s.
- `reproposeCuts(prev: Cut[], silences: Range[], duration: number, padding: number) -> Cut[]`: keeps every cut that is `edited` or non-pending; adds new pending proposals that don't overlap any kept cut.
- `setState(cuts, id, state)`, `setEdges(cuts, id, start, end, duration) -> Cut[]`: clamps to [0, duration] and sets `edited: true`. If the cut now overlaps a neighbour, they merge (the merged state is the neighbour's if either is approved, else the cut's own).
- `keptRanges(cuts, duration) -> Range[]` (removes only `approved` cuts); `outputDuration(cuts, duration) -> number`
- `toOutputTime(cuts, duration, t) -> number | null` (null if t lies inside an approved cut); `toSourceTime(cuts, duration, outT) -> number`

- [ ] **Step 1: Failing tests:** padding shrink; padding ≥ half the pause → the cut is dropped; a leading silence at 0 is cut from 0; `reproposeCuts` keeps edited and approved cuts and replaces untouched pending ones; dragging edges to overlap merges them; edges are clamped; `keptRanges` with approved [1,2] and [3,4] over 5 s gives [0,1],[2,3],[4,5]; declined cuts don't remove time; `toOutputTime(…, 2.5) === 1.5` and `toSourceTime(…, 1.5) === 2.5`; `toOutputTime` inside a cut → null.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(editor): cut list`.

### Task 3: Captions + capabilities (`core/captions.ts`, `core/capabilities.ts`)

**Produces:**
- `type Word = {text: string; start: number; end: number}`; `type CaptionLine = {id: string; words: Word[]; text: string; start: number; end: number}` (source time)
- `groupWords(words: Word[], cuts: Cut[], opts={maxWords:3, maxDur:1.2}) -> CaptionLine[]`: a new line starts at maxWords, at maxDur, at a gap > 0.6 s, or when an approved cut lies between two words.
- `editText(lines, id, text)`, `splitLine(lines, id, atWordIndex)`, `mergeWithNext(lines, id)`, `nudge(lines, id, dStart, dEnd)`
- `linesForOutput(lines, cuts, duration) -> {line: CaptionLine; start: number; end: number}[]`: output times through `toOutputTime`; lines fully inside a cut are dropped, and lines straddling a cut are clipped.
- `activeWordIndex(line, srcT) -> number` (for the Highlight style)
- `type Caps = {webcodecsDecode: boolean; videoEncode: "avc"|"vp9"|null; audioEncode: "aac"|"opus"|null; fsAccess: boolean; webgpu: boolean}`; `type Mode = {kind: "full"|"light"|"unsupported"; container: "mp4"|"webm"; model: "whisper-base"|"whisper-tiny"; maxOutputSec: number|null; reason?: string}`
- `decideMode(caps: Caps) -> Mode` (pure); `detectCaps() -> Promise<Caps>` (uses Mediabunny's `canEncodeVideo` and `canEncodeAudio`, `"showSaveFilePicker" in window`, `navigator.gpu`)
- `checkLightCap(mode, estimatedOutputSec) -> string | null` (a message when over the cap)

- [ ] **Step 1: Failing tests:** grouping with 7 words → 3+3+1; a gap splits a line; an approved cut between words splits it; `linesForOutput` drops and clips correctly; the edit functions; `decideMode` returns full (avc+aac+fsAccess) / light (no fsAccess) / webm (no avc) / unsupported (no encode) with a reason; `checkLightCap` reports 40 min of output on light mode and returns null on full.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(editor): captions + capability modes`.

### Task 4: Queue state machine + persistence (`core/queue.ts`, `store/db.ts`)

**Produces:**
- `type Step = "queued"|"analyzing"|"review-cuts"|"transcribing"|"review-captions"|"exporting"|"done"|"failed"`
- `type Job = {key: string; name: string; size: number; step: Step; progress: number; error?: string; duration?: number; settings: {minPause: number; padding: number; sensitivity: number}; cuts: Cut[]; loudness?: number[] /*≤2000 buckets*/; words?: Word[]; lines?: CaptionLine[]; style: CaptionStyle; needsFile: boolean}`
- `CaptionStyle = {preset: "bold-pop"|"highlight"|"clean"; size: number /*% of height*/; y: number /*0..1*/; color: string; accent: string}`
- `jobKey(file: {name, size, lastModified}) -> string`
- `nextHeavy(jobs: Job[]) -> {job: Job; step: "analyzing"|"transcribing"|"exporting"} | null`: picks the first job in queue order whose next step is heavy, and only when no job is currently in a heavy step. A job is ready for `transcribing` after the user submits cut review, and for `exporting` after the user submits caption review (or after cut review when captions are skipped).
- `advance(job, event) -> Job`: events are `start|progress(p)|finish(payload)|fail(msg)|cancel|submitCuts|submitCaptions|skipCaptions|retry`. Invalid transitions throw.
- `store/db.ts`: `saveJob(job)`, `loadJobs() -> Promise<Job[]>` (loaded jobs get `needsFile: true`), `deleteJob(key)`; debounced 500 ms per job.

- [ ] **Step 1: Failing tests (fake-indexeddb):** only one heavy step at a time; a review job doesn't block the next job's analysis; cancel during exporting → back to review-captions with no error; removing the heavy job lets `nextHeavy` pick the next; fail → retry resumes the same step; the same name with a different size gives a different key; save → load round-trips cuts, lines and style, with `needsFile: true`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(editor): queue + persistence`.

### Task 5: Media analysis + export (`media/analyze.ts`, `media/export.ts`, `media/worker.ts`)

**Consumes:** silence, cuts, captions, `Mode`. **Produces:**
- `analyze(file: File, onProgress) -> Promise<{duration: number; hasAudio: boolean; db: Float32Array; windowSec: number; loudness: number[]}>`: `Input` + `BlobSource`; `AudioBufferSink.buffers()` streamed; each buffer is downmixed and resampled to 16 kHz (linear) and windowed immediately, so memory stays O(windows). No audio → `hasAudio: false` and empty arrays.
- `pcm16k(file, start, end) -> Promise<Float32Array>` (for ASR windows)
- `exportVideo(file, {cuts, duration, lines, style, mode}, target: {kind: "file", handle: FileSystemFileHandle} | {kind: "buffer"}, onProgress, signal) -> Promise<Blob | void>`. For each kept range, `CanvasSink.canvases(start, end)` → draw the frame onto an output canvas + `drawCaption()` → `CanvasSource.add(outT, dur)`. Audio: `AudioBufferSink.buffers(start, end)` with a 10 ms linear fade at each join → `AudioBufferSource.add`. `Output` with `Mp4OutputFormat` or `WebMOutputFormat` per `mode.container`; `StreamTarget(handle.createWritable())` or `BufferTarget`. Honors `signal`: on abort, cancel the output, and close and remove the partial file.
- `ui/drawCaption.ts`: `drawCaption(ctx, w, h, lineAtT, style, srcT)`, shared by the preview and the export so they look identical.
- Runs in a module Worker (`media/worker.ts`) with a message API: `{type: "analyze"|"pcm"|"export"|"cancel"}`.

- [ ] **Step 1:** `editor/scripts/make-fixtures.sh` uses ffmpeg to generate `e2e/fixtures/gaps.mp4` (10 s, 1280×720 test pattern, a tone with silences at 2.0–3.0 and 6.0–7.5) and `noaudio.mp4`.
- [ ] **Step 2: Failing e2e** `e2e/media.spec.ts`, run through a test page `e2e/harness.html` that calls the worker. `analyze(gaps.mp4)` → `detectSilences` finds 2 ranges within ±0.05 s. noaudio → `hasAudio: false`. Export with both cuts approved and no captions → duration 7.5 s ± 1 frame (checked with ffprobe on the saved buffer); a cancelled export rejects with an `AbortError`.
- [ ] **Step 3–4:** implement → PASS (`npx playwright test e2e/media.spec.ts --trace off`).
- [ ] **Step 5:** Commit `feat(editor): streamed analysis + export`.

### Task 6: Whisper worker (`asr/worker.ts`, `asr/client.ts`)

**Produces:** `transcribe(file, mode, onProgress, signal) -> Promise<Word[]>`. Loads the `automatic-speech-recognition` pipeline (`mode.model`, `device: webgpu` when `caps.webgpu`, else `wasm`; dtype `q8` for wasm) in a Worker. Feeds `pcm16k` in 30 s windows with 1 s overlap, uses `return_timestamps: "word"`, offsets the timestamps, and de-duplicates words in the overlaps by start time. It reports model-download progress separately from transcription progress. A test hook: if `window.__FAKE_ASR__` is set, it resolves those words instead (used by the e2e tests, so CI never downloads models).

- [ ] **Step 1: Failing unit test** for the pure `mergeWindows(windows: {offset: number; words: Word[]}[], overlap=1) -> Word[]` (overlap de-duplication, offsets).
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(editor): in-browser Whisper`.

### Task 7: UI: queue, cut review, preview (`ui/app.ts`, `ui/queue.ts`, `ui/cutReview.ts`, `ui/player.ts`)

- [ ] **Step 1:** Screens per the spec sketch: a queue side list (top tabs under 700 px); add videos (input + drop, many files); a re-add prompt for `needsFile` jobs; a loudness wave + timeline with cut blocks (draggable edge handles, ≥ 44 px hit area); settings sliders that call `reproposeCuts` live; a cut list with ▶ (plays 2 s before → through → 2 s after, then the same span with the cut skipped), Approve and Decline, nudge buttons (±0.05 s) per edge; Approve all, Decline all; "14:02 → 9:47" summary; keyboard J/K/L, A, D, ←/→; **Preview whole video**, which skips approved cuts by seeking and draws captions on an overlay canvas with `drawCaption`. Unsupported mode → a message only. The light cap is checked on add, using `checkLightCap`.
- [ ] **Step 2:** Scheduler loop in `ui/app.ts`: on any job change, `nextHeavy` → run it in the worker → `advance` → `saveJob`.
- [ ] **Step 3: E2E** `e2e/review.spec.ts`: add gaps.mp4 → 2 cut rows appear; approve #1, decline #2; reload → re-add the file → states restored; summary shows 9.0 s. Two files added → the second analyzes while the first is in review.
- [ ] **Step 4:** Commit `feat(editor): queue + cut review UI`.

### Task 8: UI: captions + export (`ui/captionReview.ts`, `ui/exportView.ts`)

- [ ] **Step 1:** Caption screen: model download progress, then a line list (editable text, split, merge, ±nudge); a style picker for the 3 presets plus size, position and colors; live preview with `drawCaption`; "Skip captions". Export screen: full mode → `showSaveFilePicker` then a stream; light mode → buffer, then `navigator.share({files})` if available, else a download link; progress, time left, Cancel; done → "Open next video in queue".
- [ ] **Step 2: E2E** `e2e/export.spec.ts` with `__FAKE_ASR__` words: approve both cuts → captions show 3-word lines → edit one word → export (buffer target, forced in the test) → ffprobe: duration 7.5 s ± 1 frame, video + audio streams present, codecs per mode. Phone emulation (`devices["Pixel 7"]`) run: light mode, top tabs, a 40-min fixture header shows the cap message.
- [ ] **Step 3:** Commit `feat(editor): captions + export UI`.

### Task 9: Long-video check, CI, Pages deploy

- [ ] **Step 1:** `e2e/long.spec.ts` (tag `@slow`, not in the default run): a 60-min generated video (low resolution, so the fixture is small) → analyze; `performance.memory.usedJSHeapSize` stays < 300 MB throughout.
- [ ] **Step 2:** `.github/workflows/editor.yml`: on PR and push to main, run `npm ci`, `npm test`, `npm run build` and the e2e tests (excluding `@slow`) in `editor/`. On push to main, also upload `editor/dist` and deploy with `actions/deploy-pages`.
- [ ] **Step 3:** `editor/README.md`: what it is, how to run it, and how to turn on Pages (Settings → Pages → Source: GitHub Actions).
- [ ] **Step 4:** Commit `ci(editor): tests + Pages deploy`; push; confirm CI is green on the PR.
