import { describe, expect, it } from "vitest";
import { guardNotice } from "./cutReview";

describe("guardNotice", () => {
  it("says how many approved or adjusted cuts the word guard changed", () => {
    expect(guardNotice(1)).toBe("1 cut you approved or adjusted was shortened or removed because speech was found there.");
    expect(guardNotice(2)).toBe("2 cuts you approved or adjusted were shortened or removed because speech was found there.");
  });
});
