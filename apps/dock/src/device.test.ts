import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SandboxOffline, Sandboxes } from "@autopr/agent/sandbox";
import type { DockWorktreeRequest } from "@autopr/shared/dock";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option, type Scope } from "effect";
import { describe, expect } from "vite-plus/test";

import { connectedDevice, dockLayer, SANDBOX_ID, tempFolder } from "./device.test-helper";
import { DockPaths, toNative, WINDOWS } from "./paths";
import { Processes } from "./processes";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();

type Needs = Processes | DockPaths | Scope.Scope | Effect.Services<ReturnType<typeof connectedDevice>>;

const test = (name: string, body: () => Effect.Effect<void, unknown, Needs>, skip = false) =>
  it.live.skipIf(skip)(name, () => Effect.gen(function* () {
    const root = yield* tempFolder;
    yield* Effect.provide(body(), dockLayer(join(root, "dock")));
  }), 60_000);

const connect = Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: SANDBOX_ID }));

const openThread = Effect.fnUntraced(function* (folders: readonly string[] = []) {
  const device = yield* connectedDevice(folders);
  mkdirSync(toNative(device.home), { recursive: true });
  return { ...device, ...(yield* device.onDevice(connect)) };
});

const lines = (text: string) => text.trim().split(/\r?\n/);

