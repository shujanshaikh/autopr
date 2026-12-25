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

export class SandboxTimeout extends Schema.TaggedError<SandboxTimeout>()("SandboxTimeout", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxRefused extends Schema.TaggedError<SandboxRefused>()("SandboxRefused", {
  message: Schema.String,
}) {}

export class SandboxPlanRequired extends Schema.TaggedError<SandboxPlanRequired>()("SandboxPlanRequired", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxProviderFailure extends Schema.TaggedError<SandboxProviderFailure>()("SandboxProviderFailure", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class SandboxFileNotFound extends Schema.TaggedError<SandboxFileNotFound>()("SandboxFileNotFound", {
  message: Schema.String,
}) {}

export class SandboxFileTooLarge extends Schema.TaggedError<SandboxFileTooLarge>()("SandboxFileTooLarge", {
  message: Schema.String,
}) {}

export const SandboxErrorReason = Schema.Union([
  SandboxFileNotFound,
  SandboxFileTooLarge,
  SandboxNotFound,
  SandboxRateLimited,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
  SandboxRefused,
  SandboxPlanRequired,
  SandboxProviderFailure,
]);
export type SandboxErrorReason = typeof SandboxErrorReason.Type;

export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  sandboxId: Schema.optional(Schema.String),
  reason: SandboxErrorReason,
}) {
  override get message() {
    return this.reason.message;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
