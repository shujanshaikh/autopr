import { ConvexError } from "convex/values";
import { Effect, Schema } from "effect";

export function boundedError(message: string, maxLength = 700) {
  return message.slice(0, maxLength);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  code: Schema.String,
  message: Schema.optional(Schema.String),
}) {
  toConvexError() {
    return new ConvexError(this.message ? { code: this.code, message: this.message } : { code: this.code });
  }
}

export class ConvexFailure extends Schema.TaggedError<ConvexFailure>()("ConvexFailure", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {
  static fromCause(cause: unknown) {
    return new ConvexFailure({ message: errorMessage(cause), cause });
  }
}

export const convexRule = <A>(rule: () => A) => Effect.try({ try: rule, catch: (cause) => ConvexFailure.fromCause(cause) });

function isClientFacing(error: unknown) {
  return error instanceof ClientError || (error instanceof ConvexFailure && error.cause instanceof ConvexError);
}

export function toThrown(error: unknown): unknown {
  if (error instanceof ClientError) return error.toConvexError();
  if (error instanceof ConvexFailure) return error.cause;
  return error;
}

export function thrownMessage(error: unknown) {
  return errorMessage(toThrown(error));
}

export const reportAs = (code: string, options: { all?: boolean } = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | ClientError, R> =>
    Effect.mapError(self, (error) =>
      !options.all && isClientFacing(error) ? error : new ClientError({ code, message: thrownMessage(error) }));
