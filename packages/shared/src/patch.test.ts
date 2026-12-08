import { describe, expect, it } from "vite-plus/test";

import { applyFileDiff, createdFileContent, PatchError, patchHunks } from "./patch";

const file = [
  "class Greeter {",
  "  hello() {",
  "    return 1;",
  "  }",
  "",
  "  bye() {",
  "    return 1;",
  "  }",
  "}",
  "",
].join("\n");

describe("applyFileDiff", () => {
  it("replaces lines in place and keeps the rest of the file, including its final newline", () => {
    expect(applyFileDiff(file, "@@\n   hello() {\n-    return 1;\n+    return 2;\n   }"))
      .toBe(file.replace("hello() {\n    return 1;", "hello() {\n    return 2;"));
  });

  it("uses the @@ line to choose between identical blocks", () => {
    const updated = applyFileDiff(file, "@@   bye() {\n-    return 1;\n+    return 3;");
    expect(updated).toContain("hello() {\n    return 1;");
    expect(updated).toContain("bye() {\n    return 3;");
  });

  it("applies several hunks in order", () => {
    const updated = applyFileDiff(file, "@@\n-    return 1;\n+    return 2;\n@@   bye() {\n-    return 1;\n+    return 3;");
    expect(updated).toContain("hello() {\n    return 2;");
    expect(updated).toContain("bye() {\n    return 3;");
  });

  it("matches lines whose indentation or trailing spaces differ, and keeps the file's own unchanged lines", () => {
    expect(applyFileDiff("if (a) {  \n\tb();\n}\n", "@@\n if (a) {\n-b();\n+c();\n }")).toBe("if (a) {  \nc();\n}\n");
  });

  it("adds lines at the end of the file", () => {
    expect(applyFileDiff("a\nb\n", "@@\n b\n+c\n*** End of File")).toBe("a\nb\nc\n");
    expect(applyFileDiff("a\nb\n", "@@\n+c\n*** End of File")).toBe("a\nb\nc\n");
  });

  it("accepts a diff wrapped in the patch envelope and a blank context line without its leading space", () => {
    expect(applyFileDiff("a\n\nb\n", "*** Begin Patch\n*** Update File: x\n@@\n a\n\n-b\n+c\n*** End Patch")).toBe("a\n\nc\n");
  });

  it("follows several @@ lines in order to reach a block nested in another", () => {
    const modules = "module one\n  fn work\n    return 1\nmodule two\n  fn work\n    return 1\n";
    expect(applyFileDiff(modules, "@@ module two\n@@ fn work\n-    return 1\n+    return 2"))
      .toBe("module one\n  fn work\n    return 1\nmodule two\n  fn work\n    return 2\n");
  });

  it("finds an @@ line that names only part of the file's line", () => {
    const updated = applyFileDiff(file, "@@ bye()\n-    return 1;\n+    return 3;");
    expect(updated).toContain("hello() {\n    return 1;");
    expect(updated).toContain("bye() {\n    return 3;");
  });

  it("refuses a hunk whose @@ line is not in the file when its lines could be in more than one place", () => {
    expect(() => applyFileDiff(file, "@@ missing() {\n-    return 1;\n+    return 3;")).toThrow(/could be in more than one place/);
    expect(applyFileDiff(file, "@@ missing() {\n   bye() {\n-    return 1;\n+    return 3;")).toContain("bye() {\n    return 3;");
  });

  it("keeps a file's Windows line endings", () => {
    expect(applyFileDiff("a\r\nb\r\n", "@@\n-b\n+c")).toBe("a\r\nc\r\n");
    expect(applyFileDiff("a\r\nb\r\n", "@@\n b\n+c\n*** End of File")).toBe("a\r\nb\r\nc\r\n");
  });

  it("finds an @@ line in a file with Windows line endings instead of a looser match elsewhere", () => {
    const file = "  work\r\n  return 1\r\nwork\r\n  return 1\r\n";
    expect(applyFileDiff(file, "@@ work\n-  return 1\n+  return 2")).toBe("  work\r\n  return 1\r\nwork\r\n  return 2\r\n");
  });

  it("appends to a file that has no final newline without changing how it ends", () => {
    expect(applyFileDiff("a\r\nb", "@@\n b\n+c")).toBe("a\r\nb\r\nc");
    expect(applyFileDiff("a\nb", "@@\n-b\n+B")).toBe("a\nB");
    expect(applyFileDiff("", "@@\n+a")).toBe("a\n");
  });

  it("leaves every untouched line's ending as it was in a file that mixes line endings", () => {
    expect(applyFileDiff("a\r\nb\nc\r\nd\n", "@@\n a\n-b\n+B\n@@\n-c\n+C")).toBe("a\r\nB\nC\r\nd\n");
  });

  it("matches an end-of-file hunk at the end before an identical line earlier in the file", () => {
    expect(applyFileDiff("a\nb\na \n", "@@\n-a\n+z\n*** End of File")).toBe("a\nb\nz\n");
  });

  it("refuses a diff whose lines are not in the file, or that is not a diff", () => {
    expect(() => applyFileDiff(file, "@@\n-    return 9;\n+    return 2;")).toThrow(PatchError);
    expect(() => applyFileDiff(file, "@@\nreturn 1;")).toThrow(/must start with a space/);
  });
});

describe("createdFileContent", () => {
  it("reads a new file's lines and ends the file with a newline", () => {
    expect(createdFileContent("+a\n+\n+b")).toBe("a\n\nb\n");
    expect(() => createdFileContent("+a\nb")).toThrow(PatchError);
  });
});

describe("patchHunks", () => {
  it("gives each hunk's before and after text for display", () => {
    expect(patchHunks("@@\n a\n-b\n+c\n@@\n-d")).toEqual([
      { oldText: "a\nb", newText: "a\nc" },
      { oldText: "d", newText: "" },
    ]);
  });
});
