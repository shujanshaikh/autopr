import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "autopr-search-"));
const files: Record<string, string> = {
  "src/agent.ts": "export function createAgent() {}\nconst value = createAgent();\n",
  "src/agent.test.ts": "createAgent();\n",
  "src/nested/thread-view.tsx": "// thread view\nexport const Thread = 1;\n",
  "src/odd:name-1-.ts": "createAgent();\n",
  "docs/notes.md": "CreateAgent is documented here.\n",
  "node_modules/pkg/index.js": "createAgent();\n",
  ".git/config": "createAgent\n",
  "dist/bundle.min.js": "createAgent();\n",
};
for (const [path, content] of Object.entries(files)) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}
writeFileSync(join(root, "src/many.ts"), "hit\n".repeat(60));
mkdirSync(join(root, "worktree"));
writeFileSync(join(root, "worktree/.git"), "gitdir: createAgent\n");
// Instabox-style workdir: a symlink whose canonical path differs.
const linkedWorkDir = `${root}-link`;
symlinkSync(root, linkedWorkDir);
symlinkSync(join(root, "src/nested"), join(root, "alias"));
writeFileSync(join(root, "src/binary.bin"), Buffer.from([0, 1, 2, 99, 114, 101, 97, 116, 101, 65, 103, 101, 110, 116]));

const mocks = vi.hoisted(() => ({
  executeSandboxCommand: vi.fn(),
  getSandboxContext: vi.fn(),
  resolveJailedSandboxPath: vi.fn(),
}));

vi.mock("../sandbox", () => ({ getSandboxContext: mocks.getSandboxContext }));
vi.mock("../sandbox/execute", async (original) => ({
  ...await original<typeof import("../sandbox/execute")>(),
  executeSandboxCommand: mocks.executeSandboxCommand,
  resolveJailedSandboxPath: mocks.resolveJailedSandboxPath,
}));

import { createSandboxFindTool } from "./find";
import { createSandboxGrepTool } from "./grep";
import { safeParse } from "../test/schema";

async function execute(toolName: "find" | "grep", input: Record<string, unknown>) {
  const instance = toolName === "find"
    ? createSandboxFindTool({ cacheKey: "search-test" })
    : createSandboxGrepTool({ cacheKey: "search-test" });
  if (!instance.execute) throw new Error(`${toolName} tool is not executable`);
  return await instance.execute(input, { toolCallId: `${toolName}-1`, messages: [], context: {} }) as {
    content: string;
    details: Record<string, unknown>;
  };
}

