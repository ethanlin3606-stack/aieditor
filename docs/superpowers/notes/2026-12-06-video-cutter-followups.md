# Dead-space cutter: decisions made during the build, and known small follow-ups

_Collected from the build log on 2026-12-06. None of these block use; they are polish for later._

## Decisions made on the owner's behalf (what each costs if wrong)

- Task 1: Ruling: relative-floor test uses -40 dB noise (brief said -45) — -45 sat exactly on the threshold, so the brief's case was untestable as written — cost: none
- Task 3: Ruling: Caps becomes per-codec booleans {avc,vp9,aac,opus,...} and Mode gains videoCodec/audioCodec; pair chosen as avc+aac (mp4) else vp9+opus (webm) else unsupported — plan's Caps shape couldn't express valid pairs (review Important #1) — cost: Task 5 export must read mode.videoCodec/audioCodec
- Task 5: Ruling: AudioSampleSink/Source instead of AudioBuffer* — AudioBuffer absent in workers — cost: none
- Task 6: Ruling: proceed despite real Whisper never run here (huggingface.co blocked by proxy, verified 403); webgpu dtype {encoder_model: fp32, decoder_model_merged: q4} matches transformers.js whisper-webgpu example — cost if wrong: captions fail on first real run; must be told to user + checked in real browser
- Task 7: Ruling: after reload+re-add, re-read audio as a queued heavy step and re-propose keeping decided cuts — restores live settings per spec — costs one extra audio pass per restored job
- Task 7: Ruling: light-mode cap warns at add time on input length but never blocks analysis; hard gate is Next/export on output length — spec caps output — a phone user may analyse a video they then must cut heavily
- Task 8: Ruling: Montserrat may live in src/ui/fonts/ (Vite-hashed) instead of public/fonts/ — matches Task 7's Archivo and resolves under base "./" on a Pages subpath — costs nothing functional; path differs from plan text
- Final: Ruling: switch to onnx-community/whisper-{base,tiny}_timestamped and add a CI job that runs the real model on a generated spoken clip (espeak-ng) asserting ≥1 word and no cdn.jsdelivr.net request — huggingface.co is blocked here so CI is the only place to prove it — costs CI time + ~80 MB download per run
- Final: Ruling: light-mode export streams into OPFS (fallback to memory only when OPFS is missing) instead of capping resolution — keeps source resolution per spec — costs complexity; if wrong, phones crash on long exports
- Final: Ruling: add "Back to cuts" from captions; on return, keep caption lines that don't cross a new cut, split lines that do, no re-transcribe — spec says changing cuts never needs re-transcribe — costs a few edited lines being split
- Final: Ruling: phone re-add with changed lastModified: if exactly one waiting job matches name+size, ask "Restore saved work?" before reusing it — iOS/Android pickers rewrite lastModified; confirmation keeps a different same-name file from silently inheriting — costs one dialog; wrong match possible only if user confirms
- Final: Ruling: deferred minors kept out of the fix wave except nudge-overlap, everything-cut gating, jsdelivr wasm (reviewer re-graded must-fix) — per final-review procedure

## Known small issues, deferred

- Task 1: no tests for sensitivity effect, -20 dB cap alone, exact minPause boundary, run cut off at end; partial last window counts as full (≤10 ms overshoot); windowSec/windowMs can disagree (plan-mandated signature); devDeps use caret ranges
- Task 2: touching cuts don't merge in list (Review Focus #2 says touch or overlap; kept ranges unaffected); setEdges can leave zero-length cut; toSourceTime negative for outT<0; proposeCuts doesn't merge overlapping silences; untested: absorb loop, repropose vs declined, id-collision suffixes, boundary times
- Task 3: dedupeIds after split may rename a later line; editText can exceed 3 words so activeWordIndex mismatches displayed words; linesForOutput may emit ms slivers after a cut; line id derived from start not recomputed after nudge
- Task 4: cancel of analyzing keeps pendingHeavy so nextHeavy re-picks same job; straggler worker events after cancel throw in advance — scheduler (Task 7) must guard; trailing debounce can starve + flushSaves must be wired to pagehide/visibilitychange in Task 7; finish payload is Partial<Job> (could overwrite key); missing tests: failedStep persistence, transcribing/exporting rollback on load, flushSaves multi-key
- Task 4: stale background save failure can reject a later unrelated flushSaves (first error only)
- Task 5: undecodable audio fails analysis but is silently dropped in export; ffprobe frame-source mapping only hand-checked; cancel during finalize resolves success; mp4/aac branch untestable here (no AAC encoder in this Chromium) — note for Task 9
- Task 5: leading-gap silence consumes fade-in ramp (hard edge if decoded audio starts after range start); handle.remove() Chrome-only
- Task 6: download progress can go backwards (sum over seen files) — UI should show max-so-far; language auto-detected per window (may flip); dtype cast 'as never'; no test for transcribe abort/worker error; messageerror unhandled
- Task 6: whole-window RMS gate may drop very quiet speech (<-50 dBFS over 30 s); fallback retries on any load error
- Task 7: after abort, next heavy job starts before aborted worker request settles (brief overlap)
- Task 7: Move up not persisted and doesn't call schedule()
- Task 7: addFiles awaits probeDuration before dedupe check — overlapping drops of same file can double-create
- Task 7: ui/app.ts 570 lines mixes scheduler/runners/editor builders — split before/while Task 8 adds export
- Task 7: no automated test for straggler guard, remove-during-analysis, cancel, revive, same-name-different-file
- Task 7: touch-action:none on whole timeline blocks vertical scroll on phones
- Task 7: brief's 9.0 s summary only holds with padding 0 (test sets it)
- Task 7: re-read finishing after "Next: captions" re-proposes a submitted job's pending cuts (harmless; bail when pendingHeavy !== null)
- Task 7: failed audio re-read has no Retry button
- Task 7: slider input re-runs detectSilences over full recording each event — not profiled on phones for long videos
- Task 8: full render() on every ASR progress event — throttle / editor-only
- Task 8: cancel clears running immediately; a new export can overlap old worker's abort/removeIfEmpty (same-name re-pick could lose entry)
- Task 8: Skip captions enabled when everything is cut → job fails with NOTHING_TO_EXPORT
- Task 8: caption nudges can overlap neighbours → export captionAt may differ from preview (anti-goal adjacent)
- Task 8: whole export panel is role=status — announces every % and contains buttons
- Task 8: no automated check that captions are/aren't burned in (relies on manual frame check)
- Task 8: e2e/export.spec.ts logs console + output duration unconditionally
- Task 8: app.ts 769 lines — export controller is a clean seam to extract
- Task 8: removing a job mid-export flashes "cancelled" message for a gone job
- Task 9: plain --grep @slow also runs network-dependent real-model test — add npm script e2e:slow
- Task 9: built ASR worker contains jsdelivr onnxruntime-web wasm fallback path — confirm bundled wasm is always used (network constraint)
- Final: light-mode export failing deterministically leaves Retry looping
- Final: cancel during final write can leave a complete file on disk (never reported done)
- Final: reopen-from-saved-handle after one permission click (spec) not implemented
- Final: 1-h timeline on phone → 44 px edge handles overlap (list nudges still work)
- Final: light-mode length warning only on selected job
- Final: if loading saved work fails, re-add silently overwrites saved record
- Final: cancelled export frees queue before worker abort settles (ms overlap; no false done)
- Final: second tab's startup cleanup can delete this tab's finished-but-unshared light-mode export (only delete old temps)
- Final: pagehide deletes OPFS temp even when entering bfcache (check e.persisted)
- Final: memory fallback leaves empty OPFS temp file until next start
- Final: WebGPU→wasm retry downloads different files; progress sits at ~100% meanwhile; comment wrong
- Final: edited line split at a cut can duplicate text
- Final: pending slider value lost if job switched within one frame
- Final: media worker not terminated on crash (OPFS handle may stay open)
- Final: deploy does not wait on real-model job

## 2026-12-08 follow-up (3-second rule + caption decoding fix)

Decisions:
- Cuts are only suggested after 3 s without sound (Min pause default 3.0 s, padding 0.25 s). Once captions exist, a cut survives where the gap between words is at least 2.5 s (3 s minus the padding on each side), which tolerates Whisper's word timings spilling slightly into a pause. If that's wrong, real short pauses can still be cut.
- Captioning reads a 16 kHz audio copy saved during analysis (about 2 MB per minute, in the browser's private storage) instead of decoding the video again. It is kept while any part failed, so Retry never re-decodes.

Deferred:
- The "approved cuts were shortened" notice is not saved across a reload.
- A word with a bogus very long end time slows the guard (still milliseconds).
- Dragging an edge scans every word on each move (fine at an hour of video).
- Two tabs removing the same audio copy at once can leave a file until the 24 h clean-up.
- Videos analysed before this update have no audio copy and still decode; re-adding the file creates one.

## 2026-12-11 background voices

Decisions:
- Background voices are found by loudness relative to the main talker (90th percentile of speaking level); default 12 dB below, slider 6–30 dB or Off. No speaker-ID model, to keep it fast. A background voice as loud as the main talker is not detected.
- A word counts as background only if it is above the silence level, below the background level, and no main-talker word is within 0.75 s of it. Background talk that overlaps the main talker stays in the captions.
- Dropped background words are listed on the captions screen with Keep / Keep all; kept words and lines you edited are never dropped and are protected from cuts.
- Videos added before this feature don't classify words until you move the Background voices slider.

Deferred:
- Editing a caption line can, in a chain of quiet words, turn a listed background word into a main word that isn't re-guarded until the next change (it would have been cut anyway).
- The "detection paused for this video" notice is a 6-second message that doesn't name the video.
- The main-talker level is for the whole file, so long music or laughter can raise it.
- Kept words are matched by start time.
