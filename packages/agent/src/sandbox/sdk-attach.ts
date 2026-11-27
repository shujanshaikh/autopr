import { connectSandbox, SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import type { FileInfo, Provider } from "@opencoredev/sandbox-sdk/provider";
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
import type { SdkSandboxHandle } from "./handle";
import type { SandboxProvider } from "./repo-path";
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

export function sdkCall<A>(provider: SandboxProvider, sandboxId: string | undefined, operation: () => PromiseLike<A>) {
  return Effect.tryPromise({
    try: async () => await operation(),
    catch: (cause) => new SandboxError({ provider, sandboxId, reason: sdkReason(cause) }),
  });
}

export function cacheDirectoryStats(provider: Provider): Provider {
  const directories = new Map<string, Promise<FileInfo>>();
  const files = provider.files;
  return {
    ...provider,
    files: {
      ...files,
      stat: (id, path) => {
        const key = `${id}\0${path}`;
        const cached = directories.get(key);
        if (cached) return cached;
        const pending = files.stat(id, path);
        directories.set(key, pending);
        pending.then(
          (info) => info.type === "directory" || directories.delete(key),
          () => directories.delete(key),
        );
        return pending;
      },
      remove: (id, path, options) => {
        directories.clear();
        return files.remove(id, path, options);
      },
    },
  };
}

export function attachNativeSandbox(
  provider: SandboxProvider,
  base: Provider,
  sandboxId: string,
  options: {
    user?: string;
    environment?: () => Promise<Record<string, string> | undefined>;
    files?: Partial<Pick<Provider["files"], "write" | "mkdir">>;
  } = {},
): Effect.Effect<SdkSandboxHandle, SandboxError> {
  return sdkCall(provider, sandboxId, () => {
    base.destroy = async () => {};
    const native: Provider = { ...base, commandShell: "bash", files: { ...base.files, ...options.files } };
    const prepare = async <T extends { command: string; env: Record<string, string> }>(input: T): Promise<T> => ({
      ...input,
      command: bashCommand(input.command, options.user),
      env: options.environment ? { ...await options.environment(), ...input.env } : input.env,
    });
    const exec = base.exec.bind(base);
    native.exec = async (id, input) => exec(id, await prepare(input));
    const startProcess = base.startProcess?.bind(base);
    if (startProcess) native.startProcess = async (id, input) => startProcess(id, await prepare(input));
    return connectSandbox(cacheDirectoryStats(native), sandboxId, { recoverSecrets: false });
  });
}