describe("a thread on a device", () => {
  test("runs commands in bash, with separate output, exit codes, input and environment", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const result = yield* Effect.promise(() => sdk.run("echo out; echo err >&2; echo \"$NAME\"; exit 3", { cwd: home, env: { NAME: "a b" } }));
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(lines(result.stdout)).toEqual(["out", "a b"]);
    expect(lines(result.stderr)).toEqual(["err"]);
    const folder = yield* Effect.promise(() => sdk.run("pwd -P && touch here", { cwd: home }));
    expect(lines(folder.stdout)[0]).toMatch(/thread-1$/);
    expect(existsSync(join(toNative(home), "here"))).toBe(true);
  }));

  test("carries large output and files whole, in order", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const result = yield* Effect.promise(() => sdk.run("for i in $(seq 1 60000); do echo \"line $i\"; done", { cwd: home, maxOutputBytes: 4 * 1024 * 1024 }));
    const printed = lines(result.stdout);
    expect([printed.length, printed[0], printed.at(-1)]).toEqual([60_000, "line 1", "line 60000"]);

    const bytes = Uint8Array.from({ length: 9 * 1024 * 1024 }, (_, index) => index % 251);
    yield* Effect.promise(() => sdk.files.write(`${home}/nested/large.bin`, bytes));
    const read = yield* Effect.promise(() => sdk.files.read(`${home}/nested/large.bin`, { as: "bytes" }));
    expect(Buffer.compare(read, bytes)).toBe(0);
  }));

  test("runs a command once when the reply to sending it is lost", () => Effect.gen(function* () {
    const { device, sdk, home } = yield* openThread();
    device.loseReply = true;
    const result = yield* Effect.promise(() => sdk.run("echo run >> runs; cat runs", { cwd: home }));
    expect(lines(result.stdout)).toEqual(["run"]);
  }));

  test("stops a command and its children on a timeout and on cancel", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const alive = "sleep 2; touch survived";
    const timedOut = yield* Effect.promise(() => sdk.run(`echo started; (${alive}) & wait`, { cwd: home, timeoutMs: 500 }));
    expect(timedOut).toMatchObject({ timedOut: true });
    expect(timedOut.stdout).toContain("started");

    const abort = new AbortController();
    const running = sdk.run(`(${alive}) & wait`, { cwd: home, signal: abort.signal }).then(() => "finished", () => "aborted");
    yield* Effect.sleep("400 millis");
    abort.abort();
    yield* Effect.promise(() => running);
    yield* Effect.sleep("2500 millis");
    expect(existsSync(join(toNative(home), "survived"))).toBe(false);
  }));

  test("returns when the shell exits, and leaves what it started in the background running", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const startedAt = Date.now();
    const result = yield* Effect.promise(() => sdk.run("(sleep 2; touch background) & echo done", { cwd: home }));
    expect(lines(result.stdout)).toEqual(["done"]);
    expect(Date.now() - startedAt).toBeLessThan(1_900);
    yield* Effect.sleep("2500 millis");
    expect(existsSync(join(toNative(home), "background"))).toBe(true);
  }));

  test("returns while a background child keeps printing, and that child can go on printing", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const child = "for i in $(seq 1 30); do echo tick; sleep 0.1; done; head -c 1000000 /dev/zero; touch background";
    const result = yield* Effect.promise(() => sdk.run(`(${child}) & echo done`, { cwd: home }));
    expect(result.stdout).toContain("done");
    expect(existsSync(join(toNative(home), "background"))).toBe(false);
    yield* Effect.sleep("100 millis").pipe(
      Effect.repeat({ until: () => existsSync(join(toNative(home), "background")) }),
      Effect.timeout("20 seconds"),
    );
  }));

  test("leaves nothing running when a command is cancelled while it starts", () => Effect.gen(function* () {
    const { home } = yield* openThread();
    const processes = yield* Processes;
    yield* Effect.forEach(Array.from({ length: 24 }, (_, index) => index), Effect.fnUntraced(function* (index) {
      const running = yield* Effect.forkChild(processes.exec({ command: `sleep 1; touch survived-${index}`, cwd: home, env: {}, timeoutMs: 20_000 }, () => Effect.void), { startImmediately: true });
      yield* Effect.sleep(index / 4);
      yield* Fiber.interrupt(running);
    }), { discard: true });
    yield* Effect.sleep("2500 millis");
    expect(readdirSync(toNative(home))).toEqual([]);
  }), WINDOWS);

  test("starts background processes, reads their logs, and stops them when the dock stops", () => Effect.gen(function* () {
    const { sdk, home } = yield* openThread();
    const background = yield* Effect.promise(() => sdk.start("echo ready; sleep 60", { cwd: home, name: "server" }));
    yield* Effect.sleep("700 millis");
    const logs = yield* Effect.promise(() => background.logs());
    expect(logs.text).toContain("ready");
    expect(yield* Effect.promise(() => sdk.processes())).toEqual([expect.objectContaining({ name: "server", status: "running" })]);
    yield* Processes.use((processes) => processes.stop());
    expect(yield* Effect.promise(() => sdk.processes())).toEqual([expect.objectContaining({ name: "server", status: expect.not.stringMatching("running") })]);
  }));

  test("says which device is offline, and parks a running command instead of failing it", () => Effect.gen(function* () {
    const { device, onDevice, sdk, home } = yield* openThread();
    const lost = yield* Deferred.make<void>();
    const { sdk: parked } = yield* onDevice(connect, Option.some(Effect.asVoid(Deferred.succeed(lost, undefined))));
    const running = yield* Effect.forkChild(Effect.promise((signal) => parked.run("sleep 30", { cwd: home, signal })));
    yield* Effect.sleep("300 millis");
    device.online = false;
    yield* Deferred.await(lost);
    expect(running.pollUnsafe()).toBeUndefined();
    yield* Fiber.interrupt(running);

    const refused = yield* Effect.flip(onDevice(connect));
    expect(refused.reason).toBeInstanceOf(SandboxOffline);
    expect(refused.message).toContain("Build box is offline");
    yield* Effect.promise(() => expect(sdk.run("true", { cwd: home })).rejects.toThrow("Build box is offline"));
  }));
});

