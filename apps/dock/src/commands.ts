import { type Duration, Effect, Fiber, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const MAX_ERROR_LENGTH = 2_000;
const CLOSE_GRACE = "1 second";

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  command: Schema.String,
  message: Schema.String,
}) {}

export interface CommandOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeout?: Duration.Input;
}

const collect = Effect.fnUntraced(function* <E>(stream: Stream.Stream<Uint8Array, E>) {
  let text = "";
  const reading = yield* Effect.forkScoped(Stream.runForEach(Stream.decodeText(stream), (part) => Effect.sync(() => {
    text += part;
  })));
  return Fiber.await(reading).pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.map(() => text.trim()));
});

export const runCommand = Effect.fn("runCommand")(function* (command: string, args: readonly string[], options: CommandOptions = {}) {
  const failed = (message: string) => new CommandFailed({ command, message });
  return yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env ?? {},
      extendEnv: true,
      stdin: "ignore",
      detached: false,
      windowsHide: true,
      forceKillAfter: "2 seconds",
    }));
    const stdout = yield* collect(handle.stdout);
    const stderr = yield* collect(handle.stderr);
    const exitCode = yield* handle.exitCode;
    if (exitCode !== 0) return yield* failed((yield* stderr).slice(-MAX_ERROR_LENGTH) || `${command} exited with ${exitCode}.`);
    return yield* stdout;
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (error) => Effect.fail(failed(error.reason._tag === "NotFound" ? `${command} is not installed.` : error.message))),
    Effect.timeoutOrElse({ duration: options.timeout ?? "30 seconds", orElse: () => Effect.fail(failed(`${command} took too long.`)) }),
  );
});
