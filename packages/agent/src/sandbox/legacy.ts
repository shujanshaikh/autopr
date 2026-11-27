/**
 * The Promise API the backend and web call today. Each function is a thin
 * adapter over the Effect services; their PRs switch to the services and the
 * last one deletes this module.
 */
import { sandboxProviderLabel } from "@autopr/config/sandbox-providers";
import { Daytona, type Sandbox as NativeDaytonaSandbox } from "@daytona/sdk";
import type { SandboxInfo as E2BSandboxInfo } from "e2b";
import { Effect, Layer, ManagedRuntime, Option } from "effect";

import { ComputerUse, type ComputerUseLifecycle, fromPromiseComputerUse } from "./computer-use";
import { E2BSandboxes, E2BSandboxRuntime } from "./e2b";
import { errorMessage, legacySandboxFailure, SandboxError, SandboxProviderFailure } from "./errors";
import type { CreateSandboxOptions, NativeSandboxRuntime, SandboxRuntime, SandboxSessionOptions, SdkSandboxHandle } from "./handle";
import type { SandboxProvider } from "./repo-path";
import { SandboxLayer } from "./layer";
import { Sandboxes } from "./sandboxes";
import { SdkSandboxRuntime } from "./sdk-runtime";

/** Shared by every deprecated runtime, so they build each service once. */
export const legacyMemoMap = Layer.makeMemoMapUnsafe();

const runtime = ManagedRuntime.make(SandboxLayer, { memoMap: legacyMemoMap });

/** Runs `effect` for a Promise caller, rejecting with what that caller has always seen. */
function run<A, E>(effect: Effect.Effect<A, E, Sandboxes | E2BSandboxes | ComputerUse>): Promise<A> {
  return runtime.runPromise(effect.pipe(Effect.mapError(legacySandboxFailure)));
}

/** @deprecated The SDK owns commands, files and git; runtime holds Autopr's provider extensions. Use `SandboxConnection`. */
export type SandboxAdapter = SdkSandboxHandle & { runtime: SandboxRuntime };

/** @deprecated Use `SandboxSession`. */
export interface SandboxContext {
  sandbox: SandboxAdapter;
  provider: SandboxProvider;
  workDir: string;
}

const target = (sandboxId: string, provider: SandboxProvider) => ({ sandboxId, provider });

/** @deprecated Use `Sandboxes.connect`. */
export function createSandbox(options: CreateSandboxOptions): Promise<SandboxAdapter> {
  return run(Sandboxes.use((sandboxes) => sandboxes.connect(options)).pipe(
    Effect.map(({ sandbox, sdk }) => Object.assign(sdk, { runtime: sandbox.runtime })),
  ));
}

/** @deprecated Use `Sandboxes.session`. */
export function getSandboxContext(options: SandboxSessionOptions): Promise<SandboxContext> {
  return run(Sandboxes.use((sandboxes) => sandboxes.session(options)).pipe(
    Effect.map((session) => ({
      sandbox: Object.assign(session.sdk, { runtime: session.sandbox.runtime }),
      provider: session.provider,
      workDir: session.workDir,
    })),
  ));
}

/** @deprecated Use `Sandboxes.start`. */
export function startSandbox(sandboxId: string, provider: SandboxProvider): Promise<SandboxRuntime> {
  return run(Sandboxes.use((sandboxes) => sandboxes.start(target(sandboxId, provider))).pipe(
    Effect.map((sandbox) => sandbox.runtime),
  ));
}

/** @deprecated Use `Sandboxes.stop`. */
export function stopSandbox(sandboxId: string, provider: SandboxProvider): Promise<void> {
  return run(Sandboxes.use((sandboxes) => sandboxes.stop(target(sandboxId, provider))));
}

/** @deprecated Use `Sandboxes.status`. */
export function getSandboxStatus(sandboxId: string, provider: SandboxProvider) {
  return run(Sandboxes.use((sandboxes) => sandboxes.status(target(sandboxId, provider))));
}

/** @deprecated Use `Sandboxes.inspect`, which fails with `SandboxRuntimeNotStartedError` for a stopped sandbox. */
export function getSandboxWithoutStarting(sandboxId: string, provider: SandboxProvider): Promise<SandboxRuntime> {
  return run(Sandboxes.use((sandboxes) => sandboxes.inspect(target(sandboxId, provider))).pipe(
    Effect.map((sandbox) => sandbox.runtime),
  ));
}

