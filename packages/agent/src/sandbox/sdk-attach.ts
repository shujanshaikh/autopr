import { SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect } from "effect";

import {
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxTimeout,
  errorMessage,
  type SandboxErrorReason,
} from "./errors";
import { bashCommand } from "./shell";

export function sdkReason(cause: unknown): SandboxErrorReason {
  const message = errorMessage(cause);
  if (cause instanceof SdkError) {
    if (cause.code === "not_found") return new SandboxNotFound({ message, cause });
    if (cause.code === "quota") return new SandboxRateLimited({ message, cause });
    if (cause.code === "timeout") return new SandboxTimeout({ message, cause });
  }
  return new SandboxProviderFailure({ message, cause });
}

export function sdkCall<A>(sandboxId: string | undefined, operation: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({
    try: async (signal) => await operation(signal),
    catch: (cause) => new SandboxError({ sandboxId, reason: sdkReason(cause) }),
  });
}

export function bashProvider(base: Provider): Provider {
  const provider: Provider = { ...base, commandShell: "bash" };
  const exec = base.exec.bind(base);
  provider.exec = (id, input) => exec(id, { ...input, command: bashCommand(input.command) });
  const startProcess = base.startProcess?.bind(base);
  if (startProcess) provider.startProcess = (id, input) => startProcess(id, { ...input, command: bashCommand(input.command) });
  return provider;
}
