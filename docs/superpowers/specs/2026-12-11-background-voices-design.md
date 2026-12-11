# Background voices: treat quiet talking behind the main talker as dead space (short design)

_2026-12-11 · owner request after retesting the live site_

## Why
Owner: "add a way to detect background voices and separate it from the main talker. and make it so that if background talkers talk too quite the cutting ai suggests a cut." Owner values speed ("the thing i liked about the app was it was really fast").

## Approaches
- **Loudness relative to the main talker (chosen):** the main talker is closest to the mic and loudest. Learn their typical speaking level from the loudness already computed in analysis; sound well below it is "background". No new download, no extra pass.
- Speaker identification (diarization model): catches loud background voices too, but a large download and much slower analysis. Rejected for speed.

## Design
- **Main-talker level:** from the existing 10 ms loudness windows, take the windows above the silence threshold and use a high percentile (e.g. 90th) of their dB as the main talker's level. Pure function in core/silence.ts, cached per analysis like the noise floor.
- **Background threshold:** a window is "background" when it is above the silence threshold but below `mainLevel − backgroundDb`. New per-job setting `background` (slider "Background voices"), default **12 dB** below the main talker (about a quarter as loud), range 6–30 dB, plus an "Off" position that disables the feature. Saved jobs without the setting behave as default.
- **Cutting:** for proposing cuts, background windows count as quiet, so the existing min-pause rule (default 3 s) and padding apply unchanged; a stretch of background-only talking ≥ min pause becomes a proposed cut. Edited/approved cuts keep their edits on re-proposal as today.
- **Captions:** a word whose own loudness (mean dB over its span) is below the background threshold is a background word: it is left out of caption lines and does not block cuts in the word guard. Words stay stored on the job (so lowering the slider later restores them without re-transcribing).
- **Timeline:** background stretches are drawn in a distinct colour/pattern with a legend line "Background voices"; the cut list row says "background voices" when a cut's span is mostly background.
- **Unchanged:** silence detection itself, the 3-second rule, no network except site + model, text-only rendering, 44 px touch targets, heavy steps one at a time, speed (no extra full pass; loudness summary already exists).

## Testing
- Unit: main-level estimate on synthetic loud/quiet/silent windows; background classification at threshold edges; "Off" disables; proposals cover a ≥3 s quiet-voice stretch and not a loud one; background words excluded from lines and ignored by the word guard; changing the slider restores them.
- E2E: a generated fixture with a loud tone (main), a quieter tone 15 dB down for 4 s (background), and silence → one proposed cut over the quiet stretch, labelled background voices; slider at Off → no cut there.
- Real speech can't be judged here; owner retests with a real recording.
