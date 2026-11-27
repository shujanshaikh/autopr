/**
 * The Promise API web still calls. Each function is a thin adapter over the
 * Effect services; web's PR switches to the services and deletes this module.
 */
import { Effect, Layer, ManagedRuntime } from "effect";

import { legacySandboxFailure } from "./errors";
import type { CreateSandboxOptions, SandboxRuntime, SdkSandboxHandle } from "./handle";
import type { SandboxProvider } from "./repo-path";
import { SandboxLayer } from "./layer";
import { Sandboxes } from "./sandboxes";

/** Shared by every deprecated runtime, so they build each service once. */
export const legacyMemoMap = Layer.makeMemoMapUnsafe();

const runtime = ManagedRuntime.make(SandboxLayer, { memoMap: legacyMemoMap });

/** Runs `effect` for a Promise caller, rejecting with what that caller has always seen. */
function run<A, E>(effect: Effect.Effect<A, E, Sandboxes>): Promise<A> {
  return runtime.runPromise(effect.pipe(Effect.mapError(legacySandboxFailure)));
}

/** @deprecated The SDK owns commands, files and git; runtime holds Autopr's provider extensions. Use `SandboxConnection`. */
export type SandboxAdapter = SdkSandboxHandle & { runtime: SandboxRuntime };

const target = (sandboxId: string, provider: SandboxProvider) => ({ sandboxId, provider });

/** @deprecated Use `Sandboxes.connect`. */
export function createSandbox(options: CreateSandboxOptions): Promise<SandboxAdapter> {
  return run(Sandboxes.use((sandboxes) => sandboxes.connect(options)).pipe(
    Effect.map(({ sandbox, sdk }) => Object.assign(sdk, { runtime: sandbox.runtime })),
  ));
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
