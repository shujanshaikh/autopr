import { Effect, Schema } from "effect";

/**
 * An optional field that decodes to absent when the value has the wrong type,
 * so one malformed upstream field never discards the fields around it.
 */
export const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));
