import { DOCK_ERROR_CODES, type DockError } from "@autopr/shared/dock";
import { Cause, Schema } from "effect";
import { CliError } from "effect/cli";
import type { PlatformError } from "effect/PlatformError";

export class DockFailure extends Schema.TaggedError<DockFailure>()("DockFailure", {
  code: Schema.Literals(DOCK_ERROR_CODES),
  message: Schema.String,
}) {}

export class UserError extends Schema.TaggedError<UserError>()("UserError", {
  message: Schema.String,
}) {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

const errnoOf = ({ reason }: PlatformError) => reason.cause instanceof Error ? Reflect.get(reason.cause, "code") : undefined;

export const isMissing = (error: PlatformError) => error.reason._tag === "NotFound" || errnoOf(error) === "ENOTDIR";

export const platformFailure = (error: PlatformError) =>
  new DockFailure({ code: isMissing(error) ? "file_not_found" : "failed", message: error.message });

const MAX_MESSAGE_LENGTH = 4_000;

export function dockError(cause: Cause.Cause<unknown>): DockError {
  if (Cause.hasInterruptsOnly(cause)) return { code: "cancelled", message: "The request was cancelled." };
  const error = Cause.squash(cause);
  return {
    code: error instanceof DockFailure ? error.code : "failed",
    message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_MESSAGE_LENGTH),
  };
}
