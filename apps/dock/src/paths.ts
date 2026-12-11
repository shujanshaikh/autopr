import { Config, Context, Effect, Layer, Path, String } from "effect";

import { Host } from "./host";

export function windowsPath(path: string, folders: { readonly temp: string; readonly home: string }) {
  const drive = /^\/([A-Za-z])(\/.*)?$/.exec(path);
  if (drive) return `${drive[1]!.toUpperCase()}:${(drive[2] ?? "/").replaceAll("/", "\\")}`;
  if (path === "/tmp" || path.startsWith("/tmp/")) return `${folders.temp}${path.slice("/tmp".length).replaceAll("/", "\\")}`;
  return path === "/" ? folders.home : path.replaceAll("/", "\\");
}

export function posixPath(path: string) {
  const drive = /^([A-Za-z]):(.*)$/.exec(path);
  if (!drive) return path.replaceAll("\\", "/");
  return `/${[drive[1]!.toLowerCase(), ...drive[2]!.split(/[\\/]+/)].filter(String.isNonEmpty).join("/")}`;
}

export class DockPaths extends Context.Service<DockPaths, {
  readonly root: string;
  readonly worktrees: string;
  readonly repositories: string;
  readonly state: string;
  readonly toNative: (path: string) => string;
  readonly fromNative: (path: string) => string;
}>()("@autopr/dock/paths/DockPaths") {
  static readonly layer = Layer.effect(DockPaths, Effect.gen(function* () {
    const path = yield* Path.Path;
    const { homeFolder, isWindows, tempFolder } = yield* Host;
    const root = yield* Config.String("AUTOPR_DOCK_DIR").pipe(Config.withDefault(path.join(homeFolder, ".autopr")));
    return DockPaths.of({
      root,
      worktrees: path.join(root, "worktrees"),
      repositories: path.join(root, "repos"),
      state: path.join(root, "dock.json"),
      toNative: (file) => isWindows ? windowsPath(file, { temp: tempFolder, home: homeFolder }) : file,
      fromNative: (file) => isWindows ? posixPath(file) : file,
    });
  }));
}
