export class SandboxRuntimeNotStartedError extends Error {
  readonly code = "SANDBOX_RUNTIME_NOT_STARTED";

  constructor(readonly state?: string) {
    super(`The sandbox is not running${state ? ` (state: ${state})` : ""}.`);
    this.name = "SandboxRuntimeNotStartedError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_DIAGNOSTIC_LENGTH = 400;

/** One line of at most 400 characters describing `value`, for error messages. */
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
