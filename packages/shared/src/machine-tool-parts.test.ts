import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  parseMachineToolText,
  fileToolInput,
  readMachineToolPart,
} from "./machine-tool-parts";

type Part = UIMessage["parts"][number];

const runPart = (output: unknown, extra: Record<string, unknown> = {}) =>
  ({
    type: "tool-run",
    toolCallId: "call-1",
    state: "output-available",
    input: { command: "pnpm test" },
    output,
    ...extra,
  }) as Part;

describe("parseMachineToolText", () => {
  it("reads the status and body of a run", () => {
    expect(
      parseMachineToolText({
        text: "OK exit=0 1.2s cwd=/home/user/repo\noutput:\nall tests passed\n",
      }),
    ).toEqual({ ok: true, body: "all tests passed" });
  });

  it("drops read_file and truncated-run metadata lines", () => {
    expect(
      parseMachineToolText({
        text: "OK 0.1s\noutput:\nsha=abc lines=2 nextOffset=end\n1: one\n2: two\n",
      }),
    ).toEqual({ ok: true, body: "1: one\n2: two" });
    expect(
      parseMachineToolText({
        text: "FAILED exit=1 3.0s cwd=/repo\noutput:\nname=run_1 cursor=0 use=process_logs\nboom\nCommand exited with status 1.",
      }),
    ).toEqual({
      ok: false,
      body: "boom\nCommand exited with status 1.",
    });
  });
});

describe("fileToolInput", () => {
  it("reads a file call's path and contents, and a change only from a whole edit", () => {
    expect(fileToolInput("run", { command: "ls" })).toBeUndefined();
    expect(fileToolInput("write_file", { path: "a.ts", content: "x" })).toEqual({ path: "a.ts", created: true, contents: ["x"] });
    expect(fileToolInput("edit_file", { path: "a.ts", find: "x", replace: "y" })).toEqual({
      path: "a.ts",
      created: false,
      contents: ["y"],
      change: { path: "a.ts", oldContent: "x", newContent: "y" },
    });
    expect(fileToolInput("edit_file", { path: "a.ts", find: "x" })).toEqual({ path: "a.ts", created: false, contents: [] });
  });

  it("reads a new file from a patch, and only the path while its diff is unfinished", () => {
    const patch = (operation: object) => fileToolInput("apply_patch", { callId: "call-1", operation });
    expect(patch({ type: "create_file", path: "a.txt", diff: "+one" })).toEqual({ path: "a.txt", created: true, contents: ["one\n"] });
    expect(patch({ type: "update_file", path: "a.txt", diff: "@@\n-x\nhal" })).toEqual({ path: "a.txt", created: false, contents: [] });
    expect(fileToolInput("apply_patch", {})).toEqual({ created: false, contents: [] });
  });
});

describe("readMachineToolPart", () => {
  it("treats a preliminary result as running and FAILED as an error", () => {
    expect(readMachineToolPart(runPart({ text: "partial chunk" }, { preliminary: true }))).toMatchObject({
      type: "tool-run",
      state: "input-available",
    });
    expect(readMachineToolPart(runPart({ text: "FAILED exit=2 0.4s\noutput:\nnope" }))).toMatchObject({
      type: "tool-run",
      state: "output-error",
      errorText: "nope",
    });
  });
});

describe("readMachineToolPart for apply_patch", () => {
  const patch = (output: unknown) => ({
    type: "tool-apply_patch",
    toolCallId: "call-1",
    state: "output-available",
    input: { callId: "call-1", operation: { type: "update_file", path: "src/sum.js", diff: "@@\n-return a - b;\n+return a + b;" } },
    output,
  }) as unknown as Part;

  it("shows an applied update with its diff and a patch that did not apply as an error", () => {
    expect(readMachineToolPart(patch({ status: "completed", output: "Updated src/sum.js." }))).toMatchObject({
      type: "tool-apply_patch",
      state: "output-available",
      output: { content: "Updated src/sum.js.", details: { path: "src/sum.js", diff: { fileName: "src/sum.js", oldContent: "return a - b;\n", newContent: "return a + b;\n" } } },
    });
    expect(readMachineToolPart(patch({ status: "failed", output: "These lines were not found" })))
      .toMatchObject({ type: "tool-apply_patch", state: "output-error", errorText: "These lines were not found" });
  });
});
