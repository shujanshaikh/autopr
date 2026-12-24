import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MachineToolOutput } from "@autopr/shared/deferred-tool-content";
import { it } from "@effect/vitest";
import { asSchema, type ToolSet } from "ai";
import { Effect, Fiber } from "effect";
import { describe, expect } from "vite-plus/test";

import { guardTools } from "../harness/guard";
import { machineTools } from "../harness/tools";
import { prepareTurnMachine } from "../harness/turn-machine";
import { runCommand } from "./command";
import { findBash, findLocalHost, parseEnvironment } from "./host";
import { KeptOutput } from "./kept-output";
import { isInside, localPath } from "./path";
import { LocalProcesses } from "./processes";
import { localSession } from "./session";

type Executable = {
  inputSchema: Parameters<typeof asSchema>[0];
  execute: (input: unknown, options: { toolCallId: string; messages: []; abortSignal?: AbortSignal }) => Promise<MachineToolOutput>;
};

const computer = Effect.gen(function* () {
  const host = yield* findLocalHost();
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "autopr-local-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const workDir = join(dir, "repo");
  mkdirSync(workDir);
  const processes = yield* Effect.acquireRelease(
    Effect.sync(() => new LocalProcesses(host)),
    (running) => Effect.sync(() => running.stopAll()),
  );
  const session = localSession({ host, processes, outputDir: join(dir, "output") }, { id: "local_1", workDir });
  return { host, dir, workDir, session };
});

const call = (tools: ToolSet, name: string, input: unknown) => Effect.tryPromise(async (abortSignal) => {
  const tool = tools[name] as unknown as Executable;
  const valid = await asSchema(tool.inputSchema).validate!(input);
  if (!valid.success) throw valid.error;
  return tool.execute(valid.value, { toolCallId: "call-1", messages: [], abortSignal });
});

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a turn on the user's computer", () => {
  it.live("reads, writes, edits and runs commands in the chosen folder", () => Effect.gen(function* () {
    const { session, workDir } = yield* computer;
    const tools = yield* machineTools(session);
    expect(yield* call(tools, "write", { path: "src/a.txt", content: "one\ntwo\n" })).toMatchObject({ ok: true });
    expect(yield* call(tools, "edit", { path: "src/a.txt", edits: [{ oldText: "two", newText: "three" }] })).toMatchObject({ ok: true });
    expect(yield* call(tools, "read", { path: "src/a.txt" })).toEqual({ ok: true, text: "one\nthree" });
    expect(yield* call(tools, "read", { path: "missing.txt" })).toMatchObject({ ok: false, text: expect.stringContaining("ENOENT") });
    expect(yield* call(tools, "read", { path: "src" })).toMatchObject({ ok: false, text: expect.stringContaining("is a directory") });
    expect(yield* call(tools, "bash", { command: "pwd; sleep 0.1; echo oops >&2; exit 3" })).toEqual({
      ok: false,
      text: `${workDir}\noops\n\nThe command exited with code 3.`,
    });
  }));

  it.live("keeps long output in a file outside the folder", () => Effect.gen(function* () {
    const { session, dir } = yield* computer;
    const tools = yield* machineTools(session);
    const { text } = yield* call(tools, "bash", { command: "seq 1 5000" });
    const saved = /Full output: (.+)\]/.exec(text)?.[1] ?? "";
    expect(saved.startsWith(join(dir, "output"))).toBe(true);
    expect(readFileSync(saved, "utf8").split("\n")).toHaveLength(5_001);
  }));

  it.live("stops everything a command started when the turn is stopped", () => Effect.gen(function* () {
    const { session, workDir } = yield* computer;
    const tools = yield* machineTools(session);
    const running = yield* Effect.forkChild(call(tools, "bash", { command: "sleep 300 & echo $! > pid; wait" }));
    yield* Effect.sleep(400);
    const child = Number(readFileSync(join(workDir, "pid"), "utf8"));
    expect(isAlive(child)).toBe(true);
    yield* Fiber.interrupt(running);
    yield* Effect.sleep(300);
    expect(isAlive(child)).toBe(false);
  }));

  it.live("stops a command that runs out of time and says so", () => Effect.gen(function* () {
    const { session } = yield* computer;
    const tools = yield* machineTools(session);
    const { ok, text } = yield* call(tools, "bash", { command: "echo started; sleep 60", timeout: 1 });
    expect(ok).toBe(false);
    expect(text).toContain("started");
    expect(text).toContain("timed out after 1 seconds");
  }));

  it.live("runs a background process, waits for its port and stops it", () => Effect.gen(function* () {
    const { session } = yield* computer;
    const tools = yield* machineTools(session);
    const port = yield* Effect.promise(() => new Promise<number>((resolve) => {
      const probe = createServer().listen(0, () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    }));
    const command = `echo up; exec node -e 'require("http").createServer((_, r) => r.end("hi")).listen(${port})'`;
    expect(yield* call(tools, "start_process", { name: "web", command, port })).toMatchObject({ ok: true, text: expect.stringContaining(`localhost:${port}`) });
    expect(yield* call(tools, "start_process", { name: "web", command })).toMatchObject({ ok: false });
    const { text } = yield* call(tools, "process_logs", { name: "web" });
    expect(text).toContain("up\n");
    const cursor = /cursor=(\d+)/.exec(text)?.[1];
    expect((yield* call(tools, "process_logs", { name: "web", cursor })).text).toContain("(no new output)");
    expect(yield* call(tools, "stop_process", { name: "web" })).toMatchObject({ ok: true });
    expect(yield* call(tools, "process_logs", { name: "web" })).toMatchObject({ ok: false });
  }));

  it.live("prepares a turn without running the machine setup script", () => Effect.gen(function* () {
    const { session, workDir, host } = yield* computer;
    yield* Effect.promise(() => runCommand(host, "git init -q -b main", { cwd: workDir }));
    mkdirSync(join(workDir, ".autopr"));
    mkdirSync(join(workDir, ".agents/skills/ship"), { recursive: true });
    writeFileSync(join(workDir, ".autopr/setup.sh"), "touch ran");
    writeFileSync(join(workDir, "AGENTS.md"), "Be kind.");
    writeFileSync(join(workDir, ".agents/skills/ship/SKILL.md"), "---\nname: ship\ndescription: Ship it\n---\n");
    const machine = yield* prepareTurnMachine(session, { threadId: "local_1", label: "Hi" });
    expect(machine.workspaceSetup).toEqual({ status: "none" });
    expect(machine.projectInstructions).toEqual([{ path: "AGENTS.md", content: "Be kind." }]);
    expect(machine.skills.map(({ name }) => name)).toEqual(["ship"]);
    const refs = yield* Effect.promise(() => runCommand(host, "ls; git for-each-ref", { cwd: workDir }));
    expect(refs.stdout).toContain("refs/autopr/turns/local_1/");
    expect(refs.stdout).not.toContain("ran");
  }));

  it.live("asks the guard before every call and tells the model why one was refused", () => Effect.gen(function* () {
    const { session } = yield* computer;
    const asked: string[] = [];
    const tools = guardTools(yield* machineTools(session), async ({ toolName }) => {
      asked.push(toolName);
      return toolName === "bash" ? { allowed: false, reason: "The user denied this call." } : { allowed: true };
    });
    expect(yield* call(tools, "bash", { command: "echo hi" })).toEqual({ ok: false, text: "The user denied this call." });
    expect(yield* call(tools, "write", { path: "a", content: "b" })).toMatchObject({ ok: true });
    expect(asked).toEqual(["bash", "write"]);
  }));
});

