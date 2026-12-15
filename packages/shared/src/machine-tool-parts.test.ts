import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { fileToolInput, readMachineToolPart } from "./machine-tool-parts";

type Part = UIMessage["parts"][number];

const bashPart = (output: unknown, extra: Record<string, unknown> = {}) =>
  ({
    type: "tool-bash",
    toolCallId: "call-1",
    state: "output-available",
    input: { command: "pnpm test" },
    output,
    ...extra,
  }) as Part;

describe("fileToolInput", () => {
  it("reads a file call's path and contents, and a change only from a whole edit", () => {
    expect(fileToolInput("bash", { command: "ls" })).toBeUndefined();
    expect(fileToolInput("write", { path: "a.ts", content: "x" })).toEqual({ path: "a.ts", created: true, contents: ["x"] });
    expect(fileToolInput("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] })).toEqual({
      path: "a.ts",
      created: false,
      contents: ["y"],
      change: { path: "a.ts", oldContent: "x", newContent: "y" },
    });
    expect(fileToolInput("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y" }, { oldText: "z", newText: "" }] })?.change)
      .toEqual({ path: "a.ts", oldContent: "x\nz\n", newContent: "y\n" });
    expect(fileToolInput("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y" }, { oldText: "z" }] }))
      .toEqual({ path: "a.ts", created: false, contents: ["y"] });
    expect(fileToolInput("edit", { path: "a.ts" })).toEqual({ path: "a.ts", created: false, contents: [] });
  });

  it("reads a new file from a patch, and only the path while its diff is unfinished", () => {
    const patch = (operation: object) => fileToolInput("apply_patch", { callId: "call-1", operation });
    expect(patch({ type: "create_file", path: "a.txt", diff: "+one" })).toEqual({ path: "a.txt", created: true, contents: ["one\n"] });
    expect(patch({ type: "update_file", path: "a.txt", diff: "@@\n-x\nhal" })).toEqual({ path: "a.txt", created: false, contents: [] });
    expect(fileToolInput("apply_patch", {})).toEqual({ created: false, contents: [] });
  });
});

describe("readMachineToolPart", () => {
  it("treats a preliminary result as running and a failed call as an error", () => {
    expect(readMachineToolPart(bashPart({ ok: true, text: "partial chunk" }, { preliminary: true }))).toMatchObject({
      type: "tool-bash",
      state: "input-available",
    });
    expect(readMachineToolPart(bashPart({ ok: true, text: "3 passed" }))).toMatchObject({
      state: "output-available",
      output: { content: "3 passed", details: {} },
    });
    expect(readMachineToolPart(bashPart({ ok: false, text: "nope" }))).toMatchObject({
      type: "tool-bash",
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
