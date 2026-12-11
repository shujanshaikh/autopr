import { Context, type Duration, Effect, Fiber, Layer, Ref, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const MAX_ERROR_LENGTH = 2_000;
const CLOSE_GRACE = "1 second";

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  message: Schema.String,
}) {}

export interface CommandOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeout?: Duration.Input;
}

const collect = Effect.fnUntraced(function* <E>(stream: Stream.Stream<Uint8Array, E>) {
  const text = yield* Ref.make("");
  const reading = yield* stream.pipe(
    Stream.decodeText,
    Stream.runForEach((part) => Ref.update(text, (read) => read + part)),
    Effect.forkScoped,
  );
  return Fiber.await(reading).pipe(
    Effect.timeoutOption(CLOSE_GRACE),
    Effect.andThen(Ref.get(text)),
    Effect.map((read) => read.trim()),
  );
});

export class Commands extends Context.Service<Commands, {
  readonly run: (command: string, args: readonly string[], options?: CommandOptions) => Effect.Effect<string, CommandFailed>;
}>()("@autopr/dock/commands/Commands") {
  static readonly layer = Layer.effect(Commands, Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const run = Effect.fn("Commands.run")(
      function* (command: string, args: readonly string[], options?: CommandOptions) {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, {
          cwd: options?.cwd,
          env: options?.env,
          extendEnv: true,
          stdin: "ignore",
          detached: false,
          windowsHide: true,
          forceKillAfter: "2 seconds",
        }));
        const stdout = yield* collect(handle.stdout);
        const stderr = yield* collect(handle.stderr);
        const exitCode = yield* handle.exitCode;
        if (exitCode === ChildProcessSpawner.ExitCode(0)) return yield* stdout;
        return yield* new CommandFailed({ message: (yield* stderr).slice(-MAX_ERROR_LENGTH) || `${command} exited with ${exitCode}.` });
      },
      Effect.scoped,
      (running, command, _, options) => running.pipe(
        Effect.catchTag("PlatformError", (error) => new CommandFailed({
          message: error.reason._tag === "NotFound" ? `${command} is not installed.` : error.message,
        })),
        Effect.timeoutOrElse({
          duration: options?.timeout ?? "30 seconds",
          orElse: () => new CommandFailed({ message: `${command} took too long.` }),
        }),
      ),
    );

    return Commands.of({ run });
  }));
}
