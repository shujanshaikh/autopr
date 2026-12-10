import { createHash } from "node:crypto";
import { createConnection, createServer, type Server } from "node:net";

import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { UserError } from "./errors";
import { DockPaths, WINDOWS } from "./paths";

const RunningDock = Schema.Struct({ pid: Schema.Number, version: Schema.String, online: Schema.Boolean });
export type RunningDock = typeof RunningDock.Type;

const controlPath = Effect.gen(function* () {
  const { root } = yield* DockPaths;
  return WINDOWS
    ? `\\\\.\\pipe\\autopr-dock-${createHash("sha256").update(root).digest("hex").slice(0, 16)}`
    : (yield* Path.Path).join(root, "dock.sock");
});

class SocketError extends Schema.TaggedError<SocketError>()("SocketError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

const socketError = (error: NodeJS.ErrnoException) => new SocketError({ message: error.message, code: error.code });

const ask = (path: string) => Effect.callback<string, SocketError>((resume) => {
  const socket = createConnection(path);
  let reply = "";
  socket.on("data", (data) => {
    reply += data.toString();
  });
  socket.once("end", () => resume(Effect.succeed(reply)));
  socket.once("error", (error) => resume(Effect.fail(socketError(error))));
  return Effect.sync(() => socket.destroy());
});

export const runningDock = Effect.gen(function* () {
  return yield* Schema.decodeEffect(Schema.fromJsonString(RunningDock))(yield* ask(yield* controlPath));
}).pipe(Effect.timeout("2 seconds"), Effect.option);

const listen = (path: string, status: () => RunningDock) => Effect.callback<Server, SocketError>((resume) => {
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end(JSON.stringify(status()));
  });
  server.once("error", (error) => resume(Effect.fail(socketError(error))));
  server.listen(path, () => resume(Effect.succeed(server)));
});

const alreadyRuns = Effect.flatMap(runningDock, (running) => new UserError({
  message: `The dock already runs on this machine${Option.isSome(running) ? ` as process ${running.value.pid}` : ""}.`,
}));

const abandoned = (path: string) => WINDOWS
  ? Effect.succeed(false)
  : Effect.map(Effect.flip(Effect.asVoid(ask(path))), ({ code }) => code === "ECONNREFUSED").pipe(
    Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(false) }),
    Effect.orElseSucceed(() => false),
  );

export const holdDock = Effect.fn("holdDock")(function* (status: () => RunningDock) {
  const path = yield* controlPath;
  const start = listen(path, status);
  const held = start.pipe(
    Effect.catchIf(({ code }) => code === "EADDRINUSE", Effect.fnUntraced(function* () {
      if (!(yield* abandoned(path))) return yield* alreadyRuns;
      yield* Effect.ignore(FileSystem.FileSystem.use((fs) => fs.remove(path, { force: true })));
      return yield* start;
    })),
    Effect.catchTag("SocketError", ({ message }) => new UserError({ message: `Could not start the dock: ${message}` })),
  );
  yield* Effect.acquireRelease(held, (server) => Effect.sync(() => server.close()));
});
