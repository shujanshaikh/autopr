import type { DockFileInfo, DockRequest } from "@autopr/shared/dock-protocol";
import { Context, Effect, FileSystem, Layer, Option, Path, Stream } from "effect";

import { DockFailure, isMissing, platformFailure } from "./errors";
import { DockPaths } from "./paths";

const READ_CHUNK_BYTES = 512 * 1024;
const TYPES: Partial<Record<FileSystem.File.Type, DockFileInfo["type"]>> = { Directory: "directory", SymbolicLink: "symlink" };

export class Files extends Context.Service<Files, {
  readonly stat: (paths: readonly string[]) => Effect.Effect<ReadonlyArray<DockFileInfo | null>, DockFailure>;
  readonly read: (
    request: DockRequest<"read">,
    onOutput: (data: Uint8Array) => Effect.Effect<void>,
  ) => Effect.Effect<{ readonly size: number }, DockFailure>;
  readonly write: (request: DockRequest<"write">, data: Uint8Array) => Effect.Effect<void, DockFailure>;
  readonly list: (path: string) => Effect.Effect<ReadonlyArray<DockFileInfo>, DockFailure>;
  readonly remove: (request: DockRequest<"remove">) => Effect.Effect<void, DockFailure>;
  readonly makeFolder: (path: string) => Effect.Effect<void, DockFailure>;
}>()("@autopr/dock/files/Files") {
  static readonly layer = Layer.effect(Files, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const nativePath = yield* Path.Path;
    const { toNative } = yield* DockPaths;

    const infoOrNull = (path: string) => fs.lstat(toNative(path)).pipe(
      Effect.map((info): DockFileInfo | null => ({
        path,
        type: TYPES[info.type] ?? "file",
        size: Number(info.size),
        modifiedAt: Option.match(info.mtime, { onNone: () => 0, onSome: (time) => time.getTime() }),
      })),
      Effect.catchIf(isMissing, () => Effect.succeed(null)),
    );

    const stat = Effect.fn("Files.stat")(
      (paths: readonly string[]) => Effect.forEach(paths, infoOrNull, { concurrency: 32 }),
      Effect.mapError(platformFailure),
    );

    const read = Effect.fn("Files.read")(function* (
      { path, offset, length }: DockRequest<"read">,
      onOutput: (data: Uint8Array) => Effect.Effect<void>,
    ) {
      const target = toNative(path);
      const info = yield* fs.stat(target);
      if (info.type === "Directory") return yield* new DockFailure({ code: "failed", message: `${path} is a folder.` });
      const size = Number(info.size);
      const bytesToRead = Math.min(length, size - offset);
      if (bytesToRead > 0) {
        yield* Stream.runForEach(fs.stream(target, { offset, bytesToRead, chunkSize: READ_CHUNK_BYTES }), onOutput);
      }
      return { size };
    }, Effect.catchTag("PlatformError", (error) => platformFailure(error)));

    const write = Effect.fn("Files.write")(function* ({ path, append, mode }: DockRequest<"write">, data: Uint8Array) {
      const target = toNative(path);
      if (append) return yield* fs.writeFile(target, data, { flag: "a" });
      yield* fs.makeDirectory(nativePath.dirname(target), { recursive: true });
      yield* fs.writeFile(target, data, { mode });
      if (mode !== undefined) yield* fs.chmod(target, mode);
    }, Effect.mapError(platformFailure));

    const list = Effect.fn("Files.list")(function* (path: string) {
      const names = yield* Effect.mapError(fs.readDirectory(toNative(path)), platformFailure);
      const entries = yield* stat(names.map((name) => path === "/" ? `/${name}` : `${path}/${name}`));
      return entries.filter((entry) => entry !== null);
    });

    const remove = Effect.fn("Files.remove")(function* ({ path, recursive }: DockRequest<"remove">) {
      const target = toNative(path);
      const isFolder = (yield* fs.lstat(target)).type === "Directory";
      if (isFolder && !recursive && (yield* fs.readDirectory(target)).length > 0) {
        return yield* new DockFailure({ code: "failed", message: `${path} is not empty.` });
      }
      yield* fs.remove(target, { recursive: isFolder });
    }, Effect.catchTag("PlatformError", (error) => platformFailure(error)));

    const makeFolder = Effect.fn("Files.makeFolder")(
      (path: string) => fs.makeDirectory(toNative(path), { recursive: true }),
      Effect.mapError(platformFailure),
    );

    return Files.of({ stat, read, write, list, remove, makeFolder });
  }));
}
