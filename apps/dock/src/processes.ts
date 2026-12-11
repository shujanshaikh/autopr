import type { DockRequest, DockResult } from "@autopr/shared/dock-protocol";
import { Clock, Config, Context, Duration, Effect, Exit, Fiber, FileSystem, HashMap, Layer, Option, Path, Ref, Schedule, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { Commands } from "./commands";
import { DockFailure, platformFailure, UserError } from "./errors";
import { Host } from "./host";
import { DockPaths } from "./paths";

const STOP_GRACE = Duration.seconds(1);
const CLOSE_GRACE_MS = 250;
const MAX_CLOSE_MS = 2_000;
const CLOSE_POLL = Duration.millis(50);
const STOP_COMMAND = /^kill -(?:TERM|KILL) -(\d+) 2>\/dev\/null \|\| true$/;

type ShellCommand = Omit<DockRequest<"spawn">, "op">;
type ExecCommand = Omit<DockRequest<"exec">, "op"> & { readonly stdin?: Uint8Array | undefined };
type OnOutput = (stream: "stdout" | "stderr", data: Uint8Array) => Effect.Effect<void>;

interface Group {
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly cwd: string;
}

export const findBash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { isWindows } = yield* Host;
  if (!isWindows) return (yield* Effect.orElseSucceed(fs.exists("/bin/bash"), () => false)) ? "/bin/bash" : "bash";
  const path = yield* Path.Path;
  const commands = yield* Commands;
  const configured = yield* Config.option(Config.String("AUTOPR_GIT_BASH"));
  const execPath = yield* Effect.option(commands.run("git", ["--exec-path"]));
  const candidates = [
    ...Option.toArray(configured),
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    ...Option.toArray(Option.map(execPath, (found) => path.resolve(found, "..", "..", "..", "bin", "bash.exe"))),
  ];
  const bash = yield* Effect.findFirst(candidates, (candidate) => Effect.orElseSucceed(fs.exists(candidate), () => false));
  if (Option.isSome(bash)) return bash.value;
  return yield* new UserError({
    message: "Autopr runs commands in Git Bash. Install Git for Windows from https://git-scm.com/downloads/win, then run this again.",
  });
});

