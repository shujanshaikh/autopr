import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  parseSandboxToolText,
  sandboxToolFileChange,
  toLegacyToolPart,
} from "./sandbox-tool-parts";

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

describe("parseSandboxToolText", () => {
  it("reads the status, exit code, cwd, and body of a run", () => {
    expect(
      parseSandboxToolText({
        text: "OK exit=0 1.2s cwd=/home/user/repo\noutput:\nall tests passed\n",
      }),
    ).toEqual({ ok: true, exitCode: 0, cwd: "/home/user/repo", body: "all tests passed" });
  });

  it("drops read_file and truncated-run metadata lines", () => {
    expect(
      parseSandboxToolText({
        text: "OK 0.1s\noutput:\nsha=abc lines=2 nextOffset=end\n1: one\n2: two\n",
      }),
    ).toEqual({ ok: true, body: "1: one\n2: two" });
    expect(
      parseSandboxToolText({
        text: "FAILED exit=1 3.0s cwd=/repo\noutput:\nname=run_1 cursor=0 use=process_logs\nboom\nCommand exited with status 1.",
      }),
    ).toEqual({
      ok: false,
      exitCode: 1,
      cwd: "/repo",
      body: "boom\nCommand exited with status 1.",
    });
  });
});

describe("sandboxToolFileChange", () => {
  it("derives a diff from edit_file inputs only", () => {
    expect(sandboxToolFileChange("write_file", { path: "a.ts", content: "x" })).toBeNull();
    expect(sandboxToolFileChange("edit_file", { path: "a.ts", find: "x", replace: "y" })).toEqual({
      path: "a.ts",
      oldContent: "x",
      newContent: "y",
    });
    expect(sandboxToolFileChange("edit_file", { path: "a.ts", find: "x" })).toBeNull();
  });
});

describe("toLegacyToolPart", () => {
  it("treats a preliminary result as running and FAILED as an error", () => {
    expect(toLegacyToolPart(runPart({ text: "partial chunk" }, { preliminary: true }))).toMatchObject({
      type: "tool-bash",
      state: "input-available",
    });
    expect(toLegacyToolPart(runPart({ text: "FAILED exit=2 0.4s\noutput:\nnope" }))).toMatchObject({
      type: "tool-bash",
      state: "output-error",
      errorText: "nope",
    });
  });
});

describe("toLegacyToolPart for apply_patch", () => {
  const patch = (operation: unknown, extra: Record<string, unknown> = {}) =>
    ({ type: "tool-apply_patch", toolCallId: "call-1", state: "output-available", input: { callId: "call-1", operation }, ...extra }) as unknown as Part;

  it("shows an applied update as an edit with its diff", () => {
    const shown = toLegacyToolPart(patch(
      { type: "update_file", path: "src/sum.js", diff: "@@\n-return a - b;\n+return a + b;" },
      { output: { status: "completed", output: "Updated src/sum.js." } },
    ));
    expect(shown).toMatchObject({
      type: "tool-edit",
      state: "output-available",
      input: { path: "src/sum.js", edits: [{ oldText: "return a - b;", newText: "return a + b;" }] },
      output: { content: "Updated src/sum.js.", details: { path: "src/sum.js", diff: { fileName: "src/sum.js", oldContent: "return a - b;\n", newContent: "return a + b;\n" } } },
    });
  });

  it("shows a new file as a write and a patch that did not apply as an error", () => {
    expect(toLegacyToolPart(patch({ type: "create_file", path: "a.txt", diff: "+one" }, { output: { status: "completed" } })))
      .toMatchObject({ type: "tool-write", input: { path: "a.txt", content: "one\n" } });
    expect(toLegacyToolPart(patch({ type: "update_file", path: "a.txt", diff: "@@\n-x\n+y" }, { output: { status: "failed", output: "These lines were not found" } })))
      .toMatchObject({ type: "tool-edit", state: "output-error", errorText: "These lines were not found" });
  });

  it("shows a patch that is still streaming without failing on its unfinished diff", () => {
    expect(toLegacyToolPart(patch({ type: "update_file", path: "a.txt", diff: "@@\n-x\nhal" }, { state: "input-available" })))
      .toMatchObject({ type: "tool-edit", state: "input-available", input: { path: "a.txt" } });
  });
});
