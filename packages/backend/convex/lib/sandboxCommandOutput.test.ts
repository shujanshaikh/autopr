import { describe, expect, it } from "vite-plus/test";

import {
  sandboxCommandOutput,
  sandboxCommandStdout,
  sandboxCommandText,
} from "./sandboxCommandOutput";

describe("sandbox command output", () => {
  it("does not duplicate stdout and combined output", () => {
    const response = {
      stdout: "main\n",
      output: "main\n",
      stderr: "",
    };

    expect(sandboxCommandStdout(response)).toBe("main\n");
    expect(sandboxCommandOutput(response)).toBe("main\n");
  });

  it("reads a branch from stdout, or from combined output when stdout is empty", () => {
    expect(sandboxCommandText({ stdout: "main\n", output: "main\n", stderr: "" })).toBe("main");
    expect(sandboxCommandText({ stdout: "", output: "main\n" })).toBe("main");
  });

  it("includes distinct diagnostics", () => {
    expect(sandboxCommandOutput({ stdout: "commit output", stderr: "hook warning" })).toBe(
      "commit output\nhook warning",
    );
  });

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
