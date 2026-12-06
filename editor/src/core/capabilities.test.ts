import { describe, expect, it } from "vitest";
import { checkLightCap, decideMode, type Caps } from "./capabilities";

const base: Caps = { webcodecsDecode: true, avc: true, vp9: true, aac: true, opus: true, fsAccess: true, webgpu: true };

describe("decideMode", () => {
  it("full with avc+aac+fsAccess", () => {
    expect(decideMode(base)).toMatchObject({ kind: "full", container: "mp4", model: "onnx-community/whisper-base_timestamped", maxOutputSec: null });
  });
  it("light without fsAccess", () => {
    expect(decideMode({ ...base, fsAccess: false })).toMatchObject({
      kind: "light",
      container: "mp4",
      model: "onnx-community/whisper-tiny_timestamped",
      maxOutputSec: 900,
    });
  });
  it("prefers mp4 with avc+aac", () => {
    expect(decideMode(base)).toMatchObject({ container: "mp4", videoCodec: "avc", audioCodec: "aac" });
  });
  it("webm vp9/opus without avc", () => {
    expect(decideMode({ ...base, avc: false })).toMatchObject({ kind: "full", container: "webm", videoCodec: "vp9", audioCodec: "opus" });
  });
  it("avc+opus with vp9 -> webm/vp9/opus", () => {
    expect(decideMode({ ...base, aac: false })).toMatchObject({ container: "webm", videoCodec: "vp9", audioCodec: "opus" });
  });
  it("avc+opus without vp9 -> unsupported", () => {
    const m = decideMode({ ...base, aac: false, vp9: false });
    expect(m.kind).toBe("unsupported");
    expect(m.reason).toMatch(/H\.264|VP9/);
  });
  it("vp9+aac without opus or avc -> unsupported", () => {
    expect(decideMode({ ...base, avc: false, opus: false }).kind).toBe("unsupported");
  });
  it("unsupported with no encoders", () => {
    expect(decideMode({ ...base, avc: false, vp9: false, aac: false, opus: false }).kind).toBe("unsupported");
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
  it("rounds minutes up", () => {
    expect(checkLightCap(decideMode({ ...base, fsAccess: false }), 905)).toContain("16 minutes");
  });
  it("null when under the cap", () => {
    expect(checkLightCap(decideMode({ ...base, fsAccess: false }), 600)).toBeNull();
  });
  it("null on full mode", () => {
    expect(checkLightCap(decideMode(base), 40 * 60)).toBeNull();
  });
});
