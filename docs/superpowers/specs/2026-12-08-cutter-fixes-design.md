# Cutter fixes: 3-second rule + captions decoding error (short design)

_2026-12-08 · follow-up from the owner's first real use_

## Why
The owner tried the live site (Opera GX). Two problems:
1. It cut pauses inside sentences. Owner: "some sort of 3 second rule — if the ai doesn't detect a word in 3 seconds it will suggest a cut." Keep it fast ("the thing i liked about the app was it was really fast").
2. Captioning failed partway with "This step failed: Decoding error."

## Approaches
- Speech-detection model (Silero VAD) for cutting: most accurate, but adds a download and slows analysis. Rejected: owner values speed, and a 3 s rule fixes the reported case.
- **Chosen:** 3 s default minimum pause + slightly larger padding, plus a word guard once captions exist.
- Decoding error: catching and retrying per window alone would still re-decode the file from mid-points. **Chosen:** keep the 16 kHz mono audio produced during analysis in OPFS and transcribe from it; per-window failure is skipped and reported instead of failing the job.

## Design
- Defaults: min pause **3.0 s** (was 0.5), padding **0.25 s** (was 0.1). Slider ranges must reach at least 10 s pause / 1 s padding. Saved jobs keep their saved settings.
- Word guard: once a job has words, no proposed or edited cut may overlap a word: a cut is shrunk to the gap between words (keeping padding where it fits), and dropped if what is left is shorter than the min pause (pure function in core/cuts.ts, applied when entering caption review and whenever cuts change while words exist; a user's manual drag cannot cover a word).
- Audio cache: analysis writes the 16 kHz mono Float32→Int16 PCM it already computes to an OPFS temp file per job (name derived from the job key). The ASR worker reads 30 s windows from that file. If the cache is missing (no OPFS, cleared, reload), fall back to today's decode path. The cache is deleted when the job is removed or done, and stale caches are cleared at startup (reuse media/tempFiles.ts).
- Per-window failure: if a window can't be read or transcribed, skip it, record the skipped time ranges on the job, and show "No captions for 1:30–2:00 (couldn't read the audio there)." The job continues.
- Unchanged: everything else, including the no-network-except-site-and-model rule and text-only rendering.

## Testing
- Unit: new defaults; word guard (cut overlapping a word shrinks; fully covered → dropped; manual edge drag clamps at a word).
- Unit/e2e: transcription reads from the cache (no second decode: spy/counter); a forced window failure yields a skipped range + message and the job reaches review-captions.
- Existing e2e numbers that assumed 0.5 s / 0.1 s defaults set their settings explicitly.
- Cannot test Opera GX here; owner retests on the same video.
