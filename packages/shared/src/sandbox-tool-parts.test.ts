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
        text: "OK exit=0 1.2s cwd=/home/daytona/repo\noutput:\nall tests passed\n",
      }),
    ).toEqual({ ok: true, exitCode: 0, cwd: "/home/daytona/repo", body: "all tests passed" });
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

  it("ignores outputs that are not sandbox SDK text", () => {
    expect(parseSandboxToolText({ content: "x", details: {} })).toBeNull();
    expect(parseSandboxToolText({ text: "hello" })).toBeNull();
  });

  it("reads the bare model text the task persists", () => {
    expect(parseSandboxToolText("OK 0.1s\noutput:\nFile written.")).toEqual({ ok: true, body: "File written." });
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
  it("leaves legacy and unknown tool parts alone", () => {
    const bash = runPart({ content: "", details: {} }, { type: "tool-bash" });
    const text = { type: "text", text: "hi" } as Part;
    expect(toLegacyToolPart(bash)).toBe(bash);
    expect(toLegacyToolPart(text)).toBe(text);
  });

  it("renders a run as bash with the parsed body", () => {
    expect(toLegacyToolPart(runPart({ text: "OK exit=0 0.4s cwd=/repo\noutput:\nok\n" }))).toEqual({
      type: "tool-bash",
      toolCallId: "call-1",
      state: "output-available",
      input: { command: "pnpm test" },
      output: { content: "ok", details: { exitCode: 0, cwd: "/repo" } },
    });
  });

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

  it("renders edit_file as edit with an input-derived diff", () => {
    const legacy = toLegacyToolPart({
      type: "tool-edit_file",
      toolCallId: "call-2",
      state: "output-available",
      input: { path: "src/a.ts", find: "const a = 1;\n", replace: "const a = 2;\n" },
      output: { text: "OK 0.1s\noutput:\nOne exact match replaced." },
    } as Part);

    expect(legacy).toMatchObject({
      type: "tool-edit",
      input: { path: "src/a.ts", edits: [{ oldText: "const a = 1;\n", newText: "const a = 2;\n" }] },
      output: {
        content: "One exact match replaced.",
        details: {
          path: "src/a.ts",
          diff: {
            renderer: "pierre",
            fileName: "src/a.ts",
            status: "modified",
            oldContent: "const a = 1;\n",
            newContent: "const a = 2;\n",
          },
        },
      },
    });
    const patch = (legacy as { output: { details: { diff: { patch: string } } } }).output.details.diff.patch;
    expect(patch).toContain("-const a = 1;");
    expect(patch).toContain("+const a = 2;");
  });

  it("omits the patch when the sources are too large to diff", () => {
    const big = "x".repeat(2 * 1024 * 1024);
    const legacy = toLegacyToolPart({
      type: "tool-edit_file",
      toolCallId: "call-big",
      state: "output-available",
      input: { path: "big.txt", find: big, replace: `${big}y` },
      output: { text: "OK 0.1s\noutput:\nOne exact match replaced." },
    } as Part);

    expect(legacy).toMatchObject({
      output: { details: { diff: { patch: "", patchOmitted: true, oldContent: big, newContent: `${big}y` } } },
    });
  });

  it("returns the same mapped part for the same input part", () => {
    const part = runPart({ text: "OK exit=0 0.4s\noutput:\nok" });
    expect(toLegacyToolPart(part)).toBe(toLegacyToolPart(part));
  });

  it("maps the dynamic-tool parts the task persists", () => {
    const legacy = toLegacyToolPart({
      type: "dynamic-tool",
      toolName: "run",
      toolCallId: "call-3",
      state: "output-available",
      input: { command: "pnpm test" },
      output: "FAILED exit=1 2.0s cwd=/repo\noutput:\nboom",
    } as Part);

    expect(legacy).toEqual({
      type: "tool-bash",
      toolCallId: "call-3",
      state: "output-error",
      input: { command: "pnpm test" },
      errorText: "boom",
    });
  });

  it("renders process tools as process with their action", () => {
    expect(
      toLegacyToolPart({
        type: "tool-start_process",
        toolCallId: "call-3",
        state: "input-available",
        input: { name: "web", command: "pnpm dev" },
      } as Part),
    ).toMatchObject({
      type: "tool-process",
      input: { action: "start", name: "web", command: "pnpm dev" },
    });
  });
});
