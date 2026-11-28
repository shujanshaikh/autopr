import { ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { SandboxError, SandboxRefused } from "../sandbox/errors";
import type { NativeShell, SandboxHandle, SandboxSession, SdkSandboxHandle } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";

export const testConfig = (env: Record<string, string> = {}) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));

const unsupported = (operation: string) =>
  Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

export function fakeHandle(options: {
  id?: string;
  name?: string;
  labels?: Record<string, string>;
  nativeShell?: NativeShell;
  keepAlive?: Effect.Effect<void, SandboxError>;
  attach?: Effect.Effect<SdkSandboxHandle, SandboxError>;
} = {}): SandboxHandle {
  return {
    id: options.id ?? "sandbox-1",
    name: options.name,
    labels: options.labels ?? {},
    nativeShell: options.nativeShell ?? {
      exec: () => unsupported("exec"),
      writeFile: () => unsupported("writeFile"),
      removeDirectory: () => unsupported("removeDirectory"),
    },
    keepAlive: options.keepAlive ?? Effect.void,
    attach: options.attach ?? unsupported("attach"),
  };
}

export function fakeSession(sdk: Partial<SdkSandboxHandle>, options: {
  workDir?: string;
  handle?: SandboxHandle;
} = {}): SandboxSession {
  return { sandbox: options.handle ?? fakeHandle(), sdk: sdk as SdkSandboxHandle, workDir: options.workDir ?? "/workspace/repo" };
}

export function sandboxesWithSession(
  session: SandboxSession | Effect.Effect<SandboxSession, SandboxError>,
  overrides: Partial<Sandboxes["Service"]> = {},
) {
  const resolve: Effect.Effect<SandboxSession, SandboxError> = Effect.isEffect(session)
    ? session as Effect.Effect<SandboxSession, SandboxError>
    : Effect.succeed(session);
  return Layer.succeed(Sandboxes, Sandboxes.of({
    create: () => unsupported("create"),
    fork: () => unsupported("fork"),
    snapshot: () => unsupported("snapshot"),
    deleteSnapshot: () => unsupported("deleteSnapshot"),
    start: () => unsupported("start"),
    stop: () => unsupported("stop"),
    status: () => unsupported("status"),
    inspect: () => unsupported("inspect"),
    delete: () => unsupported("delete"),
    connect: () => unsupported("connect"),
    session: () => resolve,
    desktopUrl: () => unsupported("desktopUrl"),
    hostPort: () => unsupported("hostPort"),
    usage: () => unsupported("usage"),
    ...overrides,
  }));
}

export const flush = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).pipe(
  Effect.repeat({ times: 3 }),
);

export const advance = (millis: number, step = 1_000) => Effect.gen(function* () {
  yield* flush;
  for (let elapsed = 0; elapsed < millis; elapsed += step) {
    yield* TestClock.adjust(Math.min(step, millis - elapsed));
    yield* flush;
  }
});
