import { describe, expect, it } from "vite-plus/test";

import { computeWordDiffRanges } from "./wordDiff";

function highlighted(line: string, ranges: ReadonlyArray<{ start: number; end: number }>) {
  return ranges.map((range) => line.slice(range.start, range.end));
}

describe("computeWordDiffRanges", () => {
  it("narrows a one-word edit to that word on both sides", () => {
    const deletion = "const timeout = 500;";
    const addition = "const timeout = 900;";
    const ranges = computeWordDiffRanges(deletion, addition);

    expect(highlighted(deletion, ranges.deletion)).toEqual(["500"]);
    expect(highlighted(addition, ranges.addition)).toEqual(["900"]);
  });

  it("highlights an insertion only on the side that gained it", () => {
    const deletion = "call(a)";
    const addition = "call(a, b)";
    const ranges = computeWordDiffRanges(deletion, addition);

    expect(ranges.deletion).toEqual([]);
    expect(highlighted(addition, ranges.addition)).toEqual([", b"]);
  });

  it("falls back to a whole-line change when the rewrite shares nothing", () => {
    expect(computeWordDiffRanges("alpha beta", "gamma delta")).toEqual({
      deletion: [],
      addition: [],
    });
  });
});