describe("sandbox search tools", () => {
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(linkedWorkDir, { force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSandboxContext.mockResolvedValue({ sandbox: { id: "sandbox-search" }, workDir: root });
    mocks.resolveJailedSandboxPath.mockImplementation(async (path: string) => join(root, path));
    mocks.executeSandboxCommand.mockImplementation(async (command: string, options: { cwd: string }) => {
      const result = spawnSync("bash", ["-c", command], { cwd: options.cwd, encoding: "utf8" });
      return { cwd: options.cwd, sessionId: "s", exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    });
  });

  it("finds names by substring, glob, and path glob, skipping .git and node_modules", async () => {
    const substring = await execute("find", { pattern: "AGENT" });
    expect(substring.content).toContain("src/agent.test.ts\nsrc/agent.ts");
    const glob = await execute("find", { pattern: "*.ts" });
    expect(glob.content).toContain("src/agent.ts");
    expect(glob.content).not.toContain("thread-view.tsx");
    const pathGlob = await execute("find", { pattern: "src/**/*.tsx" });
    expect(pathGlob.content).toContain("src/nested/thread-view.tsx");
    expect((await execute("find", { pattern: "index" })).content).toContain("No files matched");
    expect((await execute("find", { pattern: "config" })).content).toContain("No files matched");
  });

  it("scopes find, applies excludes, and reports more matches past the limit", async () => {
    const scoped = await execute("find", { pattern: "*", path: "src/nested" });
    expect(scoped.content).toContain("src/nested/thread-view.tsx");
    expect(scoped.content).not.toContain("src/agent.ts");
    const excluded = await execute("find", { pattern: "*.ts", exclude: "src/nested,*.test.ts" });
    expect(excluded.content).not.toContain("agent.test.ts");
    const limited = await execute("find", { pattern: "*", limit: 2 });
    expect(limited.details).toMatchObject({ matches: 2, hasMore: true });
    const directories = await execute("find", { pattern: "nested", type: "directory" });
    expect(directories.content).toContain("src/nested");
  });

  it("greps with smart case, skipping binaries, .git, and node_modules", async () => {
    const result = await execute("grep", { pattern: "createagent" });
    expect(result.content).toContain("src/agent.ts\n1: export function createAgent() {}\n2: const value = createAgent();");
    expect(result.content).toContain("docs/notes.md\n1: CreateAgent is documented here.");
    expect(result.content).toContain("src/odd:name-1-.ts\n1: createAgent();");
    expect(result.content).not.toMatch(/node_modules|\.git\/|binary\.bin/);

    const sensitive = await execute("grep", { pattern: "CreateAgent" });
    expect(sensitive.details).toMatchObject({ matches: 1, ignoreCase: false });
  });

  it("supports globs, excludes, regex, plain mode, context, and limits", async () => {
    const globbed = await execute("grep", { pattern: "createagent", glob: "*.md" });
    expect(globbed.details).toMatchObject({ matches: 1 });
    const excluded = await execute("grep", { pattern: "createAgent", exclude: ["dist/", "*.test.ts"] });
    expect(excluded.content).not.toMatch(/bundle\.min\.js|agent\.test\.ts/);
    const regex = await execute("grep", { pattern: "function \\w+\\(" , caseSensitive: true });
    expect(regex.details).toMatchObject({ mode: "regex", matches: 1 });
    const plain = await execute("grep", { pattern: "createAgent()", mode: "plain" });
    expect(plain.details).toMatchObject({ mode: "plain" });
    expect(plain.details.matches).toBeGreaterThan(1);
    const context = await execute("grep", { pattern: "thread view", context: 1 });
    expect(context.content).toContain("1: // thread view\n2- export const Thread = 1;");
    const limited = await execute("grep", { pattern: "createAgent", limit: 1 });
    expect(limited.details).toMatchObject({ matches: 1, hasMore: true });
  });

  it("matches plain paths, reports missing scopes, and keeps workdir-relative paths under a symlinked workdir", async () => {
    expect((await execute("find", { pattern: "src/nested/thread-view.tsx" })).content).toContain("src/nested/thread-view.tsx");
    await expect(execute("find", { pattern: "*", path: "missing" })).rejects.toThrow("find failed inside the sandbox");

    mocks.getSandboxContext.mockResolvedValue({ sandbox: { id: "sandbox-search" }, workDir: linkedWorkDir });
    const scoped = await execute("find", { pattern: "*.tsx", path: "src", exclude: "src/agent.ts" });
    expect(scoped.content).toContain("\nsrc/nested/thread-view.tsx");
    const grepped = await execute("grep", { pattern: "thread view", path: "src" });
    expect(grepped.content).toContain("\nsrc/nested/thread-view.tsx\n");
  });

  it("matches invalid auto regex literally, counts every match in a file, and skips .git files", async () => {
    const literal = await execute("grep", { pattern: "createAgent(" });
    expect(literal.details).toMatchObject({ mode: "plain" });
    expect(literal.content).toContain("src/agent.ts");
    expect((await execute("grep", { pattern: "hit", limit: 100 })).details).toMatchObject({ matches: 60, hasMore: false });
    expect((await execute("grep", { pattern: "gitdir" })).content).toContain("No matches found.");
  });

  it("searches node_modules when the scope points at it", async () => {
    expect((await execute("grep", { pattern: "createAgent", path: "node_modules" })).content).toContain("node_modules/pkg/index.js");
    expect((await execute("find", { pattern: "*.js", path: "node_modules/pkg" })).content).toContain("node_modules/pkg/index.js");
    mkdirSync(join(root, "node_modules/pkg/.git/refs"), { recursive: true });
    writeFileSync(join(root, "node_modules/pkg/.git/refs/head"), "ref\n");
    expect((await execute("find", { pattern: "head", path: "node_modules/pkg/.git/refs" })).content)
      .toContain("node_modules/pkg/.git/refs/head");
  });

  it("searches through a symlinked scope and accepts backslash paths", async () => {
    expect((await execute("find", { pattern: "*.tsx", path: "alias" })).content).toContain("alias/thread-view.tsx");
    expect((await execute("find", { pattern: "*", path: "src\\nested" })).content).toContain("src/nested/thread-view.tsx");
  });

  it("marks find results incomplete after a timeout and reports grep timeouts without a literal retry", async () => {
    mocks.executeSandboxCommand.mockResolvedValueOnce({
      cwd: root, sessionId: "s", exitCode: 124, timedOut: true, stdout: "src/agent.ts\n", stderr: "",
    });
    const partial = await execute("find", { pattern: "*.ts" });
    expect(partial.details).toMatchObject({ matches: 1, hasMore: true });
    expect(partial.content).toContain("results may be incomplete");

    mocks.executeSandboxCommand.mockResolvedValueOnce({
      cwd: root, sessionId: "s", exitCode: 124, timedOut: true, stdout: "", stderr: "",
    });
    await expect(execute("grep", { pattern: "create.*Agent" })).rejects.toThrow("exit code 124");
    expect(mocks.executeSandboxCommand).toHaveBeenCalledTimes(2);
  });

  it("surfaces grep errors as failed tool calls and rejects match-everything patterns", async () => {
    await expect(execute("grep", { pattern: "(unclosed", mode: "regex" })).rejects.toThrow("grep failed inside the sandbox");
    await expect(execute("grep", { pattern: ".*" })).rejects.toThrow("requires a concrete substring");
  });

  it("canonicalizes scopes through the workspace jail", async () => {
    await execute("grep", { pattern: "createAgent", path: "src" });
    expect(mocks.resolveJailedSandboxPath).toHaveBeenCalledWith("src", {
      workDir: root,
      sandboxOptions: { cacheKey: "search-test" },
    });
  });

  it("rejects contradictory grep case settings at the schema boundary", () => {
    const grep = createSandboxGrepTool({ cacheKey: "search-schema" });
    expect(safeParse(grep.inputSchema, {
      pattern: "value",
      ignoreCase: true,
      caseSensitive: true,
    }).success).toBe(false);
  });
});
