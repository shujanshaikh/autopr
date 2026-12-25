import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";

import { type DriveMount, DriveSyncError } from "../drive";
import { fakeSession } from "../test/sandboxes";
import { prepareTurnMachine } from "./turn-machine";

const TURN = { threadId: "t1", label: "Turn" };
const DRIVE_NOTE = ".autopr/drive/t1/project/note.md";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function bash(command: string, cwd: string) {
  const result = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}`, timedOut: false };
}

function machine(setup?: string) {
  const dir = mkdtempSync(join(tmpdir(), "autopr-turn-"));
  roots.push(dir);
  bash("git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init", dir);
  writeFileSync(join(dir, "AGENTS.md"), "rules");
  mkdirSync(join(dir, ".autopr"));
  if (setup !== undefined) writeFileSync(join(dir, ".autopr/setup.sh"), setup);
  const commands: string[] = [];
  const checked = Deferred.makeUnsafe<void>();
  const session = fakeSession({
    run: (async (command: string, options?: { cwd?: string }) => {
      commands.push(command);
      const result = bash(command, options?.cwd ?? dir);
      if (command.includes("autopr-setup")) Deferred.doneUnsafe(checked, Effect.void);
      return result;
    }) as never,
    files: {
      write: async (path: string, data: string | Uint8Array) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, data);
      },
    } as never,
  }, { workDir: dir });
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const snapshots = () => bash("git for-each-ref --format='%(refname)' | grep -c -v refs/heads", dir).stdout.trim();
  return { dir, session, commands, checked, read, snapshots };
}

const mount: DriveMount = {
  root: ".autopr/drive/t1",
  usedBytes: 0,
  quotaBytes: 1_000,
  files: [{ scope: "project", path: "note.md", key: "k1", load: Effect.succeed(new TextEncoder().encode("from drive")) }],
};

describe("prepareTurnMachine", () => {
  it.live("checks setup while Drive is still loading, and snapshots only once Drive is mounted", () => Effect.gen(function* () {
    const { session, commands, checked, snapshots } = machine();
    const drive = Effect.as(Deferred.await(checked), mount);

    const result = yield* prepareTurnMachine(session, TURN, drive).pipe(Effect.timeout("10 seconds"));

    assert.deepStrictEqual(result.workspaceSetup, { status: "none" });
    expect(result.drive).toBeDefined();
    expect(commands.filter((command) => command.includes("autopr-setup"))).toHaveLength(1);
    expect(commands.findIndex((command) => command.includes("commit-tree")))
      .toBeGreaterThan(commands.findIndex((command) => command.includes("--autopr-drive-hashes--")));
    expect(snapshots()).toBe("1");
  }));

  it.live("runs a setup script only after the Drive files it may read are there, then not again", () => Effect.gen(function* () {
    const { session, read } = machine(`cat ${DRIVE_NOTE} >> seen\n`);
    const drive = Effect.as(Effect.sleep("50 millis"), mount);

    const first = yield* prepareTurnMachine(session, TURN, drive);
    const second = yield* prepareTurnMachine(session, TURN, drive);

    assert.deepStrictEqual([first.workspaceSetup, second.workspaceSetup], [{ status: "ready" }, { status: "ready" }]);
    expect(read("seen")).toBe("from drive");
  }));

  it.live.each([
    { machineHas: "a setup script to run", setup: "cat signed-in > seen\n", status: "ready" },
    { machineHas: "no setup script", setup: undefined, status: "none" },
  ])("snapshots only once the machine is signed in when it has $machineHas", ({ setup, status }) => Effect.gen(function* () {
    const { dir, session, commands, read } = machine(setup);
    const before: string[] = [];
    const signedIn = Effect.andThen(Effect.sleep("300 millis"), Effect.sync(() => {
      before.push(...commands);
      writeFileSync(join(dir, "signed-in"), "octocat");
    }));

    const result = yield* prepareTurnMachine(session, TURN, Effect.succeed(mount), signedIn);

    expect(result.workspaceSetup).toEqual({ status });
    expect(before.some((command) => command.includes("AGENTS.md"))).toBe(true);
    expect(before.some((command) => command.includes("timeout -k") || command.includes("commit-tree"))).toBe(false);
    expect(commands.some((command) => command.includes("commit-tree"))).toBe(true);
    if (setup) expect(read("seen")).toBe("octocat");
  }));

  it.live("runs a setup script that is a link into Drive", () => Effect.gen(function* () {
    const { dir, session, read } = machine();
    symlinkSync("drive/t1/project/note.md", join(dir, ".autopr/setup.sh"));
    const script = { ...mount, files: [{ ...mount.files[0]!, load: Effect.succeed(new TextEncoder().encode("echo run >> runs\n")) }] };

    const result = yield* prepareTurnMachine(session, TURN, Effect.succeed(script));

    assert.deepStrictEqual(result.workspaceSetup, { status: "ready" });
    expect(read("runs")).toBe("run\n");
  }));

  it.live("prepares the rest of the machine when Drive cannot be mounted", () => Effect.gen(function* () {
    const { session, read, snapshots } = machine("echo run >> runs\necho broken\nexit 3\n");
    const result = yield* prepareTurnMachine(session, TURN, Effect.fail(new DriveSyncError({ message: "offline" })));

    expect(result.drive).toBeUndefined();
    assert.deepStrictEqual(result.projectInstructions, [{ path: "AGENTS.md", content: "rules" }]);
    expect(result.workspaceSetup).toMatchObject({ status: "failed", exitCode: 3, output: "broken" });
    expect(read("runs")).toBe("run\n");
    expect(snapshots()).toBe("1");
  }));

  it.live("waits for a setup that is already running instead of trusting an older result", () => Effect.gen(function* () {
    const { dir, session, commands, checked } = machine("echo run >> runs\n");
    bash("git hash-object .autopr/setup.sh > .git/autopr-setup.done", dir);
    const holder = spawn("flock", [join(dir, ".git/autopr-setup.lock"), "-c", "echo held; read -r _"], { stdio: ["pipe", "pipe", "ignore"] });
    yield* Effect.promise(() => new Promise((resolve) => holder.stdout.once("data", resolve)));
    const drive = Effect.gen(function* () {
      yield* Deferred.await(checked);
      yield* Effect.promise(() => new Promise((resolve) => {
        holder.once("close", resolve);
        holder.stdin.end("\n");
      }));
      return mount;
    });

    const result = yield* prepareTurnMachine(session, TURN, drive);

    assert.deepStrictEqual(result.workspaceSetup, { status: "ready" });
    expect(commands.filter((command) => command.includes("autopr-setup"))).toHaveLength(2);
  }));

  it.live("stops the setup check with the turn", () => Effect.gen(function* () {
    const { dir } = machine("echo run >> runs\n");
    const started = yield* Deferred.make<AbortSignal | undefined>();
    const commands: string[] = [];
    const session = fakeSession({
      run: ((command: string, options?: { signal?: AbortSignal }) => {
        commands.push(command);
        Deferred.doneUnsafe(started, Effect.succeed(options?.signal));
        return new Promise(() => undefined);
      }) as never,
    }, { workDir: dir });

    const turn = yield* Effect.forkChild(prepareTurnMachine(session, TURN, Effect.never));
    const signal = yield* Deferred.await(started);
    yield* Fiber.interrupt(turn);

    expect(signal?.aborted).toBe(true);
    expect(commands).toHaveLength(1);
    expect(existsSync(join(dir, "runs"))).toBe(false);
  }));
});
