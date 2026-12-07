import { describe, expect, it } from "vitest";
import { outputName, timeLeft } from "./exportView";

describe("outputName", () => {
  it("replaces the extension with -cut and the container's", () => {
    expect(outputName("storytime.mov", "mp4")).toBe("storytime-cut.mp4");
    expect(outputName("a.b.mp4", "webm")).toBe("a.b-cut.webm");
    expect(outputName("noext", "mp4")).toBe("noext-cut.mp4");
  });
});

describe("timeLeft", () => {
  it("is null until there is enough progress to estimate", () => {
    expect(timeLeft(1, 0)).toBeNull();
    expect(timeLeft(0.5, 0.01)).toBeNull();
  });
  it("extrapolates linearly from elapsed time", () => {
    expect(timeLeft(10, 0.25)).toBeCloseTo(30);
    expect(timeLeft(10, 1)).toBe(0);
  });
});