describe("finding a shell", () => {
  const windows = (paths: string[], env: Record<string, string>) => findBash("win32", env, (path) => paths.includes(path));

  it("uses the bash that comes with Git on Windows, never the one that starts WSL", () => {
    const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
    const system = "C:\\Windows\\System32\\bash.exe";
    expect(windows([bash, system, "C:\\Program Files\\Git\\cmd\\git.exe"], { Path: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd" })).toBe(bash);
    expect(windows([bash, system], { ProgramFiles: "C:\\Program Files" })).toBe(bash);
    expect(windows([system], { Path: "C:\\Windows\\System32" })).toBeUndefined();
  });

  it("reads multi-line variables from the login shell and skips the shell's own", () => {
    expect(parseEnvironment("motd\n__AUTOPR_ENV__A=1\0B=x\ny=z\0PWD=/\0BASH_FUNC_f%%=() { :; }\0")).toEqual({ A: "1", B: "x\ny=z" });
    expect(parseEnvironment("nothing")).toEqual({});
  });
});

describe("paths on each system", () => {
  const windows = { platform: "win32" as const, home: "C:\\Users\\kim" };
  const unix = { platform: "linux" as const, home: "/home/kim" };

  it("resolves what the model writes against the folder", () => {
    expect(localPath(unix, "/work", "src/a.ts")).toBe("/work/src/a.ts");
    expect(localPath(unix, "/work", "~/notes")).toBe("/home/kim/notes");
    expect(localPath(windows, "C:/work", "src\\a.ts")).toBe("C:/work/src/a.ts");
    expect(localPath(windows, "C:/work", "/d/other/a.ts")).toBe("D:/other/a.ts");
    expect(localPath(windows, "C:/work", "~/notes")).toBe("C:/Users/kim/notes");
  });

  it("tells inside from outside", () => {
    expect(isInside(unix, "/work", "/work/a/../b")).toBe(true);
    expect(isInside(unix, "/work", "/work/..hidden")).toBe(true);
    expect(isInside(unix, "/work", "/workshop")).toBe(false);
    expect(isInside(unix, "/work", "/")).toBe(false);
    expect(isInside(windows, "C:/work", "c:\\WORK\\a")).toBe(true);
    expect(isInside(windows, "C:/work", "D:/work/a")).toBe(false);
  });
});

describe("kept output", () => {
  it("keeps the start and the end when a command prints too much", () => {
    const kept = new KeptOutput(20);
    for (let index = 0; index < 100_000; index += 1) kept.add(Buffer.from(`${index % 10}`));
    expect(kept.text()).toBe("0123456789\n[99980 bytes cut]\n0123456789");
    const short = new KeptOutput(20);
    short.add(Buffer.from("h\u00e9llo"));
    expect(short.text()).toBe("h\u00e9llo");
    expect(short.truncated).toBe(false);
  });
});
