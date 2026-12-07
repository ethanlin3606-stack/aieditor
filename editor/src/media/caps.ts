import { canEncodeAudio, canEncodeVideo } from "mediabunny";
import type { Caps } from "../core/capabilities";

/** Probes the browser. Browser-only; the decision logic lives in core/capabilities. */
export async function detectCaps(): Promise<Caps> {
  const [avc, vp9, aac, opus] = await Promise.all([
    canEncodeVideo("avc"),
    canEncodeVideo("vp9"),
    canEncodeAudio("aac"),
    canEncodeAudio("opus"),
  ]);
  return {
    webcodecsDecode: typeof VideoDecoder !== "undefined",
    avc,
    vp9,
    aac,
    opus,
    fsAccess: "showSaveFilePicker" in window,
    webgpu: "gpu" in navigator,
  };
}
