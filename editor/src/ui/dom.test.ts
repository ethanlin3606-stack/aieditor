import { describe, expect, it } from "vitest";
import { fmtDur, fmtTime } from "./dom";

describe("fmtTime", () => {
  it("formats minutes and tenths", () => {
    expect(fmtTime(2.1)).toBe("0:02.1");
    expect(fmtTime(62.34)).toBe("1:02.3");
  });
  it("rounds across the minute without printing :60", () => {
    expect(fmtTime(59.96)).toBe("1:00.0");
  });
  it("supports hundredths for cut edges", () => {
    expect(fmtTime(2, 2)).toBe("0:02.00");
    expect(fmtTime(7.449, 2)).toBe("0:07.45");
  });
});

describe("fmtDur", () => {
  it("uses seconds under a minute", () => {
    expect(fmtDur(9)).toBe("9.0 s");
    expect(fmtDur(59.96)).toBe("1:00");
  });
  it("uses m:ss and h:mm:ss above", () => {
    expect(fmtDur(842)).toBe("14:02");
    expect(fmtDur(587)).toBe("9:47");
    expect(fmtDur(3723)).toBe("1:02:03");
  });
});
