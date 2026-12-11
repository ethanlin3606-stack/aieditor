import { describe, expect, it } from "vitest";
import { asrLabel, backgroundHeading, skippedText, splitIndex, trackAsr } from "./captionReview";

describe("trackAsr", () => {
  it("keeps the max so far within a phase (per-file download progress can go backwards)", () => {
    let s = trackAsr(null, { phase: "download", value: 0.4 });
    s = trackAsr(s, { phase: "download", value: 0.1 });
    expect(s).toEqual({ phase: "download", value: 0.4 });
    s = trackAsr(s, { phase: "download", value: 0.7 });
    expect(s.value).toBe(0.7);
  });
  it("moves forward to transcribe, restarting the value, and never back to download", () => {
    let s = trackAsr({ phase: "download", value: 0.9 }, { phase: "transcribe", value: 0 });
    expect(s).toEqual({ phase: "transcribe", value: 0 });
    s = trackAsr(s, { phase: "download", value: 1 });
    expect(s).toEqual({ phase: "transcribe", value: 0 });
  });
});

describe("asrLabel", () => {
  it("names the phase with a whole percentage", () => {
    expect(asrLabel(null)).toBe("Preparing speech model…");
    expect(asrLabel({ phase: "download", value: 0.456 })).toBe("Downloading speech model 46%");
    expect(asrLabel({ phase: "transcribe", value: 0.5 })).toBe("Transcribing 50%");
  });
});

describe("splitIndex", () => {
  it("splits before the word the caret is in or before, when the text still matches the words", () => {
    expect(splitIndex("one two three", 4, 3)).toBe(1); // caret at the start of "two"
    expect(splitIndex("one two three", 9, 3)).toBe(2); // caret inside "three"
  });
  it("keeps at least one word on each side", () => {
    expect(splitIndex("one two three", 0, 3)).toBe(1);
    expect(splitIndex("one two three", 13, 3)).toBe(2);
  });
  it("falls back to the middle when there is no caret or the word count changed", () => {
    expect(splitIndex("one two three four", null, 4)).toBe(2);
    expect(splitIndex("one-two three", 9, 3)).toBe(2);
  });
});

describe("skippedText", () => {
  it("names the range in minutes:seconds (start rounded down, end up)", () => {
    expect(skippedText({ start: 90, end: 120 })).toBe("No captions for 1:30–2:00 (that part couldn't be transcribed).");
    expect(skippedText({ start: 29.5, end: 58.5 })).toBe("No captions for 0:29–0:59 (that part couldn't be transcribed).");
    expect(skippedText({ start: 3600, end: 3605.2 })).toBe("No captions for 60:00–60:06 (that part couldn't be transcribed).");
  });
});

describe("backgroundHeading", () => {
  it("says how many words were left out as background voices, with no slider advice", () => {
    expect(backgroundHeading(1)).toBe("1 word was left out as a background voice. Keep it if it is the main talker's speech.");
    expect(backgroundHeading(3)).toBe("3 words were left out as background voices. Keep any that are the main talker's speech.");
    expect(backgroundHeading(3)).not.toMatch(/slider/i);
  });
});
