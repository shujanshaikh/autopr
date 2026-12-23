import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { onlyReads, questionFor, type Permissions, type Place } from "./policy";

const root = realpathSync(mkdtempSync(join(tmpdir(), "autopr-policy-")));
const workDir = join(root, "project");
const outputDir = join(root, "output");
mkdirSync(join(workDir, "src"), { recursive: true });
mkdirSync(outputDir);
writeFileSync(join(root, "secret"), "");
symlinkSync(join(root, "secret"), join(workDir, "link"));
symlinkSync(root, join(workDir, "up"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const place: Place = { host: { platform: "linux", home: "/home/someone" }, workDir, ownDirs: [outputDir] };
const ask: Permissions = { mode: "ask", remembered: [] };
const about = (toolName: string, input: unknown, permissions = ask) => questionFor(place, permissions, { toolName, input })?.title;

describe("commands that only read", () => {
  it.each([
    "ls -la",
    "git status --short",
    "git diff --stat HEAD",
    "git log --oneline -n 5",
    "cat src/index.ts",
    "rg -n 'two words' src",
    "head -n 20 readme.md",
  ])("runs %s without asking", (command) => expect(onlyReads(place, command)).toBe(true));

  it.each([
    "rm -rf src",
    "cat ../secret",
    "cat link",
    "ls up",
    "cat ~/.ssh/id_rsa",
    "cat /etc/passwd",
    "cat $HOME/x",
    "cat `whoami`",
    "ls; rm x",
    "ls && rm x",
    "ls > x",
    "ls\nrm x",
    "cat s*",
    "git -c core.pager=x log",
    "git diff --output=x",
    "git diff --ext-diff",
    "git log --textconv",
    "git grep -O less x",
    "git push",
    "git branch -D main",
    "rg --pre ./run x",
    "grep -R x .",
    "sort -o x y",
    "PATH=. ls",
    "",
  ])("asks before %s", (command) => expect(onlyReads(place, command)).toBe(false));
});

describe("questions", () => {
  it("reads inside the folder freely and asks outside it", () => {
    expect(about("read", { path: "src/index.ts" })).toBeUndefined();
    expect(about("read", { path: join(outputDir, "log") })).toBeUndefined();
    expect(about("read", { path: "link" })).toBe("Read a file outside this folder");
    expect(about("read", { path: "/etc/passwd" })).toBe("Read a file outside this folder");
    expect(about("read", { path: join(root, "secret") }, { mode: "ask", remembered: [`read:${root}`] })).toBeUndefined();
  });

  it("asks for each edit until edits are allowed, and always for what is outside or in .git", () => {
    const edits: Permissions = { mode: "edits", remembered: [] };
    expect(about("write", { path: "src/a.ts" })).toBe("Change a file");
    expect(about("write", { path: "src/a.ts" }, edits)).toBeUndefined();
    expect(about("write", { path: "up/a.ts" }, edits)).toBe("Change a file outside this folder");
    expect(about("write", { path: ".git/hooks/pre-commit" }, edits)).toBe("Change Git's own files");
    expect(about("write", { path: ".GIT/config" }, edits)).toBe("Change Git's own files");
  });

  it("finds the path inside a patch", () => {
    const patch = (path: string) => ({ callId: "c", operation: { type: "update_file", path, diff: "" } });
    const edits: Permissions = { mode: "edits", remembered: [] };
    expect(about("apply_patch", patch("src/a.ts"), edits)).toBeUndefined();
    expect(about("apply_patch", patch("../secret"), edits)).toBe("Change a file outside this folder");
  });

  it("remembers one exact command", () => {
    const input = { command: "pnpm test" };
    const key = questionFor(place, ask, { toolName: "bash", input })?.remember?.key ?? "";
    const remembered: Permissions = { mode: "ask", remembered: [key] };
    expect(about("bash", input, remembered)).toBeUndefined();
    expect(about("bash", { command: "pnpm test && rm x" }, remembered)).toBe("Run a command");
    expect(about("bash", { command: "pnpm test", cwd: "src" }, remembered)).toBe("Run a command");
  });

  it("asks before a tool it does not know, and nothing at all with full access", () => {
    expect(about("launch", {})).toBe("Use launch");
    expect(about("bash", { command: "rm -rf /" }, { mode: "full", remembered: [] })).toBeUndefined();
  });
});
