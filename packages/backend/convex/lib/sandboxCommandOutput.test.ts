import { describe, expect, it } from "vite-plus/test";

import {
  sandboxCommandOutput,
  sandboxCommandStdout,
  sandboxCommandText,
  readyTerminalPort,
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

  it("reads Daytona executeCommand stdout from result or artifacts", () => {
    expect(sandboxCommandText({ result: "main\n", artifacts: { stdout: "main\n" } })).toBe("main");
    expect(sandboxCommandStdout({ artifacts: { stdout: "abc123\n" } })).toBe("abc123\n");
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

describe("terminal preview readiness", () => {
  it("accepts E2B's stdout marker when no exit code is available", () => {
    expect(readyTerminalPort({
      stdout: "AUTOPR_TERMINAL_PORT=39834\n",
    }, 39834)).toBe(39834);
  });

  it("accepts the marker in combined output", () => {
    expect(readyTerminalPort({
      output: "AUTOPR_TERMINAL_PORT=39725\n",
    }, 39725)).toBe(39725);
  });

  it("does not accept a marker for a different port", () => {
    expect(readyTerminalPort({
      stdout: "AUTOPR_TERMINAL_PORT=32697\n",
    }, 39834)).toBeUndefined();
  });

  it("does not treat stderr as a readiness marker", () => {
    expect(readyTerminalPort({
      stderr: "AUTOPR_TERMINAL_PORT=39834\n",
    }, 39834)).toBeUndefined();
  });
});
