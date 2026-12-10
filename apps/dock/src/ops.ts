import type { DockOp } from "@autopr/shared/dock";
import { Effect, type FileSystem, type Path } from "effect";

import { DockFailure } from "./errors";
import { listFolder, makeFolder, readSlice, removePath, statAll, writeSlice } from "./files";
import { Git } from "./git";
import { Processes } from "./processes";

export interface OpContext {
  readonly folders: readonly string[];
  readonly input: Uint8Array;
  readonly onOutput: (stream: "stdout" | "stderr" | undefined, data: Uint8Array) => Effect.Effect<void>;
}

export const perform = Effect.fn("perform")(function* (op: DockOp, { folders, input, onOutput }: OpContext): Effect.fn.Return<unknown, DockFailure, FileSystem.FileSystem | Path.Path | Git | Processes> {
  const processes = yield* Processes;
  const git = yield* Git;
  switch (op.op) {
    case "exec":
      return yield* processes.exec({ ...op, stdin: input.byteLength > 0 ? input : undefined }, onOutput);
    case "spawn":
      return yield* processes.start(op);
    case "kill":
      return yield* processes.kill(op.pid, op.graceMs);
    case "stat":
      return yield* statAll(op.paths);
    case "read":
      return yield* readSlice(op, (data) => onOutput(undefined, data));
    case "write":
      return yield* writeSlice(op, input);
    case "list":
      return yield* listFolder(op.path);
    case "remove":
      return yield* removePath(op);
    case "mkdir":
      return yield* makeFolder(op.path);
    case "prepareWorktree":
      return yield* git.prepareWorktree(op, folders);
    case "removeWorktree":
      return yield* git.removeWorktree(op.home);
    default:
      return yield* new DockFailure({
        code: "failed",
        message: "This version of the dock does not know that request. Run the installer again to update it.",
      });
  }
});