export class Processes extends Context.Service<Processes, {
  readonly exec: (input: ExecCommand, onOutput: OnOutput) => Effect.Effect<DockResult<"exec">, DockFailure>;
  readonly start: (input: ShellCommand) => Effect.Effect<DockResult<"spawn">, DockFailure>;
  readonly kill: (pid: number, grace?: Duration.Input) => Effect.Effect<void>;
  readonly stop: (within?: string) => Effect.Effect<void>;
}>()("@autopr/dock/processes/Processes") {
  static readonly layer = Layer.effect(Processes, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { toNative, worktrees } = yield* DockPaths;
    const host = yield* Host;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const layerScope = yield* Effect.scope;
    const bash = yield* findBash;
    const groups = yield* Ref.make(HashMap.empty<number, Group>());

    const forget = (pids: Iterable<number>) => Ref.update(groups, HashMap.removeMany(pids));
    const forgetEnded = Effect.gen(function* () {
      const pids = HashMap.keys(yield* Ref.get(groups));
      yield* forget(yield* Effect.filter(pids, (pid) => Effect.map(host.groupAlive(pid), (alive) => !alive)));
    });

    const spawn = Effect.fnUntraced(function* (input: ShellCommand, stdio: Pick<ChildProcess.CommandOptions, "stdin" | "stdout" | "stderr">) {
      const cwd = toNative(input.cwd);
      const folder = yield* Effect.option(fs.stat(cwd));
      if (Option.isNone(folder) || folder.value.type !== "Directory") {
        return yield* new DockFailure({ code: "file_not_found", message: `The folder ${input.cwd} does not exist.` });
      }
      const handle = yield* spawner.spawn(ChildProcess.make(bash, ["-c", input.command], {
        cwd,
        env: input.env,
        extendEnv: true,
        windowsHide: true,
        ...stdio,
      })).pipe(Effect.mapError(platformFailure));
      yield* Effect.ignore(handle.unref);
      yield* Ref.update(groups, HashMap.set<number, Group>(handle.pid, { handle, cwd }));
      yield* Effect.addFinalizer((exit) => Exit.hasInterrupts(exit) ? stopGroup(handle.pid) : Effect.void);
      return handle;
    }, Effect.uninterruptible);

    const stopGroup = Effect.fnUntraced(function* (pid: number, grace: Duration.Input = STOP_GRACE) {
      const group = HashMap.get(yield* Ref.get(groups), pid);
      if (Option.isNone(group)) return;
      yield* group.value.handle.kill({ killSignal: "SIGTERM", forceKillAfter: grace }).pipe(
        Effect.ignore,
        Effect.ensuring(forget([pid])),
      );
    });

    const exec = Effect.fn("Processes.exec")(function* (input: ExecCommand, onOutput: OnOutput) {
      const stop = host.isWindows ? STOP_COMMAND.exec(input.command) : null;
      if (stop) {
        yield* stopGroup(Number(stop[1]));
        return { exitCode: 0, timedOut: false };
      }
      const handle = yield* spawn(input, {
        stdin: input.stdin ? Stream.succeed(input.stdin) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = yield* Ref.make({ sending: 0, lastAt: yield* Clock.currentTimeMillis });
      const forward = (stream: "stdout" | "stderr") => Stream.runForEach(handle[stream], (data) => Effect.acquireUseRelease(
        Ref.update(output, ({ sending, lastAt }) => ({ sending: sending + 1, lastAt })),
        () => onOutput(stream, data),
        () => Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.update(output, ({ sending }) => ({ sending: sending - 1, lastAt: now }))),
      ));
      const forwarding = yield* Effect.forkIn(Effect.all([forward("stdout"), forward("stderr")], { concurrency: "unbounded", discard: true }), layerScope);
      const quiet = Effect.gen(function* () {
        const exitedAt = yield* Clock.currentTimeMillis;
        yield* Ref.update(output, ({ sending }) => ({ sending, lastAt: exitedAt }));
        const isQuiet = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const { sending, lastAt } = yield* Ref.get(output);
          return sending === 0 && (now - lastAt >= CLOSE_GRACE_MS || now - exitedAt >= MAX_CLOSE_MS);
        });
        yield* Effect.repeat(isQuiet, { until: (quiet) => quiet, schedule: Schedule.spaced(CLOSE_POLL) });
      });
      return yield* Effect.gen(function* () {
        const exitCode = yield* handle.exitCode.pipe(
          Effect.orElseSucceed((): number | null => null),
          Effect.timeoutOption(input.timeoutMs),
        );
        if (Option.isNone(exitCode)) yield* stopGroup(handle.pid);
        yield* Effect.raceFirst(Fiber.await(forwarding), quiet);
        return Option.match(exitCode, {
          onNone: () => ({ exitCode: null, timedOut: true }),
          onSome: (code) => ({ exitCode: code, timedOut: false }),
        });
      }).pipe(Effect.ensuring(forgetEnded));
    }, Effect.scoped);

    const start = Effect.fn("Processes.start")(function* (input: ShellCommand) {
      const scope = yield* Scope.fork(layerScope);
      const handle = yield* spawn(input, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
      yield* handle.exitCode.pipe(
        Effect.ignore,
        Effect.andThen(forgetEnded),
        Effect.onExit((exit) => Scope.close(scope, exit)),
        Effect.forkIn(layerScope),
      );
      return { pid: handle.pid };
    });

    const recordStopped = Effect.fnUntraced(function* (stopped: ReadonlySet<string>) {
      const entries = (folder: string) => Effect.orElseSucceed(fs.readDirectory(folder), (): string[] => []);
      for (const thread of yield* entries(worktrees)) {
        const records = path.join(worktrees, thread, ".autopr", "processes");
        for (const name of yield* entries(records)) {
          const pid = yield* Effect.orElseSucceed(fs.readFileString(path.join(records, name, "pid")), () => "");
          if (stopped.has(pid.trim())) yield* Effect.ignore(fs.writeFileString(path.join(records, name, "exit"), "143", { flag: "wx" }));
        }
      }
    });

    const stop = Effect.fn("Processes.stop")(function* (within?: string) {
      const inside = (cwd: string) => !within || cwd === within || cwd.startsWith(`${within}${path.sep}`);
      const pids = [...HashMap.keys(HashMap.filter(yield* Ref.get(groups), ({ cwd }) => inside(cwd)))];
      if (pids.length === 0) return;
      yield* Effect.forEach(pids, (pid) => stopGroup(pid), { concurrency: "unbounded", discard: true });
      yield* recordStopped(new Set(pids.map(String)));
    });

    yield* Effect.addFinalizer(() => stop());
    return Processes.of({ exec, start, kill: stopGroup, stop });
  }));
}