const repository = Effect.fnUntraced(function* () {
  const folder = yield* tempFolder;
  const origin = join(folder, "origin.git");
  const clone = join(folder, "code", "widget");
  mkdirSync(join(folder, "code"));
  git(folder, "init", "-q", "--bare", "-b", "main", origin);
  git(folder, "clone", "-q", origin, clone);
  git(clone, "checkout", "-q", "-B", "main");
  writeFileSync(join(clone, "README.md"), "one\n");
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "first");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "remote", "set-url", "origin", "https://github.com/Acme/Widget.git");
  git(clone, "config", `url.${origin.replaceAll("\\", "/")}.insteadOf`, "https://github.com/Acme/Widget.git");
  return { clone, code: join(folder, "code"), origin };
});

const request = (home: string, change: Partial<DockWorktreeRequest> = {}): DockWorktreeRequest => ({
  repository: { fullName: "Acme/Widget", cloneUrl: "https://github.com/Acme/Widget.git" },
  path: `${home}/widget`,
  baseBranch: "main",
  featureBranch: "autopr/note",
  hadWork: false,
  ...change,
});

describe("worktrees on a device", () => {
  test("adds a worktree next to the linked clone, leaves the clone alone, and reopens it", () => Effect.gen(function* () {
    const { clone, code } = yield* repository();
    writeFileSync(join(clone, "README.md"), "my unfinished edit\n");
    const { home, sandbox } = yield* openThread([code]);
    const prepared = yield* sandbox.device!.prepareWorktree(request(home));
    const worktree = join(toNative(home), "widget");
    expect(prepared.headSha).toBe(git(clone, "rev-parse", "main"));
    expect(git(worktree, "branch", "--show-current")).toBe("autopr/note");
    expect(readFileSync(join(worktree, "README.md"), "utf8").trim()).toBe("one");
    expect(readFileSync(join(clone, "README.md"), "utf8")).toBe("my unfinished edit\n");
    writeFileSync(join(worktree, "note.txt"), "kept\n");
    yield* sandbox.device!.prepareWorktree(request(home));
    expect(existsSync(join(worktree, "note.txt"))).toBe(true);
  }));

  test("restores pushed work, and says so when the branch was never pushed", () => Effect.gen(function* () {
    const { clone, code } = yield* repository();
    const { home, sandbox } = yield* openThread([code]);
    const missing = yield* sandbox.device!.prepareWorktree(request(home, { hadWork: true }));
    expect(missing.note).toContain("never pushed");
    git(clone, "branch", "autopr/pushed", "main");
    git(clone, "push", "-q", "origin", "autopr/pushed");
    git(clone, "branch", "-D", "autopr/pushed");
    const restored = yield* sandbox.device!.prepareWorktree(request(home, { path: `${home}/again`, featureBranch: "autopr/pushed", hadWork: true }));
    expect(restored).toMatchObject({ upstreamBranch: "origin/autopr/pushed" });
    expect(restored.note).toContain("restored from origin");
  }));

  test("removes a clean worktree with its branch, and keeps one with unsaved work", () => Effect.gen(function* () {
    const { clone, code } = yield* repository();
    const { home, sandbox, onDevice } = yield* openThread([code]);
    yield* sandbox.device!.prepareWorktree(request(home));
    const unsaved = join(toNative(home), "widget", "note.txt");
    writeFileSync(unsaved, "unsaved\n");
    const remove = onDevice(Sandboxes.use((sandboxes) => sandboxes.delete(SANDBOX_ID)));
    yield* remove;
    expect(existsSync(unsaved)).toBe(true);
    execFileSync(process.execPath, ["-e", "require('fs').rmSync(process.argv[1])", unsaved]);
    yield* remove;
    expect(existsSync(toNative(home))).toBe(false);
    expect(git(clone, "branch", "--list", "autopr/note")).toBe("");
  }));

  test("refuses a branch that is checked out somewhere else on the device", () => Effect.gen(function* () {
    const { clone, code } = yield* repository();
    git(clone, "checkout", "-q", "-b", "autopr/note");
    const { home, sandbox } = yield* openThread([code]);
    const refused = yield* Effect.flip(sandbox.device!.prepareWorktree(request(home)));
    expect(refused.message).toContain("already checked out");
  }));
});
