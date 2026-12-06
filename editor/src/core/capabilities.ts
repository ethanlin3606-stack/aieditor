export type Caps = {
  webcodecsDecode: boolean;
  avc: boolean;
  vp9: boolean;
  aac: boolean;
  opus: boolean;
  fsAccess: boolean;
  webgpu: boolean;
};

export type Mode = {
  kind: "full" | "light" | "unsupported";
  container: "mp4" | "webm";
  /** For kind "unsupported" these are placeholders (webm/vp9/opus) and must not be used. */
  videoCodec: "avc" | "vp9";
  audioCodec: "aac" | "opus";
  model: "whisper-base" | "whisper-tiny";
  maxOutputSec: number | null;
  reason?: string;
};

const LIGHT_MAX_OUTPUT_SEC = 900;

/** Picks the processing mode from detected browser capabilities. Pure. */
export function decideMode(caps: Caps): Mode {
  const unsupported = (reason: string): Mode => ({
    kind: "unsupported",
    container: "webm",
    videoCodec: "vp9",
    audioCodec: "opus",
    model: "whisper-tiny",
    maxOutputSec: null,
    reason,
  });
  if (!caps.webcodecsDecode) {
    return unsupported("This browser cannot decode video (WebCodecs is missing). Try a recent Chrome, Edge or Safari.");
  }
  let container: Mode["container"];
  let videoCodec: Mode["videoCodec"];
  let audioCodec: Mode["audioCodec"];
  if (caps.avc && caps.aac) {
    container = "mp4";
    videoCodec = "avc";
    audioCodec = "aac";
  } else if (caps.vp9 && caps.opus) {
    container = "webm";
    videoCodec = "vp9";
    audioCodec = "opus";
  } else {
    return unsupported(
      "This browser cannot encode a usable video and audio pair (needs H.264 + AAC, or VP9 + Opus). Try a recent Chrome, Edge or Safari.",
    );
  }
  if (!caps.fsAccess) {
    return { kind: "light", container, videoCodec, audioCodec, model: "whisper-tiny", maxOutputSec: LIGHT_MAX_OUTPUT_SEC };
  }
  return { kind: "full", container, videoCodec, audioCodec, model: "whisper-base", maxOutputSec: null };
}

/** A message when the estimated output exceeds the light-mode cap; otherwise null. */
export function checkLightCap(mode: Mode, estimatedOutputSec: number): string | null {
  if (mode.maxOutputSec === null || estimatedOutputSec <= mode.maxOutputSec) return null;
  const mins = Math.ceil(estimatedOutputSec / 60);
  const cap = Math.round(mode.maxOutputSec / 60);
  return `The output would be about ${mins} minutes, but this browser can export at most ${cap} minutes. Cut more, or use a browser with file-system access (Chrome or Edge).`;
}
