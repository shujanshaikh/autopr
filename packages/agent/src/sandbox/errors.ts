import { Schema } from "effect";

export class SandboxRuntimeNotStartedError extends Schema.TaggedError<SandboxRuntimeNotStartedError>()(
  "SandboxRuntimeNotStartedError",
  { state: Schema.optional(Schema.String) },
) {
  readonly code = "SANDBOX_RUNTIME_NOT_STARTED";

  constructor(state?: string) {
    super({ state });
  }

  override get message() {
    return `The sandbox is not running${this.state ? ` (state: ${this.state})` : ""}.`;
  }
}

export class SandboxNotFound extends Schema.TaggedError<SandboxNotFound>()("SandboxNotFound", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxRateLimited extends Schema.TaggedError<SandboxRateLimited>()("SandboxRateLimited", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxStateChangeInProgress extends Schema.TaggedError<SandboxStateChangeInProgress>()(
  "SandboxStateChangeInProgress",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class SandboxTimeout extends Schema.TaggedError<SandboxTimeout>()("SandboxTimeout", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxRefused extends Schema.TaggedError<SandboxRefused>()("SandboxRefused", {
  message: Schema.String,
}) {}

export class SandboxProviderFailure extends Schema.TaggedError<SandboxProviderFailure>()("SandboxProviderFailure", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const SandboxErrorReason = Schema.Union([
  SandboxNotFound,
  SandboxRateLimited,
  SandboxStateChangeInProgress,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
  SandboxRefused,
  SandboxProviderFailure,
]);
export type SandboxErrorReason = typeof SandboxErrorReason.Type;

export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  provider: Schema.String,
  sandboxId: Schema.optional(Schema.String),
  reason: SandboxErrorReason,
}) {
  override get message() {
    return this.reason.message;
  }
}

export class ComputerUseNotReadyError extends Schema.TaggedError<ComputerUseNotReadyError>()(
  "ComputerUseNotReadyError",
  { message: Schema.String },
) {}

export function underlyingFailure(error: unknown): unknown {
  if (!(error instanceof SandboxError)) return error;
  const reason = error.reason;
  return "cause" in reason && reason.cause !== undefined ? reason.cause : reason;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_DIAGNOSTIC_LENGTH = 400;

export function compactDiagnostic(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let raw: string;
  try {
    raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    raw = String(value);
  }
  const normalized = raw.trim().replace(/\s+/g, " ");
  return normalized.length > MAX_DIAGNOSTIC_LENGTH
    ? `${normalized.slice(0, MAX_DIAGNOSTIC_LENGTH)}...`
    : normalized;
}
