export type Caps = {
  webcodecsDecode: boolean;
  videoEncode: "avc" | "vp9" | null;
  audioEncode: "aac" | "opus" | null;
  fsAccess: boolean;
  webgpu: boolean;
};

export type Mode = {
  kind: "full" | "light" | "unsupported";
  container: "mp4" | "webm";
  model: "whisper-base" | "whisper-tiny";
  maxOutputSec: number | null;
  reason?: string;
};

const LIGHT_MAX_OUTPUT_SEC = 900;

/** Picks the processing mode from detected browser capabilities. Pure. */
export function decideMode(caps: Caps): Mode {
  const container = caps.videoEncode === "avc" && caps.audioEncode === "aac" ? "mp4" : "webm";
  const missing: string[] = [];
  if (!caps.webcodecsDecode) missing.push("video decoding (WebCodecs)");
  if (!caps.videoEncode) missing.push("video encoding");
  if (!caps.audioEncode) missing.push("audio encoding");
  if (missing.length) {
    return {
      kind: "unsupported",
      container,
      model: "whisper-tiny",
      maxOutputSec: null,
      reason: `This browser does not support ${missing.join(", ")}. Try a recent Chrome, Edge or Safari.`,
    };
  }
  if (!caps.fsAccess) {
    return { kind: "light", container, model: "whisper-tiny", maxOutputSec: LIGHT_MAX_OUTPUT_SEC };
  }
  return { kind: "full", container, model: "whisper-base", maxOutputSec: null };
}

/** A message when the estimated output exceeds the light-mode cap; otherwise null. */
export function checkLightCap(mode: Mode, estimatedOutputSec: number): string | null {
  if (mode.maxOutputSec === null || estimatedOutputSec <= mode.maxOutputSec) return null;
  const mins = Math.round(estimatedOutputSec / 60);
  const cap = Math.round(mode.maxOutputSec / 60);
  return `The output would be about ${mins} minutes, but this browser can export at most ${cap} minutes. Cut more, or use a browser with file-system access (Chrome or Edge).`;
}
