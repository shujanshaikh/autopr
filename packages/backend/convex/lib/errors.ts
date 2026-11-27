import { ConvexError } from "convex/values";
import { Effect, Schema } from "effect";

/** Caps an error before it is stored on a document; stack traces pass a larger limit. */
export function boundedError(message: string, maxLength = 700) {
  return message.slice(0, maxLength);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** A failure the client sees as `ConvexError({ code, message })`. */
export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  code: Schema.String,
  message: Schema.optional(Schema.String),
}) {
  toConvexError() {
    // An Error's missing message reads as "", so an empty one means none was given.
    return new ConvexError(this.message ? { code: this.code, message: this.message } : { code: this.code });
  }
}

/**
 * Convex rejected something: a `ctx.run*` call, or a Convex rule that throws.
 * A `ConvexError` it carries reaches the client unchanged.
 */
export class ConvexFailure extends Schema.TaggedError<ConvexFailure>()("ConvexFailure", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {
  static fromCause(cause: unknown) {
    return new ConvexFailure({ message: errorMessage(cause), cause });
  }
}

/** Runs a Convex rule that throws `ConvexError`, such as `readySandboxId`. */
export const convexRule = <A>(rule: () => A) => Effect.try({ try: rule, catch: (cause) => ConvexFailure.fromCause(cause) });

/** Whether the client already understands `error`: a `ClientError`, or a `ConvexError` Convex raised. */
function isClientFacing(error: unknown) {
  return error instanceof ClientError || (error instanceof ConvexFailure && error.cause instanceof ConvexError);
}

/** What a Convex handler throws for a failure: the client's `ConvexError`, else the failure itself. */
export function toThrown(error: unknown): unknown {
  if (error instanceof ClientError) return error.toConvexError();
  if (error instanceof ConvexFailure) return error.cause;
  return error;
}

/** The message of what a handler would throw for `error`, as a `catch` block read it before. */
export function thrownMessage(error: unknown) {
  return errorMessage(toThrown(error));
}

/**
 * Reports a failure as `code` with the failure's message. A failure the client
 * already understands keeps its own code, unless `all` is set.
 */
export const reportAs = (code: string, options: { all?: boolean } = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | ClientError, R> =>
    Effect.mapError(self, (error) =>
      !options.all && isClientFacing(error) ? error : new ClientError({ code, message: thrownMessage(error) }));
