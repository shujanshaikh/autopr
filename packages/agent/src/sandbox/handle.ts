import type { Capability, Sandbox as SdkSandbox } from "@opencoredev/sandbox-sdk";
import type { Effect, Option } from "effect";

import type { SandboxError } from "./errors";
import type { SandboxCommandResult } from "./execute";
import type { SandboxProvider } from "./repo-path";

export interface SandboxTarget {
  readonly provider: SandboxProvider;
  readonly sandboxId: string;
}

export interface CreateSandboxOptions {
  provider: SandboxProvider;
  sandboxId?: string;
  name?: string;
  labels?: Record<string, string>;
  snapshot?: string;
  autoDeleteMinutes?: number;
  inheritEnvFrom?: string;
}

export type NewSandboxOptions = Omit<CreateSandboxOptions, "sandboxId">;

export interface SandboxSessionOptions {
  provider: SandboxProvider;
  cacheKey?: string;
  sandboxId?: string;
  workDir: string;
}

export type SandboxRuntimeStatus = "started" | "stopped" | "archived" | "unknown";

export interface SandboxStatus {
  readonly status: SandboxRuntimeStatus;
  readonly rawState?: string;
}

export interface DesktopProcessStatus {
  readonly running?: boolean;
  readonly status?: string;
}

export interface ComputerUseApi {
  readonly start: Effect.Effect<void, SandboxError>;
  readonly status: Effect.Effect<string | undefined, SandboxError>;
  readonly processStatus?: (processName: string) => Effect.Effect<DesktopProcessStatus, SandboxError>;
  readonly restartProcess?: (processName: string) => Effect.Effect<void, SandboxError>;
  readonly processLogs?: (processName: string) => Effect.Effect<string | undefined, SandboxError>;
  readonly processErrors?: (processName: string) => Effect.Effect<string | undefined, SandboxError>;
}

export interface SandboxRecordings {
  start(label?: string): Effect.Effect<unknown, SandboxError>;
  stop(recordingId: string): Effect.Effect<unknown, SandboxError>;
  get(recordingId: string): Effect.Effect<unknown, SandboxError>;
  readonly list: Effect.Effect<ReadonlyArray<unknown>, SandboxError>;
}

export interface SandboxDesktop {
  readonly computerUse: ComputerUseApi;
  readonly recordings: SandboxRecordings;
  previewUrl(port: number, expiresInSeconds: number): Effect.Effect<string, SandboxError>;
  readonly refreshActivity: Effect.Effect<void, SandboxError>;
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
  readonly provider: SandboxProvider;
  readonly id: string;
  readonly name: string | undefined;
  readonly snapshot: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly desktop: SandboxDesktop | undefined;
  readonly nativeShell: NativeShell;
  readonly keepAlive: Effect.Effect<void, SandboxError>;
  readonly attach: Effect.Effect<SdkSandboxHandle, SandboxError>;
}

export type SdkSandboxHandle = SdkSandbox<unknown, Capability>;

export interface SandboxSession {
  readonly provider: SandboxProvider;
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
  readonly workDir: string;
}

export interface SandboxDriver {
  create(options: NewSandboxOptions): Effect.Effect<SandboxHandle, SandboxError>;
  fork?(target: SandboxTarget): Effect.Effect<Option.Option<SandboxHandle>, SandboxError>;
  snapshotCapable(provider: SandboxProvider): Effect.Effect<boolean>;
  beforeSnapshot?(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  deleteSnapshot(provider: SandboxProvider, snapshotId: string): Effect.Effect<void, SandboxError>;
  start(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  stop(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  status(target: SandboxTarget): Effect.Effect<SandboxStatus, SandboxError>;
  inspect(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  delete(target: SandboxTarget): Effect.Effect<void, SandboxError>;
}
