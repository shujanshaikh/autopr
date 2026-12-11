import { DOCK_ERROR_CODES, type DockError } from "@autopr/shared/dock";
import { Cause, Predicate, Schema } from "effect";
import { CliError } from "effect/cli";
import type { PlatformError } from "effect/PlatformError";

const MAX_MESSAGE_LENGTH = 4_000;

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

export const hasCode = (cause: unknown, code: string) => Predicate.hasProperty(cause, "code") && cause.code === code;

export const isMissing = ({ reason }: PlatformError) => reason._tag === "NotFound" || hasCode(reason.cause, "ENOTDIR");

export const platformFailure = (error: PlatformError) =>
  new DockFailure({ code: isMissing(error) ? "file_not_found" : "failed", message: error.message });

export function dockError(cause: Cause.Cause<unknown>): DockError {
  if (Cause.hasInterruptsOnly(cause)) return { code: "cancelled", message: "The request was cancelled." };
  const error = Cause.squash(cause);
  return {
    code: Schema.is(DockFailure)(error) ? error.code : "failed",
    message: (Predicate.isError(error) ? error.message : String(error)).slice(0, MAX_MESSAGE_LENGTH),
  };
}
