import { describe, expect, it } from "vitest";
import { decideMode } from "../core/capabilities";
import { exportVideo, NOTHING_TO_EXPORT } from "./export";

const mode = decideMode({ webcodecsDecode: true, avc: false, vp9: true, aac: false, opus: true, fsAccess: true, webgpu: false });
const style = { preset: "bold-pop" as const, size: 6, y: 0.8, color: "#fff", accent: "#ff0" };

describe("exportVideo", () => {
  it("fails fast, before touching the target, when every part is cut", async () => {
    let touched = false;
    const handle = {
      createWritable: () => {
        touched = true;
        throw new Error("should not be called");
      },
    } as unknown as FileSystemFileHandle;
    const cuts = [
      { id: "a", start: 0, end: 4, state: "approved" as const, edited: false },
      { id: "b", start: 4, end: 10, state: "approved" as const, edited: false },
    ];
    await expect(
      exportVideo(new Blob(), { cuts, duration: 10, lines: [], style, mode }, { kind: "file", handle }),
    ).rejects.toThrow(NOTHING_TO_EXPORT);
    expect(NOTHING_TO_EXPORT).toBe("Nothing left to export — every part is cut.");
    expect(touched).toBe(false);
  });
});
