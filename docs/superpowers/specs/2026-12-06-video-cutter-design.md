# Dead-space cutter + captions: design

_2026-12-06 · Part 1 of the AI editor_

## Why
The owner is building a creator business: tools that find trends (Trend Scout, already built) and edit videos. This part removes the dead space (silences and long pauses) from talking videos, then adds captions, so a creator can go from raw recording to a postable video. It must be **free to run** for now and become the foundation of the business website later.

## Goals
- Find every silence or long pause in a talking video and propose a cut for it.
- **Nothing is cut without the user's say:** every proposed cut is shown as a clip that can be played, approved, declined, or have its start and end adjusted.
- Then auto-caption the speech with **free, unlimited** speech-to-text. The user can fix words and choose a caption style.
- Export one finished video: the approved cuts applied and the captions burned in.
- Handle **long videos** (up to about an hour) by processing them in pieces, so the browser never holds a whole video in memory.
- **Queue:** drop in several videos; the heavy work runs on one video at a time while the user reviews whichever is ready.

## Non-goals (this part)
- Visual dead-space cutting for gameplay or footage without speech (Part 2).
- Cutting filler words ("um", "uh"); the transcript makes this easy to add later.
- Multi-track editing, music, effects, aspect-ratio changes or reframing.
- Accounts, payments, servers.

## Anti-goals (a failure even if it works)
- Chopped-off words at cut edges.
- Losing an hour of review work because the tab reloaded.
- Uploading the user's video anywhere.
- An export that differs from what the preview showed.
- Freezing or crashing the tab on a long video.

## Approaches considered
1. **Free static website, all processing in the browser** ← chosen. Hosted on GitHub Pages from the `aieditor` repo. Video work uses the browser's built-in video encoder and decoder (WebCodecs); captions come from a Whisper speech model running in the browser. There are no per-video costs and no limits, and video stays private. It is slower on weak computers.
2. Server app (upload, cut and caption on a server): fastest on any device and the likely paid tier later, but it costs money per hour of video. It is the planned upgrade path; the cut-list and caption logic should be shareable with it.
3. A Claude artifact page (like Trend Scout): rejected, because the sandbox blocks downloading the speech model and saving files.
4. A third-party caption service: rejected, because no free service is unlimited and it would become a bill.

## How it works

### Platform
- Static site in `aieditor/editor/`, built with Vite + TypeScript, deployed to GitHub Pages by a GitHub Actions workflow. The repo is public, so Pages is free. The owner turns Pages on once: Settings → Pages → Source: GitHub Actions.
- **Computers and phones** (owner: "both is fine"). Decide what to offer by testing for the features the browser has (WebCodecs video/audio encode and decode, File System Access, WebGPU), not by browser name:
  - **Full mode** (desktop Chrome/Edge): everything below. Export streams to a file the user picks, so any length works. Whisper `base`, using WebGPU where the browser has it.
  - **Light mode** (phones, Safari, Firefox; any browser that has WebCodecs encode but not File System Access): the same screens, laid out for touch. Export builds the file in memory, then offers it through Save/Share, so phone videos are capped at about **15 minutes of output** and the cap is shown before work starts. Whisper uses `tiny` (smaller and faster) by default. Audio is encoded to AAC where the browser supports it; otherwise, Opus in WebM.
  - **Unsupported** (no WebCodecs encode): a clear message naming a browser that works. Never a broken page.
- Layout: the queue is a side list on wide screens and a top tab bar on phones. Touch targets are at least 44 px, and cut edges are dragged with large handles.
- Input formats: MP4/MOV (H.264/HEVC where the browser can decode them) and WebM. Video is read with **Mediabunny**, which reads lazily from the file, so a long video is never loaded whole.

### Flow per video (each is a "job" in the queue)
`Queued → Analyzing → Review cuts → Transcribing → Review captions → Exporting → Done` (any step can → Failed, with a reason and Retry)

