import { homedir, tmpdir } from "node:os";
import { posix } from "node:path";

import { Config, Context, Effect, Layer, Path } from "effect";

export const WINDOWS = process.platform === "win32";

export class DockPaths extends Context.Service<DockPaths, {
  readonly root: string;
  readonly worktrees: string;
  readonly repositories: string;
  readonly state: string;
}>()("@autopr/dock/paths/DockPaths") {
  static readonly layer = Layer.effect(DockPaths, Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = yield* Config.String("AUTOPR_DOCK_DIR").pipe(Config.withDefault(path.join(homedir(), ".autopr")));
    return DockPaths.of({
      root,
      worktrees: path.join(root, "worktrees"),
      repositories: path.join(root, "repos"),
      state: path.join(root, "dock.json"),
    });
  }));
}

export function windowsPath(path: string, temp = tmpdir(), home = homedir()) {
  const drive = /^\/([A-Za-z])(\/.*)?$/.exec(path);
  if (drive) return `${drive[1]!.toUpperCase()}:${(drive[2] ?? "/").replaceAll("/", "\\")}`;
  if (path === "/tmp" || path.startsWith("/tmp/")) return `${temp}${path.slice("/tmp".length).replaceAll("/", "\\")}`;
  return path === "/" ? home : path.replaceAll("/", "\\");
}

export function posixPath(path: string) {
  const drive = /^([A-Za-z]):[\\/]*(.*)$/.exec(path);
  return drive ? posix.join(`/${drive[1]!.toLowerCase()}`, drive[2]!.replaceAll("\\", "/")) : path.replaceAll("\\", "/");
}

export const toNative = (path: string) => WINDOWS ? windowsPath(path) : path;
export const fromNative = (path: string) => WINDOWS ? posixPath(path) : path;
