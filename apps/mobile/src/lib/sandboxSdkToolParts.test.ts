import { describe, expect, it } from "vite-plus/test";

import { parseSandboxToolText, sandboxToolFileChange, toLegacyToolPart } from "./sandboxSdkToolParts";

describe("parseSandboxToolText", () => {
  it("reads the status, exit code, cwd, and body without metadata", () => {
    expect(parseSandboxToolText({
      text: "FAILED exit=1 3.0s cwd=/repo\noutput:\nname=run_1 cursor=0 use=process_logs\nboom\n",
    })).toEqual({ ok: false, exitCode: 1, cwd: "/repo", body: "boom" });
    expect(parseSandboxToolText({
      text: "OK 0.1s\noutput:\nsha=abc lines=1 nextOffset=end\n1: one\n",
    })).toEqual({ ok: true, body: "1: one" });
  });

  it("ignores outputs that are not sandbox SDK text", () => {
    expect(parseSandboxToolText({ content: "x" })).toBeNull();
    expect(parseSandboxToolText({ text: "chunk" })).toBeNull();
  });
});

describe("sandboxToolFileChange", () => {
  it("derives a diff from write_file and edit_file inputs", () => {
    expect(sandboxToolFileChange("write_file", { path: "a.ts", content: "x" }))
      .toEqual({ path: "a.ts", oldContent: null, newContent: "x", status: "added" });
    expect(sandboxToolFileChange("edit_file", { path: "a.ts", find: "x", replace: "y" }))
      .toEqual({ path: "a.ts", oldContent: "x", newContent: "y", status: "modified" });
    expect(sandboxToolFileChange("read_file", { path: "a.ts" })).toBeNull();
  });
});

describe("toLegacyToolPart", () => {
  it("passes legacy parts through", () => {
    const part = { type: "tool-bash", state: "output-available", output: { content: "" } };
    expect(toLegacyToolPart(part)).toBe(part);
  });

  it("maps edit_file onto edit with a replacement patch", () => {
    expect(toLegacyToolPart({
      type: "tool-edit_file",
      state: "output-available",
      input: { path: "a.ts", find: "old\n", replace: "new\n" },
      output: { text: "OK 0.1s\noutput:\nOne exact match replaced." },
    })).toEqual({
      type: "tool-edit",
      state: "output-available",
      input: { path: "a.ts", edits: [{ oldText: "old\n", newText: "new\n" }] },
      output: {
        content: "One exact match replaced.",
        details: {
          path: "a.ts",
          diff: {
            renderer: "pierre",
            fileName: "a.ts",
            status: "modified",
            oldContent: "old\n",
            newContent: "new\n",
            patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new",
          },
        },
      },
    });
  });

  it("maps process tools onto process with their action", () => {
    expect(toLegacyToolPart({ type: "tool-stop_process", state: "input-available", input: { name: "web" } }))
      .toEqual({ type: "tool-process", state: "input-available", input: { action: "stop", name: "web" } });
  });
});
