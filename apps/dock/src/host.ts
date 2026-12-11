import { statfs } from "node:fs/promises";
import { homedir, hostname, release, tmpdir } from "node:os";

import { Context, Effect, Layer } from "effect";

import { DockFailure, hasCode } from "./errors";

export class Host extends Context.Service<Host, {
  readonly platform: string;
  readonly arch: string;
  readonly release: string;
  readonly hostname: string;
  readonly homeFolder: string;
  readonly tempFolder: string;
  readonly processId: number;
  readonly isWindows: boolean;
  readonly isRoot: boolean;
  readonly freeBytes: (path: string) => Effect.Effect<number, DockFailure>;
  readonly groupAlive: (pid: number) => Effect.Effect<boolean>;
  readonly terminalClosed: Effect.Effect<void>;
}>()("@autopr/dock/host/Host") {
  static readonly layer = Layer.sync(Host, () => {
    const isWindows = process.platform === "win32";

    const freeBytes = Effect.fn("Host.freeBytes")(function* (path: string) {
      const space = yield* Effect.tryPromise({
        try: () => statfs(path),
        catch: () => new DockFailure({ code: "failed", message: "Could not read the free disk space on this device." }),
      });
      return space.bavail * space.bsize;
    });

    const groupAlive = (pid: number) => Effect.try(() => process.kill(isWindows ? pid : -pid, 0)).pipe(
      Effect.catch(({ cause }) => Effect.succeed(hasCode(cause, "EPERM"))),
    );

    const terminalClosed = Effect.callback<void>((resume) => {
      const closed = () => resume(Effect.void);
      process.once("SIGHUP", closed);
      return Effect.sync(() => process.removeListener("SIGHUP", closed));
    });

    return Host.of({
      platform: process.platform,
      arch: process.arch,
      release: release(),
      hostname: hostname(),
      homeFolder: homedir(),
      tempFolder: tmpdir(),
      processId: process.pid,
      isWindows,
      isRoot: process.getuid?.() === 0,
      freeBytes,
      groupAlive,
      terminalClosed,
    });
  });
}