1. **Analyze (in pieces):** decode only the audio, stream it in chunks, and downmix to mono at 16 kHz. Compute loudness per 10 ms window. Silence means quieter than a threshold set relative to that video's own noise floor (so a noisy room still works) and longer than the minimum pause. The output is a list of proposed cuts `{start, end}`, plus a small loudness summary for drawing the sound wave.
2. **Review cuts** (see Screens). Settings that change proposals live: minimum pause (default 0.5 s), padding kept on each side (default 0.1 s), and sensitivity. Each proposal is `pending | approved | declined`, with editable edges. When settings change, the edited clips keep their edits; only untouched pending clips are recomputed. Buttons approve all pending or decline all.
3. **Transcribe (in pieces):** Whisper (transformers.js, model `whisper-base`, multilingual, word timestamps) runs in a Web Worker over 30-second windows of the **original** audio. It uses WebGPU when available and falls back to WASM otherwise. The model downloads once (about 80 MB) and is cached by the browser. Transcription starts automatically when cut review is submitted. It covers the original timeline, so changing cuts later never needs a re-transcribe; captions are remapped through the cut list.
4. **Review captions:** words are grouped into short caption lines (default ≤ 3 words or ≤ 1.2 s, never across a cut). The user can edit text and timing (merge, split, nudge), and pick a style preset: *Bold pop* (big white with a black outline, one line at a time, centered lower third); *Highlight* (the current word in an accent color, TikTok-style); *Clean subtitle* (small, bottom). Position and size can be adjusted. The preview shows the captions over the video.
5. **Export:** one pass in pieces. Decode the kept video frames → draw each frame onto a canvas with its caption → encode H.264. Audio is decoded, the kept ranges are taken with a 10 ms crossfade at each join to avoid clicks, and it is encoded to AAC. Output is MP4 at the source resolution and frame rate. The output streams straight to a file the user picks (File System Access API), so memory stays flat. A progress bar shows time left; the user can cancel.

### Queue
- Drop or pick many files. Heavy steps (Analyze, Transcribe, Export) run **one at a time** across the queue, in order. Review steps are the user's and run in parallel: while video 1 is in review, video 2 is analyzing.
- Per-job status, progress and the next action are shown in a side list. A job can be removed, retried or moved up.

### Saving work
- Each job's decisions (cut list and states, settings, captions, style) autosave to IndexedDB, keyed by file name + size + last-modified time. After a reload, jobs reappear as "Re-add the file to continue". Re-dropping the same file restores all decisions. Where the browser lets the site keep file handles, it reopens the file after one permission click.
- Nothing about the video leaves the computer.

### Screens
```
┌ Queue ─────────────┐┌ Editor: storytime.mp4 ───────────────────────────────┐
│ ● storytime.mp4    ││  [ video preview ........................ ]          │
│   Review cuts      ││  ▁▃▇▅▂░░░░▃▆▇▄▂░░░▅▇▆▃░░░░░░▂▅▇▅   ← sound wave      │
│ ◌ vlog2.mp4        ││  ████[  ]██████[ ]███████[    ]████ ← cuts on timeline│
│   Analyzing 42%    ││  Min pause [0.5s]  Padding [0.1s]  Sensitivity [—●—] │
│ ◌ podcast.mov      ││  14:02 → 9:47  (12 of 31 cuts approved)              │
│   Queued           ││ ┌ Cuts ────────────────────────────────────────────┐ │
│ [+ Add videos]     ││ │ #1 0:12.4–0:13.9 (1.5s) ▶  ✓ Approve  ✗ Decline  │ │
└────────────────────┘│ │ #2 0:41.0–0:44.2 (3.2s) ▶  ✓  ✗   ◂▸ edges      │ │
                      │ └──────────────────────────────────────────────────┘ │
                      │ [Approve all]  [Decline all]   [Next: captions →]     │
                      └───────────────────────────────────────────────────────┘
```
- A cut's ▶ plays 2 s before → the cut → 2 s after, then the same span with the cut skipped, so the user hears whether it sounds natural.
- **Preview whole video** plays with approved cuts skipped (in real time, by seeking past them), with captions drawn over it.
- Keyboard: J/K/L to play, A to approve, D to decline, arrows for the next and previous cut.

## Code shape (shared logic kept separate from the UI, so a server version can reuse it)
- `core/silence.ts`: loudness → proposed cuts (pure, unit-tested).
- `core/cuts.ts`: cut list operations: states, edges, merge on overlap, kept ranges, mapping time between the original and output (pure, unit-tested).
- `core/captions.ts`: words → caption lines, remapping through cuts, edits (pure, unit-tested).
- `media/`: Mediabunny reading, audio chunks, the export pipeline.
- `asr/`: the Whisper worker.
- `queue/`: job state machine and scheduler; persistence.
- `ui/`: screens.

## Testing
- Unit tests (Vitest) for everything in `core/`, plus the capability → mode decision.
- End-to-end (Playwright, desktop Chrome, plus one run with an emulated phone in light mode): use a generated test video (ffmpeg: tone or speech with known silent gaps). Check that the proposals match the gaps; approve some and decline others; export; then confirm the output duration equals the kept time ± 1 frame, and that ffprobe reads it as valid H.264/AAC.
- A long-video check: a 60-minute generated video analyzes without memory growing beyond a fixed limit.

## Left to the builder
The visual styling, the exact thresholds behind "sensitivity", the progress-bar estimates, the font for caption styles (a bundled free font such as Montserrat ExtraBold, so the export looks the same everywhere), and the exact transformers.js and Mediabunny API calls.
