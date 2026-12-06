import { describe, expect, it } from "vitest";
import { checkLightCap, decideMode, type Caps } from "./capabilities";

const base: Caps = { webcodecsDecode: true, videoEncode: "avc", audioEncode: "aac", fsAccess: true, webgpu: true };

describe("decideMode", () => {
  it("full with avc+aac+fsAccess", () => {
    expect(decideMode(base)).toMatchObject({ kind: "full", container: "mp4", model: "whisper-base", maxOutputSec: null });
  });
  it("light without fsAccess", () => {
    expect(decideMode({ ...base, fsAccess: false })).toMatchObject({
      kind: "light",
      container: "mp4",
      model: "whisper-tiny",
      maxOutputSec: 900,
    });
  });
  it("webm container without avc", () => {
    expect(decideMode({ ...base, videoEncode: "vp9" })).toMatchObject({ kind: "full", container: "webm" });
  });
  it("webm container with avc but opus audio", () => {
    expect(decideMode({ ...base, audioEncode: "opus" }).container).toBe("webm");
  });
  it("unsupported without video encode, with reason", () => {
    const m = decideMode({ ...base, videoEncode: null });
    expect(m.kind).toBe("unsupported");
    expect(m.reason).toMatch(/video/i);
  });
  it("unsupported without audio encode", () => {
    const m = decideMode({ ...base, audioEncode: null });
    expect(m.kind).toBe("unsupported");
    expect(m.reason).toMatch(/audio/i);
  });
  it("unsupported without decode", () => {
    const m = decideMode({ ...base, webcodecsDecode: false });
    expect(m.kind).toBe("unsupported");
    expect(m.reason).toMatch(/decod/i);
  });
});

describe("checkLightCap", () => {
  it("reports over-cap output on light mode", () => {
    const msg = checkLightCap(decideMode({ ...base, fsAccess: false }), 40 * 60);
    expect(msg).toContain("40");
    expect(msg).toContain("15");
  });
  it("null when under the cap", () => {
    expect(checkLightCap(decideMode({ ...base, fsAccess: false }), 600)).toBeNull();
  });
  it("null on full mode", () => {
    expect(checkLightCap(decideMode(base), 40 * 60)).toBeNull();
  });
});
