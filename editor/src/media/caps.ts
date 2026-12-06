import { canEncodeAudio, canEncodeVideo } from "mediabunny";
import type { Caps } from "../core/capabilities";

/** Probes the browser. Browser-only; the decision logic lives in core/capabilities. */
export async function detectCaps(): Promise<Caps> {
  const videoEncode = (await canEncodeVideo("avc")) ? "avc" : (await canEncodeVideo("vp9")) ? "vp9" : null;
  const audioEncode = (await canEncodeAudio("aac")) ? "aac" : (await canEncodeAudio("opus")) ? "opus" : null;
  return {
    webcodecsDecode: typeof VideoDecoder !== "undefined",
    videoEncode,
    audioEncode,
    fsAccess: "showSaveFilePicker" in window,
    webgpu: "gpu" in navigator,
  };
}