/** @deprecated Use `Sandboxes.delete`. */
export function deleteSandbox(sandboxId: string, provider: SandboxProvider): Promise<void> {
  return run(Sandboxes.use((sandboxes) => sandboxes.delete(target(sandboxId, provider))));
}

/** @deprecated Use `Sandboxes.start` with the Daytona provider. */
export function ensureDaytonaSandboxStarted(sandboxId: string): Promise<NativeDaytonaSandbox> {
  return startSandbox(sandboxId, "daytona") as Promise<NativeDaytonaSandbox>;
}

/** @deprecated Use `Sandboxes.start` with the E2B provider. */
export function connectE2BSandbox(sandboxId: string): Promise<E2BSandboxRuntime> {
  return startSandbox(sandboxId, "e2b") as Promise<E2BSandboxRuntime>;
}

/** @deprecated Use `E2BSandboxes.info`. Null once the sandbox no longer exists. */
export function getE2BSandboxInfo(sandboxId: string): Promise<E2BSandboxInfo | null> {
  return run(E2BSandboxes.use((e2b) => e2b.info(sandboxId)).pipe(Effect.map(Option.getOrNull)));
}

let daytonaClientCache: { apiKey?: string; apiUrl?: string; client: Daytona } | undefined;

/** @deprecated Use the `DaytonaClient` service. The Daytona API client for the configured key and URL. */
export function daytonaClient() {
  const apiKey = process.env.DAYTONA_API_KEY;
  const apiUrl = process.env.DAYTONA_API_URL;
  if (daytonaClientCache && daytonaClientCache.apiKey === apiKey && daytonaClientCache.apiUrl === apiUrl) {
    return daytonaClientCache.client;
  }
  const client = new Daytona({ apiKey, apiUrl });
  daytonaClientCache = { apiKey, apiUrl, client };
  return client;
}

/** @deprecated Match `SandboxError`'s `SandboxNotFound` reason. Reads a raw provider error's message. */
export function isSandboxNotFoundError(error: unknown) {
  const message = errorMessage(error).toLowerCase();
  return message.includes("not found") || message.includes("404");
}

/** @deprecated Match `SandboxError`'s `SandboxStateChangeInProgress` reason. Reads a raw provider error's message. */
export function isSandboxStateChangeInProgressError(error: unknown) {
  return errorMessage(error).toLowerCase().includes("state change in progress");
}

/** @deprecated Use the handle's `desktop`, which only Daytona and E2B sandboxes have. */
export function requireNativeSandboxRuntime(runtime: SandboxRuntime): NativeSandboxRuntime {
  if (runtime instanceof SdkSandboxRuntime) {
    throw new Error(`${sandboxProviderLabel(runtime.provider)} sandboxes have no desktop.`);
  }
  return runtime;
}

const lifecycleKeys = new WeakMap<object, string>();

/** Readiness is shared per supervisor object, as before. */
function lifecycleKey(lifecycle: object, coordinationKey?: object) {
  const owner = coordinationKey ?? lifecycle;
  const existing = lifecycleKeys.get(owner);
  if (existing) return existing;
  const key = `legacy:${crypto.randomUUID()}`;
  lifecycleKeys.set(owner, key);
  return key;
}

const legacyCall = <A>(operation: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: async () => await operation(),
    catch: (cause) =>
      new SandboxError({ provider: "unknown", reason: new SandboxProviderFailure({ message: errorMessage(cause), cause }) }),
  });

/** @deprecated Use `ComputerUse.ensureReady` with the handle's `desktop.computerUse`. */
export function ensureComputerUseReady(
  computerUse: ComputerUseLifecycle,
  options: { cacheMs?: number; coordinationKey?: object; pollIntervalMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const { coordinationKey, ...rest } = options;
  return run(ComputerUse.use((service) =>
    service.ensureReady(lifecycleKey(computerUse, coordinationKey), fromPromiseComputerUse(computerUse, legacyCall), rest)));
}

/** @deprecated Use `ComputerUse.recoverStream` with the handle's `desktop.computerUse`. */
export function recoverComputerUseStream(
  computerUse: ComputerUseLifecycle,
  options: { pollIntervalMs?: number; timeoutMs?: number; probePort: (port: number) => Promise<boolean> },
): Promise<void> {
  return run(ComputerUse.use((service) =>
    service.recoverStream(lifecycleKey(computerUse), fromPromiseComputerUse(computerUse, legacyCall), {
      ...options,
      probePort: (port) => Effect.tryPromise(() => options.probePort(port)),
    })));
}
