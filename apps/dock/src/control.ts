import * as NodeSocket from "@effect/platform-node-shared/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { Context, Effect, FileSystem, Layer, Option, Path, Predicate, Schema, type Scope, Stream } from "effect";
import { Digest } from "effect/crypto";
import { Socket } from "effect/socket";

import { hasCode, UserError } from "./errors";
import { Host } from "./host";
import { DockPaths } from "./paths";

const ANSWER_TIMEOUT = "2 seconds";

const RunningDock = Schema.Struct({ pid: Schema.Int, version: Schema.String, online: Schema.Boolean });
export type RunningDock = typeof RunningDock.Type;
const RunningDockFromJson = Schema.fromJsonString(RunningDock);

const isEnd = ({ reason }: Socket.SocketError) => reason._tag === "SocketCloseError" && reason.code === 1000;

const ask = Effect.fnUntraced(function* (path: string) {
  const socket = yield* NodeSocket.makeNet({ path });
  return yield* Socket.toStream(socket).pipe(
    Stream.catchIf(isEnd, () => Stream.empty),
    Stream.decodeText,
    Stream.mkString,
  );
}, Effect.timeout(ANSWER_TIMEOUT));

const answer = Effect.fnUntraced(function* (socket: Socket.Socket, status: Effect.Effect<RunningDock>) {
  yield* socket.reader;
  const writer = yield* socket.writer;
  yield* writer.write(yield* Schema.encodeEffect(RunningDockFromJson)(yield* status));
}, Effect.scoped, (answered) => Effect.ignore(answered));

export class DockControl extends Context.Service<DockControl, {
  readonly running: Effect.Effect<Option.Option<RunningDock>>;
  readonly hold: (status: Effect.Effect<RunningDock>) => Effect.Effect<void, UserError, Scope.Scope>;
}>()("@autopr/dock/control/DockControl") {
  static readonly layer = Layer.effect(DockControl, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { isWindows } = yield* Host;
    const { root } = yield* DockPaths;
    const path = isWindows
      ? `\\\\.\\pipe\\autopr-dock-${(yield* (yield* Digest.Digest).digestHex(Digest.sha256, new TextEncoder().encode(root))).slice(0, 16)}`
      : (yield* Path.Path).join(root, "dock.sock");

    const running = ask(path).pipe(
      Effect.flatMap(Schema.decodeEffect(RunningDockFromJson)),
      Effect.option,
      Effect.withSpan("DockControl.running"),
    );

    const isAbandoned = isWindows ? Effect.succeed(false) : ask(path).pipe(
      Effect.as(false),
      Effect.catchReason("SocketError", "SocketOpenError", ({ cause }) => Effect.succeed(hasCode(cause, "ECONNREFUSED"))),
      Effect.orElseSucceed(() => false),
    );

    const listen = NodeSocketServer.make({ path });

    const takeOver = Effect.gen(function* () {
      if (yield* isAbandoned) {
        yield* Effect.ignore(fs.remove(path, { force: true }));
        return yield* listen;
      }
      const other = Option.match(yield* running, { onNone: () => "", onSome: ({ pid }) => ` as process ${pid}` });
      return yield* new UserError({ message: `The dock already runs on this machine${other}.` });
    });

    const hold = Effect.fn("DockControl.hold")(function* (status: Effect.Effect<RunningDock>) {
      const server = yield* listen.pipe(
        Effect.catchIf(({ reason }) => hasCode(reason.cause, "EADDRINUSE"), () => takeOver),
        Effect.catchTag("SocketServerError", ({ message, reason }) => new UserError({
          message: `Could not start the dock: ${Predicate.isError(reason.cause) ? reason.cause.message : message}`,
        })),
      );
      yield* Effect.forkScoped(server.run((socket) => answer(socket, status)));
    });

    return DockControl.of({ running, hold });
  }));
}
