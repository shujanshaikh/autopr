import { posix, win32 } from "node:path";

import type { LocalHost } from "./host";

type Place = Pick<LocalHost, "platform" | "home">;

export function localPath({ platform, home }: Place, workDir: string, path = ".") {
  const paths = platform === "win32" ? win32 : posix;
  if (platform !== "win32") return path === "~" || path.startsWith("~/") ? paths.join(home, path.slice(1)) : paths.resolve(workDir, path);
  const drive = /^\/([A-Za-z])(?=\/|$)/.exec(path);
  const native = drive ? `${drive[1]!.toUpperCase()}:${path.slice(2) || "/"}` : path;
  const full = native === "~" || /^~[\\/]/.test(native) ? paths.join(home, native.slice(1)) : paths.resolve(workDir, native);
  return full.replaceAll("\\", "/");
}

export function isInside({ platform }: Pick<LocalHost, "platform">, folder: string, path: string) {
  const paths = platform === "win32" ? win32 : posix;
  const between = paths.relative(folder, path);
  return between === "" || (!paths.isAbsolute(between) && between !== ".." && !/^\.\.[\\/]/.test(between));
}
