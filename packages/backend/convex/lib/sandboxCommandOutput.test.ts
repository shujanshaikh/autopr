import { describe, expect, it } from "vite-plus/test";

import {
  sandboxCommandOutput,
} from "./sandboxCommandOutput";

describe("sandbox command output", () => {
  it("does not append stderr when the combined output already contains it", () => {
    expect(sandboxCommandOutput({ output: "fatal: invalid ref", stderr: "fatal: invalid ref" })).toBe(
      "fatal: invalid ref",
    );
  });

  it("preserves distinct stderr even when it is a substring of stdout", () => {
    expect(sandboxCommandOutput({ stdout: "fatal: invalid ref", stderr: "invalid ref" })).toBe(
      "fatal: invalid ref\ninvalid ref",
    );
  });
});
