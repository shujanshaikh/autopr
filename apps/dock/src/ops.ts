import { DockOp, dockResultFromJson } from "@autopr/shared/dock-protocol";
import { Effect, Schema } from "effect";

import { Files } from "./files";
import { Git } from "./git";
import { Processes } from "./processes";

export interface OpContext {
  readonly folders: readonly string[];
  readonly input: Uint8Array;
  readonly onOutput: (stream: "stdout" | "stderr" | undefined, data: Uint8Array) => Effect.Effect<void>;
}

export const perform = Effect.fn("perform")(function* (op: DockOp, { folders, input, onOutput }: OpContext) {
  const files = yield* Files;
  const git = yield* Git;
  const processes = yield* Processes;
  const result = yield* DockOp.match(op, {
    exec: (request) => processes.exec({ ...request, stdin: input.byteLength > 0 ? input : undefined }, onOutput),
    spawn: processes.start,
    kill: ({ pid, graceMs }) => processes.kill(pid, graceMs),
    stat: ({ paths }) => files.stat(paths),
    read: (request) => files.read(request, (data) => onOutput(undefined, data)),
    write: (request) => files.write(request, input),
    list: ({ path }) => files.list(path),
    remove: files.remove,
    mkdir: ({ path }) => files.makeFolder(path),
    prepareWorktree: (request) => git.prepareWorktree(request, folders),
    removeWorktree: ({ home }) => git.removeWorktree(home),
  });
  return yield* Effect.orDie(Schema.encodeUnknownEffect(dockResultFromJson(op.op))(result ?? null));
});
