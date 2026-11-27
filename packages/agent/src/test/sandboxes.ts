import { ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { SandboxError, SandboxRefused } from "../sandbox/errors";
import type {
  NativeShell,
  SandboxDesktop,
  SandboxDriver,
  SandboxHandle,
  SandboxSession,
  SdkSandboxHandle,
} from "../sandbox/handle";
import type { SandboxProvider } from "../sandbox/repo-path";
import { Sandboxes } from "../sandbox/sandboxes";

/** Reads `env` instead of the process environment. */
export const testConfig = (env: Record<string, string> = {}) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));

const unsupported = (operation: string) =>
  Effect.fail(new SandboxError({ provider: "test", reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

/** A driver whose every operation fails, with `overrides` on top. */
export function fakeDriver(overrides: Partial<SandboxDriver> = {}): SandboxDriver {
  return {
    create: () => unsupported("create"),
    start: () => unsupported("start"),
    stop: () => unsupported("stop"),
    status: () => unsupported("status"),
    inspect: () => unsupported("inspect"),
    delete: () => unsupported("delete"),
    ...overrides,
  };
}

/** A started sandbox handle for tests. */
export function fakeHandle(options: {
  id?: string;
  provider?: SandboxProvider;
  name?: string;
  snapshot?: string;
  desktop?: SandboxDesktop;
  labels?: Record<string, string>;
  nativeShell?: NativeShell;
  attach?: Effect.Effect<SdkSandboxHandle, SandboxError>;
} = {}): SandboxHandle {
  return {
    provider: options.provider ?? "daytona",
    id: options.id ?? "sandbox-1",
    name: options.name,
    snapshot: options.snapshot,
    labels: options.labels ?? {},
    desktop: options.desktop,
    nativeShell: options.nativeShell ?? {
      exec: () => unsupported("exec"),
      writeFile: () => unsupported("writeFile"),
      removeDirectory: () => unsupported("removeDirectory"),
    },
    attach: options.attach ?? unsupported("attach"),
  };
}

/** A session on `sdk` (often Sandbox SDK's memory provider) in `workDir`. */
export function fakeSession(sdk: Partial<SdkSandboxHandle>, options: {
  workDir?: string;
  handle?: SandboxHandle;
} = {}): SandboxSession {
  const sandbox = options.handle ?? fakeHandle();
  return { provider: sandbox.provider, sandbox, sdk: sdk as SdkSandboxHandle, workDir: options.workDir ?? "/workspace/repo" };
}

/** `Sandboxes` serving `session` for every session request, and failing anything else. */
export function sandboxesWithSession(session: SandboxSession | Effect.Effect<SandboxSession, SandboxError>) {
  const resolve: Effect.Effect<SandboxSession, SandboxError> = Effect.isEffect(session)
    ? session as Effect.Effect<SandboxSession, SandboxError>
    : Effect.succeed(session);
  return Layer.succeed(Sandboxes, Sandboxes.of({
    create: () => unsupported("create"),
    start: () => unsupported("start"),
    stop: () => unsupported("stop"),
    status: () => unsupported("status"),
    inspect: () => unsupported("inspect"),
    delete: () => unsupported("delete"),
    connect: () => unsupported("connect"),
    session: () => resolve,
  }));
}

/** Lets promise-backed fakes settle, so their fibers reach their next sleep before the test clock moves. */
export const flush = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).pipe(
  Effect.repeat({ times: 3 }),
);

/** Moves the test clock `millis` forward in `step` increments, flushing after each. */
export const advance = (millis: number, step = 1_000) => Effect.gen(function* () {
  yield* flush;
  for (let elapsed = 0; elapsed < millis; elapsed += step) {
    yield* TestClock.adjust(Math.min(step, millis - elapsed));
    yield* flush;
  }
});
