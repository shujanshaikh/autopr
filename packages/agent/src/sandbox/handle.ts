import type { Capability, Sandbox as SdkSandbox } from "@opencoredev/sandbox-sdk";
import type { Effect } from "effect";

import type { SandboxError } from "./errors";
import type { SandboxCommandResult } from "./execute";

export interface CreateSandboxOptions {
  sandboxId?: string;
  name?: string;
  labels?: Record<string, string>;
  snapshot?: string;
}

export type NewSandboxOptions = Omit<CreateSandboxOptions, "sandboxId">;

export interface SandboxSessionOptions {
  cacheKey?: string;
  sandboxId?: string;
  workDir: string;
}

export type SandboxRuntimeStatus = "started" | "stopped" | "unknown";

export interface SandboxStatus {
  readonly status: SandboxRuntimeStatus;
  readonly rawState?: string;
}

export interface SandboxUsage {
  readonly seconds: number;
  readonly dollars: number;
  readonly running: boolean;
}

export interface NativeShell {
  exec(
    command: string,
    options?: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number },
  ): Effect.Effect<SandboxCommandResult, SandboxError>;
  writeFile(path: string, contents: string): Effect.Effect<void, SandboxError>;
  removeDirectory(path: string): Effect.Effect<void, SandboxError>;
}

export interface SandboxHandle {
  readonly id: string;
  readonly name: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly nativeShell: NativeShell;
  readonly keepAlive: Effect.Effect<void, SandboxError>;
  readonly attach: Effect.Effect<SdkSandboxHandle, SandboxError>;
}

export type SdkSandboxHandle = SdkSandbox<unknown, Capability>;

export interface SandboxSession {
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
  readonly workDir: string;
}
