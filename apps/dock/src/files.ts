import type { DockFileInfo, DockOps } from "@autopr/shared/dock";
import { Effect, FileSystem, Option, Path, Stream } from "effect";

import { DockFailure, isMissing, platformFailure } from "./errors";
import { toNative } from "./paths";

const READ_CHUNK_BYTES = 512 * 1024;
const TYPES: Partial<Record<FileSystem.File.Type, DockFileInfo["type"]>> = { Directory: "directory", SymbolicLink: "symlink" };

const infoOrNull = (path: string) => FileSystem.FileSystem.use((fs) => fs.lstat(toNative(path))).pipe(
  Effect.map((info): DockFileInfo | null => ({
    path,
    type: TYPES[info.type] ?? "file",
    size: Number(info.size),
    modifiedAt: Option.match(info.mtime, { onNone: () => 0, onSome: (time) => time.getTime() }),
  })),
  Effect.catchIf(isMissing, () => Effect.succeed(null)),
);

export const statAll = Effect.fn("statAll")(
  (paths: readonly string[]) => Effect.forEach(paths, infoOrNull, { concurrency: 32 }),
  Effect.mapError(platformFailure),
);

export const readSlice = Effect.fn("readSlice")(function* (
  { path, offset, length }: DockOps["read"]["input"],
  onOutput: (data: Uint8Array) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const target = toNative(path);
  const info = yield* Effect.mapError(fs.stat(target), platformFailure);
  if (info.type === "Directory") return yield* new DockFailure({ code: "failed", message: `${path} is a folder.` });
  const size = Number(info.size);
  const bytesToRead = Math.min(length, size - offset);
  if (bytesToRead > 0) {
    yield* Stream.runForEach(fs.stream(target, { offset, bytesToRead, chunkSize: READ_CHUNK_BYTES }), onOutput)
      .pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(platformFailure(error))));
  }
  return { size };
});

export const writeSlice = Effect.fn("writeSlice")(function* ({ path, append, mode }: DockOps["write"]["input"], data: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const target = toNative(path);
  if (append) return yield* fs.writeFile(target, data, { flag: "a" });
  yield* fs.makeDirectory((yield* Path.Path).dirname(target), { recursive: true });
  yield* fs.writeFile(target, data, mode === undefined ? {} : { mode });
  if (mode !== undefined) yield* fs.chmod(target, mode);
}, Effect.mapError(platformFailure));

export const listFolder = Effect.fn("listFolder")(function* (path: string) {
  const names = yield* Effect.mapError(FileSystem.FileSystem.use((fs) => fs.readDirectory(toNative(path))), platformFailure);
  const entries = yield* statAll(names.map((name) => path === "/" ? `/${name}` : `${path}/${name}`));
  return entries.filter((entry) => entry !== null);
});

export const removePath = Effect.fn("removePath")(function* ({ path, recursive }: DockOps["remove"]["input"]) {
  const fs = yield* FileSystem.FileSystem;
  const target = toNative(path);
  const folder = (yield* Effect.mapError(fs.lstat(target), platformFailure)).type === "Directory";
  if (folder && !recursive && (yield* Effect.mapError(fs.readDirectory(target), platformFailure)).length > 0) {
    return yield* new DockFailure({ code: "failed", message: `${path} is not empty.` });
  }
  yield* Effect.mapError(fs.remove(target, { recursive: folder }), platformFailure);
});

export const makeFolder = Effect.fn("makeFolder")(
  (path: string) => FileSystem.FileSystem.use((fs) => fs.makeDirectory(toNative(path), { recursive: true })),
  Effect.mapError(platformFailure),
);
