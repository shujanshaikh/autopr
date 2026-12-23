import type { Capability, Sandbox as SdkSandbox } from "@opencoredev/sandbox-sdk";
import type { Effect } from "effect";

import type { LocalMachine } from "../local/session";
import type { SandboxError } from "./errors";

export interface CreateSandboxOptions {
  sandboxId?: string;
  name?: string;
  labels?: Record<string, string>;
  snapshot?: string;
}

export interface ForkSandboxOptions {
  labels?: Record<string, string>;
  since?: number;
}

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

export interface SandboxHandle {
  readonly id: string;
  readonly name: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly keepAlive: Effect.Effect<void, SandboxError>;
  readonly attach: Effect.Effect<SdkSandboxHandle, SandboxError>;
}

export type SdkSandboxHandle = SdkSandbox<unknown, Capability>;

export interface SandboxSession {
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
  readonly workDir: string;
  readonly local?: LocalMachine | undefined;
}
