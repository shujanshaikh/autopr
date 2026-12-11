
import { Clock, Config, Context, Duration, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { runCommand } from "./commands";
import { DockFailure, platformFailure, UserError } from "./errors";
import { DockPaths, toNative, WINDOWS } from "./paths";

const STOP_GRACE = Duration.seconds(1);
const CLOSE_GRACE_MS = 250;
const MAX_CLOSE_MS = 2_000;
const CLOSE_POLL = Duration.millis(50);
const STOP_COMMAND = /^kill -(?:TERM|KILL) -(\d+) 2>\/dev\/null \|\| true$/;

export interface ShellCommand {
  readonly command: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export interface ExecCommand extends ShellCommand {
  readonly timeoutMs: number;
  readonly stdin?: Uint8Array | undefined;
}

export interface ExecResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export type OnOutput = (stream: "stdout" | "stderr", data: Uint8Array) => Effect.Effect<void>;

interface Group {
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly cwd: string;
}

export const findBash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  if (!WINDOWS) return (yield* Effect.orElseSucceed(fs.exists("/bin/bash"), () => false)) ? "/bin/bash" : "bash";
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("AUTOPR_GIT_BASH"));
  const execPath = yield* Effect.option(runCommand("git", ["--exec-path"]));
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

const groupAlive = (pid: number) => Effect.sync(() => {
  try {
    process.kill(WINDOWS ? pid : -pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, "code") === "EPERM";
  }
});

export class Processes extends Context.Service<Processes, {
  readonly exec: (input: ExecCommand, onOutput: OnOutput) => Effect.Effect<ExecResult, DockFailure>;
  readonly start: (input: ShellCommand) => Effect.Effect<{ readonly pid: number }, DockFailure>;
  readonly kill: (pid: number, grace?: Duration.Input) => Effect.Effect<void>;
  readonly stop: (within?: string) => Effect.Effect<void>;
}>()("@autopr/dock/processes/Processes") {
  static readonly layer = Layer.effect(Processes, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = yield* DockPaths;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const layerScope = yield* Effect.scope;
    const bash = yield* findBash;
    const groups = new Map<number, Group>();

    const forgetEnded = Effect.gen(function* () {
      for (const pid of groups.keys()) if (!(yield* groupAlive(pid))) groups.delete(pid);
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
      groups.set(handle.pid, { handle, cwd });
      yield* Effect.addFinalizer((exit) => Exit.hasInterrupts(exit) ? stopGroup(handle.pid) : Effect.void);
      return handle;
    }, Effect.uninterruptible);

    const stopGroup = (pid: number, grace: Duration.Input = STOP_GRACE) => Effect.suspend(() => {
      const group = groups.get(pid);
      if (!group) return Effect.void;
      return group.handle.kill({ killSignal: "SIGTERM", forceKillAfter: grace }).pipe(
        Effect.ignore,
        Effect.ensuring(Effect.sync(() => groups.delete(pid))),
      );
    });

    const exec = Effect.fn("Processes.exec")(function* (input: ExecCommand, onOutput: OnOutput) {
      const stop = WINDOWS ? STOP_COMMAND.exec(input.command) : null;
      if (stop) {
        yield* stopGroup(Number(stop[1]));
        return { exitCode: 0, timedOut: false };
      }
      const handle = yield* spawn(input, {
        stdin: input.stdin ? Stream.succeed(input.stdin) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let sending = 0;
      let lastOutputAt = yield* Clock.currentTimeMillis;
      const forward = (stream: "stdout" | "stderr") => Stream.runForEach(handle[stream], (data) => Effect.acquireUseRelease(
        Effect.sync(() => {
          sending += 1;
        }),
        () => onOutput(stream, data),
        () => Effect.map(Clock.currentTimeMillis, (now) => {
          sending -= 1;
          lastOutputAt = now;
        }),
      ));
      const forwarding = yield* Effect.forkIn(Effect.all([forward("stdout"), forward("stderr")], { concurrency: "unbounded", discard: true }), layerScope);
      const quiet = Effect.gen(function* () {
        const exitedAt = yield* Clock.currentTimeMillis;
        lastOutputAt = exitedAt;
        let now = exitedAt;
        while (sending > 0 || now - lastOutputAt < CLOSE_GRACE_MS && now - exitedAt < MAX_CLOSE_MS) {
          yield* Effect.sleep(CLOSE_POLL);
          now = yield* Clock.currentTimeMillis;
        }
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
      return { pid: handle.pid as number };
    });

    const recordStopped = Effect.fnUntraced(function* (stopped: ReadonlySet<string>) {
      const entries = (folder: string) => Effect.orElseSucceed(fs.readDirectory(folder), (): string[] => []);
      for (const thread of yield* entries(paths.worktrees)) {
        const records = path.join(paths.worktrees, thread, ".autopr", "processes");
        for (const name of yield* entries(records)) {
          const pid = yield* Effect.orElseSucceed(fs.readFileString(path.join(records, name, "pid")), () => "");
          if (stopped.has(pid.trim())) yield* Effect.ignore(fs.writeFileString(path.join(records, name, "exit"), "143", { flag: "wx" }));
        }
      }
    });

    const stop = Effect.fn("Processes.stop")(function* (within?: string) {
      const inside = (cwd: string) => !within || cwd === within || cwd.startsWith(`${within}${path.sep}`);
      const pids = [...groups].flatMap(([pid, { cwd }]) => inside(cwd) ? [pid] : []);
      if (pids.length === 0) return;
      yield* Effect.forEach(pids, (pid) => stopGroup(pid), { concurrency: "unbounded", discard: true });
      yield* recordStopped(new Set(pids.map(String)));
    });

    yield* Effect.addFinalizer(() => stop());
    return Processes.of({ exec, start, kill: stopGroup, stop });
  }));
}
