import { describe, expect, it } from "vite-plus/test";

import { messageParts } from "./messages";

describe("messageParts", () => {
  it("formats tool input and output as renderable markdown", () => {
    const [part] = messageParts([{
      type: "tool-shell",
      toolCallId: "call-1",
      state: "output-available",
      input: { command: "pnpm test" },
      output: { content: "**Passed**\n\n- 12 tests" },
    }]);

    expect(part).toMatchObject({
      kind: "tool",
      name: "shell",
      failed: false,
    });
    expect(part?.kind === "tool" ? part.details : undefined).toContain(
      "### Input\n\n```json",
    );
    expect(part?.kind === "tool" ? part.details : undefined).toContain(
      "### Output\n\n**Passed**\n\n- 12 tests",
    );
  });

  it("carries the header presentation a tool row needs", () => {
    const [streamingEdit] = messageParts([{
      type: "tool-edit",
      toolCallId: "call-2",
      state: "input-streaming",
      input: { path: "src/lib/diff.ts" },
    }]);

    expect(streamingEdit).toMatchObject({
      kind: "tool",
      name: "edit",
      label: "Editing",
      summary: "diff.ts",
      path: "src/lib/diff.ts",
      streaming: true,
      explore: false,
      failed: false,
    });
  });

  it("marks read-only tools as exploration once they have finished", () => {
    const [read] = messageParts([{
      type: "tool-read",
      toolCallId: "call-3",
      state: "output-available",
      input: { path: "src/App.tsx" },
      output: { content: "…" },
    }]);

    expect(read).toMatchObject({ label: "Read", explore: true, streaming: false });
  });

  it("surfaces the error text as the header summary of a failed tool", () => {
    const [failed] = messageParts([{
      type: "tool-bash",
      toolCallId: "call-4",
      state: "output-error",
      input: { command: "pnpm test" },
      errorText: "Command exited with 1",
    }]);

    expect(failed).toMatchObject({ failed: true, summary: "Command exited with 1" });
  });

  it("renders sandbox SDK tools like the legacy tools they replace", () => {
    const [run, failedRun, running] = messageParts([
      {
        type: "tool-run",
        toolCallId: "call-5",
        state: "output-available",
        input: { command: "pnpm test" },
        output: { text: "OK exit=0 1.2s cwd=/repo\noutput:\nall passed\n" },
      },
      {
        type: "tool-run",
        toolCallId: "call-6",
        state: "output-available",
        input: { command: "pnpm lint" },
        output: { text: "FAILED exit=1 0.4s\noutput:\nCommand exited with status 1." },
      },
      {
        type: "tool-edit_file",
        toolCallId: "call-7",
        state: "output-available",
        preliminary: true,
        input: { path: "src/a.ts", find: "a", replace: "b" },
        output: { text: "chunk" },
      },
    ]);

    expect(run).toMatchObject({ name: "bash", label: "Run tests", failed: false, explore: false });
    expect(run?.kind === "tool" ? run.details : undefined).toContain("### Output\n\nall passed");
    expect(failedRun).toMatchObject({ name: "bash", failed: true, summary: "Command exited with status 1." });
    expect(running).toMatchObject({ name: "edit", label: "Editing", streaming: true, path: "src/a.ts" });
  });
});
