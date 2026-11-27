import type { Sandbox as NativeDaytonaSandbox } from "@daytona/sdk";
import type { Capability, Sandbox as SdkSandbox } from "@opencoredev/sandbox-sdk";
import type { Effect } from "effect";

import type { SandboxError } from "./errors";
import type { E2BSandboxRuntime } from "./e2b";
import type { SandboxProvider } from "./repo-path";
import type { SdkSandboxRuntime } from "./sdk-runtime";

/** One sandbox at one provider. */
export interface SandboxTarget {
  readonly provider: SandboxProvider;
  readonly sandboxId: string;
}

/** createSandbox starts `sandboxId`, or creates a sandbox with this name and labels. */
export interface CreateSandboxOptions {
  provider: SandboxProvider;
  sandboxId?: string;
  name?: string;
  labels?: Record<string, string>;
}

/** A sandbox and the directory a run works in. Sessions with one `cacheKey` share a connection. */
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

/** One supervised desktop process, as the provider reports it. */
export interface DesktopProcessStatus {
  readonly running?: boolean;
  readonly status?: string;
}

/**
 * A sandbox desktop's process supervisor. Providers without per-process
 * control leave those operations out.
 */
export interface ComputerUseApi {
  readonly start: Effect.Effect<void, SandboxError>;
  /** The desktop's aggregate state, lowercased, when the provider reports one. */
  readonly status: Effect.Effect<string | undefined, SandboxError>;
  readonly processStatus?: (processName: string) => Effect.Effect<DesktopProcessStatus, SandboxError>;
  readonly restartProcess?: (processName: string) => Effect.Effect<void, SandboxError>;
  readonly processLogs?: (processName: string) => Effect.Effect<string | undefined, SandboxError>;
  readonly processErrors?: (processName: string) => Effect.Effect<string | undefined, SandboxError>;
}

/** Screen recordings, as the provider reports them. */
export interface SandboxRecordings {
  start(label?: string): Effect.Effect<unknown, SandboxError>;
  stop(recordingId: string): Effect.Effect<unknown, SandboxError>;
  get(recordingId: string): Effect.Effect<unknown, SandboxError>;
  readonly list: Effect.Effect<ReadonlyArray<unknown>, SandboxError>;
}

/** A sandbox's Linux desktop, previews, and recordings. Only Daytona and E2B have one. */
export interface SandboxDesktop {
  readonly computerUse: ComputerUseApi;
  readonly recordings: SandboxRecordings;
  /** A URL that reaches `port` inside the sandbox until it expires. */
  previewUrl(port: number, expiresInSeconds: number): Effect.Effect<string, SandboxError>;
  /** Restarts the provider's inactivity timer. */
  readonly refreshActivity: Effect.Effect<void, SandboxError>;
}

/** Provider-only lifecycle, desktop, and interactive session operations, for the Promise API. */
export type SandboxRuntime = NativeDaytonaSandbox | E2BSandboxRuntime | SdkSandboxRuntime;
/** Runtimes with a desktop, previews, and recordings. */
export type NativeSandboxRuntime = NativeDaytonaSandbox | E2BSandboxRuntime;

/** A started or inspected sandbox. */
export interface SandboxHandle {
  readonly provider: SandboxProvider;
  readonly id: string;
  readonly name: string | undefined;
  readonly snapshot: string | undefined;
  readonly desktop: SandboxDesktop | undefined;
  /** The provider object the deprecated Promise API hands out. */
  readonly runtime: SandboxRuntime;
}

/** Sandbox SDK's handle: commands, files, processes, and git, all in Bash. */
export type SdkSandboxHandle = SdkSandbox<unknown, Capability>;

/** A connected sandbox and the directory a run works in. */
export interface SandboxSession {
  readonly provider: SandboxProvider;
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
  readonly workDir: string;
}

/**
 * What every provider implements. `create` and `start` return a running
 * sandbox; `inspect` returns one only when it is already running.
 */
export interface SandboxDriver {
  create(options: { provider: SandboxProvider; name?: string; labels?: Record<string, string> }): Effect.Effect<SandboxHandle, SandboxError>;
  start(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  stop(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  status(target: SandboxTarget): Effect.Effect<SandboxStatus, SandboxError>;
  inspect(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  delete(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  /** Attaches Sandbox SDK to a running sandbox. */
  attach(sandbox: SandboxHandle): Effect.Effect<SdkSandboxHandle, SandboxError>;
}
